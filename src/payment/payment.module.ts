import { Module } from '@nestjs/common';
import { PaymentService } from './payment.service';
import { PaymentController } from './payment.controller';
import { DatabaseModule } from 'src/database/database.module';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Payment } from './entities/payment.entity';
import { Order } from 'src/orders/entities/order.entity';
import { User } from 'src/users/entities/user.entity';
import { Driver } from 'src/drivers/entities/driver.entity';

@Module({
  imports: [DatabaseModule, TypeOrmModule.forFeature([Payment, Order, User, Driver])], // Add your entities here
  controllers: [PaymentController],
  providers: [PaymentService],
})
export class PaymentModule {}
