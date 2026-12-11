import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Driver } from 'src/drivers/entities/driver.entity';
import { Order, OStatus, paymentMethod as OrderPaymentMethod } from 'src/orders/entities/order.entity';
import { Role, User } from 'src/users/entities/user.entity';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { Payment, PaymentMethod, PaymentStatus } from './entities/payment.entity';
import { getAccessToken, triggerStkPush } from './utils/mpesa.utils';

@Injectable()
export class PaymentService {
  constructor(
    private readonly configService: ConfigService,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Order)
    private readonly orderRepository: Repository<Order>,
    @InjectRepository(Payment)
    private readonly paymentRepository: Repository<Payment>,
    @InjectRepository(Driver)
    private readonly driverRepository: Repository<Driver>,
  ) {}

  private async getCustomerOrder(userId: number, orderId: string): Promise<Order> {
    const numericOrderId = Number(orderId);
    if (!Number.isInteger(numericOrderId) || numericOrderId <= 0) {
      throw new BadRequestException('Invalid order ID');
    }

    const order = await this.orderRepository.findOne({
      where: { id: numericOrderId },
      relations: ['customer', 'payment'],
    });
    if (!order || order.customer?.id !== userId) {
      throw new NotFoundException('Order not found');
    }
    return order;
  }

  private calculateAmount(order: Order): number {
    return Math.round(
      Number(order.total_amount || 0) +
        Number(order.tax_amount || 0) +
        Number(order.delivery_fee || 0),
    );
  }

  private normalizePhoneNumber(phone: string): string {
    const digits = phone.replace(/\D/g, '');
    if (/^0[17]\d{8}$/.test(digits)) return '254' + digits.slice(1);
    if (/^254[17]\d{8}$/.test(digits)) return digits;
    throw new BadRequestException('Enter a valid Kenyan M-Pesa phone number');
  }

  async payWithPhoneNumber(userId: number, dto: CreatePaymentDto) {
    const order = await this.getCustomerOrder(userId, dto.orderId);
    if (order.payment_status === PaymentStatus.SUCCESS) {
      throw new BadRequestException('This order is already paid');
    }
    const phoneNumber = this.normalizePhoneNumber(dto.phone_number || '');
    const amount = this.calculateAmount(order);
    if (amount < 1) throw new BadRequestException('Order total must be greater than zero');

    const callbackUrl = this.configService.get<string>('MPESA_CALLBACK_URL');
    const callbackToken = this.configService.get<string>('MPESA_CALLBACK_TOKEN');
    if (!callbackUrl || !callbackUrl.startsWith('https://') || !callbackToken) {
      throw new ServiceUnavailableException(
        'Set MPESA_CALLBACK_URL to a public HTTPS endpoint and MPESA_CALLBACK_TOKEN',
      );
    }
    const callback = new URL(callbackUrl);
    callback.searchParams.set('token', callbackToken);
    const environment = this.configService.get<string>('MPESA_ENVIRONMENT') === 'production'
      ? 'production'
      : 'sandbox';

    const payment =
      order.payment ??
      this.paymentRepository.create({
        user: order.customer,
        order,
        amount,
        method: PaymentMethod.MPESA,
        status: PaymentStatus.PENDING,
      });
    payment.amount = amount;
    payment.phone_number = phoneNumber;
    payment.method = PaymentMethod.MPESA;
    payment.status = PaymentStatus.PENDING;
    payment.checkoutRequestId = null;
    payment.merchantRequestId = null;
    payment.transactionId = null;

    order.payment_method = OrderPaymentMethod.MPESA;
    order.payment_status = PaymentStatus.PENDING;
    order.status = OStatus.PENDING;
    await this.paymentRepository.save(payment);
    order.payment = payment;
    await this.orderRepository.save(order);

    try {
      const consumerKey = this.configService.get<string>('MPESA_CONSUMER_KEY');
      const consumerSecret = this.configService.get<string>('MPESA_CONSUMER_SECRET');
      const shortcode = this.configService.get<string>('MPESA_SHORTCODE');
      const passkey = this.configService.get<string>('MPESA_PASSKEY');
      if (!consumerKey || !consumerSecret || !shortcode || !passkey) {
        throw new ServiceUnavailableException('M-Pesa credentials are incomplete');
      }

      const accessToken = await getAccessToken(consumerKey, consumerSecret, environment);
      const response = await triggerStkPush(
        phoneNumber,
        amount,
        accessToken,
        Number(shortcode),
        passkey,
        callback.toString(),
        environment,
      );
      if (String(response?.ResponseCode) !== '0') {
        throw new BadRequestException(
          response?.CustomerMessage || response?.ResponseDescription || 'M-Pesa did not accept the STK request',
        );
      }

      payment.checkoutRequestId = response.CheckoutRequestID;
      payment.merchantRequestId = response.MerchantRequestID;
      await this.paymentRepository.save(payment);
      return {
        orderId: order.id,
        paymentStatus: PaymentStatus.PENDING,
        checkoutRequestId: payment.checkoutRequestId,
        customerMessage: response.CustomerMessage || 'Check your phone and enter your M-Pesa PIN.',
      };
    } catch (error) {
      payment.status = PaymentStatus.FAILED;
      order.payment_status = PaymentStatus.FAILED;
      order.status = OStatus.PENDING;
      await this.paymentRepository.save(payment);
      await this.orderRepository.save(order);
      throw error;
    }
  }

  async createCashOnDelivery(userId: number, orderId: string) {
    const order = await this.getCustomerOrder(userId, orderId);
    if (order.payment_status === PaymentStatus.SUCCESS) {
      throw new BadRequestException('This order is already paid');
    }

    const payment =
      order.payment ??
      this.paymentRepository.create({
        user: order.customer,
        order,
        amount: this.calculateAmount(order),
        method: PaymentMethod.COD,
        status: PaymentStatus.PENDING,
      });
    payment.amount = this.calculateAmount(order);
    payment.phone_number = null;
    payment.method = PaymentMethod.COD;
    payment.status = PaymentStatus.PENDING;
    payment.checkoutRequestId = null;
    payment.merchantRequestId = null;

    order.payment_method = OrderPaymentMethod.COD;
    order.payment_status = PaymentStatus.PENDING;
    order.status = OStatus.ACCEPTED;
    await this.paymentRepository.save(payment);
    order.payment = payment;
    await this.orderRepository.save(order);

    return {
      orderId: order.id,
      paymentStatus: PaymentStatus.PENDING,
      message: 'Cash on delivery selected. Payment is due to the driver.',
    };
  }

  async markCashReceived(orderCode: string, userId: number) {
    const driver = await this.driverRepository.findOne({
      where: { user: { id: userId } },
      relations: ['user'],
    });
    if (!driver) throw new ForbiddenException('Driver account not found');

    const order = await this.orderRepository.findOne({
      where: { order_id: orderCode },
      relations: ['driver', 'customer', 'payment'],
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.driver?.id !== driver.id) {
      throw new ForbiddenException('This order is not assigned to you');
    }
    if (order.payment_method !== OrderPaymentMethod.COD) {
      throw new BadRequestException('This order is not cash on delivery');
    }
    if (order.status !== OStatus.OUT_FOR_DELIVERY) {
      throw new BadRequestException('Cash can be recorded after the order is out for delivery');
    }
    if (order.payment_status === PaymentStatus.SUCCESS) {
      return { message: 'Cash was already recorded as received', paymentStatus: PaymentStatus.SUCCESS };
    }

    const payment =
      order.payment ??
      this.paymentRepository.create({
        user: order.customer,
        order,
        amount: this.calculateAmount(order),
        method: PaymentMethod.COD,
        status: PaymentStatus.PENDING,
      });
    payment.method = PaymentMethod.COD;
    payment.status = PaymentStatus.SUCCESS;
    payment.amount = this.calculateAmount(order);
    await this.paymentRepository.save(payment);

    order.payment = payment;
    order.payment_status = PaymentStatus.SUCCESS;
    await this.orderRepository.save(order);
    return { message: 'Cash recorded as received', paymentStatus: PaymentStatus.SUCCESS };
  }

  async handleMpesaCallback(payload: any, callbackToken?: string) {
    const expectedToken = this.configService.get<string>('MPESA_CALLBACK_TOKEN');
    if (!expectedToken || callbackToken !== expectedToken) {
      throw new ForbiddenException('Invalid M-Pesa callback token');
    }
    const callback = payload?.Body?.stkCallback;
    const checkoutRequestId = callback?.CheckoutRequestID;
    if (!checkoutRequestId) {
      return { ResultCode: 0, ResultDesc: 'Callback acknowledged' };
    }

    const payment = await this.paymentRepository.findOne({
      where: { checkoutRequestId },
      relations: ['order'],
    });
    if (!payment) {
      console.error('M-Pesa callback did not match a payment:', checkoutRequestId);
      return { ResultCode: 0, ResultDesc: 'Callback acknowledged' };
    }
    if (payment.status === PaymentStatus.SUCCESS) {
      return { ResultCode: 0, ResultDesc: 'Callback already processed' };
    }

    const order = payment.order;
    if (!order) {
      console.error('M-Pesa payment has no linked order:', payment.id);
      return { ResultCode: 0, ResultDesc: 'Callback acknowledged' };
    }
    const resultCode = Number(callback.ResultCode);
    if (resultCode === 0) {
      const items: Array<{ Name: string; Value?: string | number }> =
        callback.CallbackMetadata?.Item ?? [];
      const callbackAmount = Number(items.find((item) => item.Name === 'Amount')?.Value);
      if (!Number.isFinite(callbackAmount) || callbackAmount !== Number(payment.amount)) {
        console.error('M-Pesa callback amount did not match payment:', payment.id);
        return { ResultCode: 0, ResultDesc: 'Callback acknowledged' };
      }
      const receipt = items.find((item) => item.Name === 'MpesaReceiptNumber')?.Value;
      payment.status = PaymentStatus.SUCCESS;
      payment.transactionId = receipt ? String(receipt) : null;
      order.payment_status = PaymentStatus.SUCCESS;
      if (order.status === OStatus.PENDING) order.status = OStatus.ACCEPTED;
    } else {
      payment.status = PaymentStatus.FAILED;
      order.payment_status = PaymentStatus.FAILED;
      if (order.status === OStatus.ACCEPTED && order.payment_method === OrderPaymentMethod.MPESA) {
        order.status = OStatus.PENDING;
      }
    }

    await this.paymentRepository.save(payment);
    await this.orderRepository.save(order);
    return { ResultCode: 0, ResultDesc: 'Callback processed' };
  }

  async findAll() {
    return this.paymentRepository.find({ relations: ['user', 'order'] });
  }

  async findPaymentsByUser(userId: number, actorId: number, actorRole: Role) {
    if (actorRole !== Role.ADMIN && userId !== actorId) {
      throw new ForbiddenException('You can only view your own payment records');
    }
    return this.paymentRepository.find({
      where: { user: { id: userId } },
      relations: ['user', 'order'],
    });
  }

  findOne(id: number) {
    return this.paymentRepository.findOne({
      where: { id },
      relations: ['order'],
    });
  }

  update(id: number, updatePaymentDto: any) {
    return { message: 'Payment status is managed by checkout and provider confirmation', id };
  }

  remove(id: number) {
    return { message: 'Payment records cannot be deleted through this endpoint', id };
  }
}
