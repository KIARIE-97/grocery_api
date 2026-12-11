import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest } from 'src/users/users.controller';
import { Public } from 'src/auth/decorators/public.decorator';
import { Role } from 'src/users/entities/user.entity';
import { Roles } from 'src/auth/decorators/role.decorator';
import { RolesGuard } from 'src/auth/guards/roles.guard';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { UpdatePaymentDto } from './dto/update-payment.dto';
import { PaymentService } from './payment.service';

@ApiTags('Payment')
@UseGuards(RolesGuard)
@ApiBearerAuth('access-token')
@Controller('payment')
export class PaymentController {
  constructor(private readonly paymentService: PaymentService) {}

  @Roles(Role.CUSTOMER)
  @Post('pay')
  payWithPhoneNumber(
    @Req() req: AuthenticatedRequest,
    @Body() dto: CreatePaymentDto,
  ) {
    return this.paymentService.payWithPhoneNumber(req.user.sub, dto);
  }

  @Roles(Role.CUSTOMER)
  @Post('cash')
  createCashOnDelivery(
    @Req() req: AuthenticatedRequest,
    @Body('orderId') orderId: string,
  ) {
    return this.paymentService.createCashOnDelivery(req.user.sub, orderId);
  }

  @Roles(Role.DRIVER)
  @Patch('orders/:orderCode/cash-received')
  markCashReceived(
    @Param('orderCode') orderCode: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.paymentService.markCashReceived(orderCode, req.user.sub);
  }

  @Public()
  @Post('mpesa/callback')
  handleMpesaCallback(@Body() payload: any, @Query('token') token: string) {
    return this.paymentService.handleMpesaCallback(payload, token);
  }

  @Roles(Role.ADMIN)
  @Get()
  findAll() {
    return this.paymentService.findAll();
  }

  @Roles(Role.ADMIN, Role.CUSTOMER)
  @Get('user/:userId')
  getPaymentsByUser(
    @Param('userId') userId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.paymentService.findPaymentsByUser(
      Number(userId),
      req.user.sub,
      req.user.role,
    );
  }

  @Roles(Role.ADMIN)
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.paymentService.findOne(Number(id));
  }

  @Roles(Role.ADMIN)
  @Patch(':id')
  update(@Param('id') id: string, @Body() updatePaymentDto: UpdatePaymentDto) {
    return this.paymentService.update(Number(id), updatePaymentDto);
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.paymentService.remove(Number(id));
  }
}
