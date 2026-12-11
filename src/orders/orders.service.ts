import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { Role, User } from 'src/users/entities/user.entity';
import { Driver } from 'src/drivers/entities/driver.entity';
import { In, Repository } from 'typeorm';
import { Order, OStatus } from './entities/order.entity';
import { Store } from 'src/stores/entities/store.entity';
import { Product } from 'src/products/entities/product.entity';
import { PaymentStatus } from 'src/payment/entities/payment.entity';
import { Location } from 'src/location/entities/location.entity';
import { OrsGeocodingService } from 'src/location/utils/ors.geocoding.service';
import { AppMailerService } from 'src/mailer/mailer.service';
import * as otpGenerator from 'otp-generator';

@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Driver)
    private driverRepository: Repository<Driver>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Order)
    private readonly OrderRepository: Repository<Order>,
    @InjectRepository(Store)
    private readonly storeRepository: Repository<Store>,
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,
    @InjectRepository(Location)
    private readonly locationRepository: Repository<Location>,
    private readonly ors: OrsGeocodingService,
    private readonly mailerService: AppMailerService,
    private readonly configService: ConfigService,
  ) {}

  async createOrder(createOrderDto: CreateOrderDto, customerId: number): Promise<Order> {
    const customer = await this.userRepository.findOne({
      where: { id: customerId },
    });

    if (!customer || customer.role !== 'customer') {
      throw new NotFoundException('Invalid customer');
    }

    // 1. Validate product IDs
    if (!Array.isArray(createOrderDto.product_ids)) {
      throw new BadRequestException('product_ids must be an array');
    }
    const products = await this.validateProducts(createOrderDto.product_ids);

    // Get the store from the first product
    const store = products[0]?.store;
    if (!store) {
      throw new BadRequestException('Store not found for selected products');
    }

    // Optionally, ensure all products are from the same store
    const allSameStore = products.every((p) => p.store.id === store.id);
    if (!allSameStore) {
      throw new BadRequestException('All products must be from the same store');
    }

    const deliveryDate = new Date(createOrderDto.delivery_schedule_at);
    const deliveryDateString = deliveryDate.toISOString().split('T')[0];
    if (isNaN(deliveryDate.getTime())) {
      throw new BadRequestException('Invalid delivery schedule date');
    }
    // 2.create the order
    const newOrder = this.OrderRepository.create({
      total_amount: createOrderDto.total_amount,
      tax_amount: createOrderDto.tax_amount,
      status: OStatus.PENDING,
      payment_method: createOrderDto.payment_method,
      payment_status: PaymentStatus.PENDING,
      delivery_schedule_at: deliveryDateString,
      customer,
      products,
      store,
    });

    const order = await this.OrderRepository.save(newOrder);

    return order;
  }

  async assignStore(orderId: number, storeId: number): Promise<Order> {
    const order = await this.OrderRepository.findOne({
      where: { id: Number(orderId) },
    });
    if (!order) throw new NotFoundException('Order not found');
    if (order.payment_method === 'mpesa' && order.payment_status !== PaymentStatus.SUCCESS) {
      throw new BadRequestException('M-Pesa payment must be confirmed before store preparation');
    }

    const store = await this.storeRepository.findOne({
      where: { id: storeId },
    });
    if (!store) throw new NotFoundException('Store not found');

    order.store = store;
    order.status = OStatus.PREPARING;
    return await this.OrderRepository.save(order);
  }

  async assignDriver(
    orderId: string,
    driverId: number,
    actor: { sub: number; role: Role },
  ): Promise<Order> {
    const order = await this.OrderRepository.findOne({
      where: { order_id: orderId },
      relations: ['driver'],
    });
    if (!order) throw new NotFoundException('Order not found');

    const driver = await this.driverRepository.findOne({
      where: { id: driverId },
      relations: ['user'],
    });
    if (!driver || driver.user.role !== 'driver') {
      throw new NotFoundException('Driver not found or is not a driver');
    }
    if (actor.role === Role.DRIVER && driver.user.id !== actor.sub) {
      throw new ForbiddenException('Drivers can only take an order for their own account');
    }

    if (order.status !== OStatus.READY) {
      throw new BadRequestException('Order must be ready before a driver can take it');
    }
    order.driver = driver;
    order.status = OStatus.OUT_FOR_DELIVERY;
    return await this.OrderRepository.save(order);
  }
  async findAll(actor: { sub: number; role: Role }) {
    const query = this.OrderRepository.createQueryBuilder('order')
      .leftJoinAndSelect('order.products', 'products')
      .leftJoinAndSelect('order.customer', 'customer')
      .leftJoinAndSelect('order.store', 'store')
      .leftJoinAndSelect('store.user', 'storeOwner')
      .leftJoinAndSelect('order.driver', 'driver')
      .leftJoinAndSelect('driver.user', 'driverUser')
      .leftJoinAndSelect('order.delivery_address', 'delivery_address')
      .leftJoinAndSelect('order.payment', 'payment');

    if (actor.role === Role.CUSTOMER) {
      query.andWhere('customer.id = :userId', { userId: actor.sub });
    } else if (actor.role === Role.DRIVER) {
      query.andWhere('(order.status = :ready OR driverUser.id = :userId)', {
        ready: OStatus.READY,
        userId: actor.sub,
      });
    } else if (actor.role === Role.STORE_OWNER) {
      query.andWhere('storeOwner.id = :userId', { userId: actor.sub });
    }
    return query.orderBy('order.created_at', 'DESC').getMany();
  }

  async updateOrderStatus(
    orderId: string,
    newStatus: OStatus,
    actor: { sub: number; role: Role },
  ): Promise<Order> {
    const order = await this.OrderRepository.findOne({
      where: { order_id: orderId },
      relations: ['store', 'store.user'],
    });
    if (!order) {
      throw new NotFoundException('Order not found');
    }

    if (actor.role === Role.STORE_OWNER && order.store?.user?.id !== actor.sub) {
      throw new ForbiddenException('You can only update orders for your own store');
    }
    const nextStatus: Partial<Record<OStatus, OStatus>> = {
      [OStatus.ACCEPTED]: OStatus.PREPARING,
      [OStatus.PREPARING]: OStatus.READY,
    };
    if (nextStatus[order.status] !== newStatus) {
      throw new BadRequestException(
        `Order status can only move forward from ${order.status} to ${nextStatus[order.status] ?? 'a driver-managed status'}`,
      );
    }
    if (order.payment_method === 'mpesa' && order.payment_status !== PaymentStatus.SUCCESS) {
      throw new BadRequestException('M-Pesa payment must be confirmed before this order can advance');
    }
    order.status = newStatus;
    return await this.OrderRepository.save(order);
  }

  async findOne(id: number, actor: { sub: number; role: Role }) {
    const order = await this.OrderRepository.findOne({
      where: { id },
      relations: [
        'products',
        'customer',
        'store',
        'store.user',
        'products.store',
        'products.categories',
        'driver',
        'driver.user',
        'delivery_address',
        'payment',
      ],
    });
    if (!order) throw new NotFoundException(`Order ${id} not found`);

    const canView =
      actor.role === Role.ADMIN ||
      (actor.role === Role.CUSTOMER && order.customer?.id === actor.sub) ||
      (actor.role === Role.STORE_OWNER && order.store?.user?.id === actor.sub) ||
      (actor.role === Role.DRIVER &&
        (order.driver?.user?.id === actor.sub || order.status === OStatus.READY));
    if (!canView) throw new NotFoundException(`Order ${id} not found`);
    return order;
  }

  private async calculateDeliveryFee(
    storeLocation: string,
    deliveryAddress: string,
  ): Promise<number> {
    try {
      const distance = await this.ors.calculateDistance(
        storeLocation,
        deliveryAddress,
      );
      return (distance * 10) / 100; // KSH 10 per meter
    } catch (error) {
      // this.logger.error('Delivery fee calculation failed', error.stack);
      console.error('Delivery fee calculation failed:', error);
      return 0; // Fallback
    }
  }
  // async update(id: number, updateOrderDto: UpdateOrderDto) {
  //   const order = await this.OrderRepository.findOne({
  //     where: { id },
  //     relations: ['delivery_address'],
  //   });

  //   if (!order) {
  //     throw new NotFoundException(`Order ${id} not found`);
  //   }

  //   // Handle delivery address update
  //   if (updateOrderDto.delivery_address) {
  //     if (order.delivery_address) {
  //       // Convert UpdateOrderAddressDto to LocationUpdateDto
  //       const locationUpdate: Partial<Location> = {
  //         address_line1: updateOrderDto.delivery_address.addressLine1,
  //         city: updateOrderDto.delivery_address.city,
  //         state: updateOrderDto.delivery_address.state,
  //         postalCode: updateOrderDto.delivery_address.postalCode,
  //         country: updateOrderDto.delivery_address.country,
  //       };

  //       await this.locationRepository.update(
  //         order.delivery_address.id,
  //         locationUpdate,
  //       );
  //     } else {
  //       // Create new address
  //       const newAddress = this.locationRepository.create({
  //         ...updateOrderDto.delivery_address,
  //         ownerType: 'order',
  //         ownerId: id.toString(),
  //       });
  //       await this.locationRepository.save(newAddress);
  //       order.delivery_address = newAddress;
  //       await this.OrderRepository.save(order);
  //     }
  //   }

  //   // Handle other updates
  //   const { delivery_address, ...rest } = updateOrderDto;
  //   await this.OrderRepository.update(id, rest);

  //   return this.OrderRepository.findOne({
  //     where: { id },
  //     relations: ['delivery_address'],
  //   });
  // }

  // In your OrderService:
  async update(
    id: number,
    updateOrderDto: UpdateOrderDto,
    actor: { sub: number; role: Role },
  ) {
    const order = await this.OrderRepository.findOne({
      where: { id },
      relations: ['customer', 'store', 'store.user', 'store.location', 'delivery_address'],
    });

    if (!order) {
      throw new NotFoundException(`Order ${id} not found`);
    }
    const isAllowed =
      actor.role === Role.ADMIN ||
      (actor.role === Role.CUSTOMER && order.customer?.id === actor.sub) ||
      (actor.role === Role.STORE_OWNER && order.store?.user?.id === actor.sub);
    if (!isAllowed) throw new ForbiddenException('You cannot update this order');
    if (updateOrderDto.store_id && actor.role !== Role.ADMIN) {
      throw new ForbiddenException('Only an admin can change an order store');
    }

    // Store the original delivery address for comparison
    // const originalDeliveryAddressId = order.delivery_address?.id;

    // Convert delivery_address_id to the relation
    if (updateOrderDto.delivery_address_id) {
      const location = await this.locationRepository.findOne({
        where: { id: Number(updateOrderDto.delivery_address_id) },
      });
      if (!location) {
        throw new NotFoundException('Delivery location not found');
      }
      if (
        actor.role === Role.CUSTOMER &&
        (location.ownerType !== 'user' || location.ownerId !== String(actor.sub))
      ) {
        throw new ForbiddenException('You can only deliver to one of your saved addresses');
      }
      order.delivery_address = { ...location } as any;
      delete updateOrderDto.delivery_address_id;
    }

    if (updateOrderDto.store_id) {
      const store = await this.storeRepository.findOne({
        where: { id: Number(updateOrderDto.store_id) },
        relations: ['location'],
      });
      if (!store) {
        throw new NotFoundException('Store not found');
      }
      order.store = store;
      delete updateOrderDto.store_id;
    }
    // Calculate delivery fee if:
    // // 1. Delivery address was changed OR
    // // 2. Store was changed (if store_id is in update DTO)
    // const shouldCalculateFee =
    //   (updateOrderDto.delivery_address_id &&
    //     originalDeliveryAddressId !==
    //       Number(updateOrderDto.delivery_address_id)) ||
    //   (updateOrderDto.store_id && order.store?.id !== updateOrderDto.store_id);

    // if (shouldCalculateFee && order.store && order.delivery_address) {
    //   try {
    //     const distance = await this.ors.calculateDistance(
    //       order.store.location,
    //       order.delivery_address.addressLine1,
    //     );
    //     // KSH 10 per meter
    //     order.delivery_fee = (distance * 10) / 100; // Convert to currency
    //   } catch (error) {
    //     console.error('Failed to calculate delivery fee:', error);
    //     // You can choose to throw an error or continue with default fee
    // order.delivery_fee = 0; // Default value
    // }
    // }
    if (order.store?.location?.addressLine1 && order.delivery_address?.addressLine1) {
      order.delivery_fee = await this.calculateDeliveryFee(
        order.store.location.addressLine1,
        order.delivery_address.addressLine1,
      );
    }
    // Checkout may update delivery details only. Payment and status are changed
    // by the payment provider callback and guarded delivery actions.
    if (updateOrderDto.delivery_schedule_at) {
      const scheduled = new Date(updateOrderDto.delivery_schedule_at);
      if (Number.isNaN(scheduled.getTime())) {
        throw new BadRequestException('Invalid delivery schedule date');
      }
      order.delivery_schedule_at = scheduled.toISOString().split('T')[0];
    }

    return this.OrderRepository.save(order);
  }

  async remove(
    id: number,
    currentUser: { sub: number; role: Role },
  ): Promise<any> {
    const order = await this.OrderRepository.findOne({
      where: { id },
      relations: ['customer', 'driver', 'driver.user'],
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    const isAdmin = currentUser.role === Role.ADMIN;
    const isCustomer = currentUser.role === Role.CUSTOMER;
    const isDriver = currentUser.role === Role.DRIVER;
    if (!isAdmin && !isCustomer && !isDriver) {
      throw new ForbiddenException('You cannot cancel this order');
    }
    if (order.status === OStatus.DELIVERED || order.status === OStatus.CANCELLED) {
      throw new BadRequestException('This order can no longer be cancelled');
    }

    // Customer can cancel own order only (before 24 hrs)
    if (isCustomer) {
      const isOwner = order.customer?.id === currentUser.sub;
      const cancelDeadline = new Date(order.delivery_schedule_at);
      cancelDeadline.setHours(cancelDeadline.getHours() - 24);
      const now = new Date();

      if (!isOwner) {
        throw new ForbiddenException('You can only cancel your own orders');
      }

      if (now > cancelDeadline) {
        throw new BadRequestException(
          'Cannot cancel within 24 hours of the scheduled time',
        );
      }
    }

    // Driver can cancel only their assigned order
    if (isDriver && (!order.driver || order.driver.user?.id !== currentUser.sub)) {
      throw new ForbiddenException(
        'You can only cancel orders assigned to you',
      );
    }

    // Instead of deleting, mark it cancelled
    order.status = OStatus.CANCELLED;
    await this.OrderRepository.save(order);

    return { message: 'Order cancelled successfully' };
  }

  async searchOrders(
    status?: OStatus,
    delivery_schedule_at?: Date,
  ): Promise<Order[]> {
    const query = this.OrderRepository.createQueryBuilder('order');

    if (status) {
      query.andWhere('order.status = :status', { status });
    }

    if (delivery_schedule_at) {
      // If you want exact date match (ignoring time), adjust as needed
      query.andWhere('DATE(order.delivery_schedule_at) = :deliveryDate', {
        deliveryDate: delivery_schedule_at.toISOString().split('T')[0],
      });
    }

    query.leftJoinAndSelect('order.user', 'user');
    query.leftJoinAndSelect('order.driver', 'driver');

    return await query.getMany();
  }
  async validateProducts(productIds: number[]): Promise<Product[]> {
    // Fetch all matching products from DB- the join table order_items
    const products = await this.productRepository.find({
      where: { id: In(productIds) },
      relations: ['store'],
    });

    // Ensure all products exist
    if (products.length !== productIds.length) {
      const foundIds = products.map((p) => p.id);
      const missingIds = productIds.filter((id) => !foundIds.includes(id));
      throw new NotFoundException(`Missing products: ${missingIds.join(', ')}`);
    }

    // Ensure all products are available
    const unavailable = products.filter(
      (p) => !p.is_available || (p.stock !== undefined && p.stock <= 0),
    );

    if (unavailable.length > 0) {
      const names = unavailable.map((p) => p.product_name || `ID: ${p.id}`);
      throw new BadRequestException(
        `Unavailable products: ${names.join(', ')}`,
      );
    }

    return products;
  }
  async decrementStock(
    orderItems: { id: number; quantity: number }[],
  ): Promise<void> {
    for (const item of orderItems) {
      const product = await this.productRepository.findOne({
        where: { id: item.id },
      });

      if (!product) {
        throw new NotFoundException(`Product with ID ${item.id} not found`);
      }

      if (product.stock < item.quantity) {
        throw new BadRequestException(
          `Insufficient stock for product ID ${item.id}`,
        );
      }

      product.stock -= item.quantity;

      await this.productRepository.save(product); // Persist the updated stock
    }
  }

  async generateDeliveryOtp(orderId: string, userId: number) {
    // Find the order with user relations
    const order = await this.OrderRepository.findOne({
      where: { order_id: orderId },
      relations: ['customer', 'driver', 'driver.user'],
    });

    if (!order) {
      throw new Error('Order not found');
    }

    if (order.status !== 'out_for_delivery') {
      throw new Error('Order is not out for delivery');
    }
    if (!order.driver || order.driver.user?.id !== userId) {
      throw new ForbiddenException('This order is not assigned to you');
    }
    if (order.payment_status !== PaymentStatus.SUCCESS) {
      throw new BadRequestException('Payment must be confirmed before delivery');
    }

    // Generate OTP (6-digit numeric)
    const otp = otpGenerator.generate(6, {
      upperCaseAlphabets: false,
      specialChars: false,
      lowerCaseAlphabets: false,
    });

    // Update order with OTP
    order.deliveryOtp = otp;
    await this.OrderRepository.save(order);

    if (!order.customer?.email) {
      throw new BadRequestException('Customer email is missing; cannot send delivery code');
    }

    const demoEmailAllowlist = (this.configService.get<string>('DELIVERY_OTP_TEST_EMAILS') || '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean);
    const isAllowlistedDemoCustomer = demoEmailAllowlist.includes(
      order.customer.email.trim().toLowerCase(),
    );
    const localDevLogging =
      this.configService.get<string>('NODE_ENV') !== 'production' &&
      this.configService.get<string>('LOG_DELIVERY_OTP') === 'true';

    if (isAllowlistedDemoCustomer || localDevLogging) {
      console.info(`[DEMO DELIVERY OTP] order=${order.order_id} recipient=${order.customer.email} code=${otp}`);
      return {
        success: true,
        message: 'Delivery code logged to the API terminal for this test account',
      };
    }

    await this.mailerService.sendDeliveryOtpMail(
      order.customer.email,
      order.customer.full_name || 'Customer',
      otp,
      order.order_id,
    );
    return {
      success: true,
      message: 'Delivery code sent to the customer',
    };
  }
  async verifyDeliveryOtp(orderId: string, otp: string, userId: number) {
    const order = await this.OrderRepository.findOne({
      where: { order_id: orderId },
      relations: ['driver', 'driver.user', 'customer'],
    });

    if (!order) {
      throw new Error('Order not found');
    }

    if (!order.driver || !order.customer || order.driver.user?.id !== userId) {
      throw new ForbiddenException('Order must have an assigned driver and customer');
    }
    if (order.payment_status !== PaymentStatus.SUCCESS) {
      throw new BadRequestException('Payment must be confirmed before delivery');
    }
    if (order.deliveryOtp !== otp) {
      throw new Error('Invalid OTP');
    }

    // Update order status and clear OTP
    order.status = OStatus.DELIVERED;
    order.deliveryOtp = '';
    await this.OrderRepository.save(order);

    return { success: true, message: 'Order delivered successfully' };
  }
}
