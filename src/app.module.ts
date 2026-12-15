import { Controller, Get, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { PrismaModule, PrismaService } from './prisma/prisma.service';
import { AuditModule } from './common/audit.service';
import { NotificationsModule } from './modules/notifications/notifications';
import { SettingsModule } from './modules/settings/settings';
import { AuthModule } from './modules/auth/auth';
import { MenuModule } from './modules/menu/menu';
import { OrdersModule } from './modules/orders/orders.module';
import { CustomersModule } from './modules/customers/customers';
import { StaffModule } from './modules/staff/staff.module';
import { MarketingModule } from './modules/marketing/marketing.module';
import { BranchesModule } from './modules/branches/branches';
import { UploadsModule } from './modules/uploads/uploads';
import { QrOrderModule } from './modules/qr-order/qr-order';
import { PrintingModule } from './modules/printing/printing';
import { SkipThrottle } from '@nestjs/throttler';

@Controller('health')
@SkipThrottle()
class HealthController {
  constructor(private readonly prisma: PrismaService) {}
  @Get()
  async health() {
    await this.prisma.$queryRaw`SELECT 1`;
    return { ok: true, time: new Date().toISOString() };
  }
}

@Module({
  imports: [
    JwtModule.register({ global: true }),
    // Default per-IP limit; sensitive routes override with @Throttle.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }]),
    PrismaModule,
    AuditModule,
    NotificationsModule,
    BranchesModule,
    SettingsModule,
    AuthModule,
    MenuModule,
    OrdersModule,
    CustomersModule,
    StaffModule,
    MarketingModule,
    UploadsModule,
    QrOrderModule,
    PrintingModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
