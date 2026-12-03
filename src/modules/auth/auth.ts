import { Body, Controller, Get, Headers, HttpCode, Injectable, Ip, Module, Post, Put, Req, Res, UseGuards } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Throttle } from '@nestjs/throttler';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';
import {
  marketingPreferenceSchema,
  requestEmailOtpSchema,
  requestOtpSchema,
  staffLoginSchema,
  verifyEmailOtpSchema,
  verifyMyEmailOtpSchema,
  verifyOtpSchema,
  type CustomerMe,
  type StaffMe,
} from '../../shared';
import { z } from 'zod';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications';
import {
  CHECKOUT_OTP_COOKIE,
  clearCookie,
  CurrentCustomer,
  CurrentStaff,
  CUSTOMER_COOKIE,
  CustomerGuard,
  hasValidCheckoutOtp,
  setCheckoutOtpCookie,
  setCustomerSession,
  setStaffSession,
  STAFF_COOKIE,
  StaffGuard,
  type CustomerPrincipal,
  type StaffPrincipal, canSignIn, toPrincipal } from '../../common/auth';
import { appError } from '../../common/errors';
import { ZodPipe } from '../../common/zod.pipe';
import { verifyPassword } from '../../common/password';
import { config, isAuthorizedDemoKey } from '../../config';

const OTP_TTL_S = 300;
const OTP_RESEND_S = 30;
const OTP_MAX_ATTEMPTS = 5;
const OTP_PER_PHONE_10MIN = 3;
const OTP_PER_IP_10MIN = 15;

@Injectable()
export class CustomerAuthService {
  constructor(private readonly prisma: PrismaService, private readonly notify: NotificationsService) {}

  private hash(phone: string, code: string): string {
    return createHmac('sha256', config.JWT_CUSTOMER_SECRET).update(`${phone}:${code}`).digest('hex');
  }

  async requestOtp(phone: string, ip: string, demoKey?: string) {
    const demoMode = isAuthorizedDemoKey(demoKey);
    const allowlistedDemo = !demoMode && config.DEMO_OTP_PHONES.includes(phone);
    const challengeKey = demoMode ? `demo:${phone}` : phone;
    const since = new Date(Date.now() - 10 * 60_000);
    const [recent, byIp] = await Promise.all([
      this.prisma.otpChallenge.findMany({ where: { phone: challengeKey, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' } }),
      this.prisma.otpChallenge.count({ where: { ip, createdAt: { gte: since } } }),
    ]);
    const last = recent[0];
    if (last && Date.now() - last.createdAt.getTime() < OTP_RESEND_S * 1000) {
      const wait = Math.ceil(OTP_RESEND_S - (Date.now() - last.createdAt.getTime()) / 1000);
      throw appError(429, 'OTP_COOLDOWN', `Please wait ${wait}s before requesting another code`, { retryAfterSeconds: wait });
    }
    if (recent.length >= OTP_PER_PHONE_10MIN || byIp >= OTP_PER_IP_10MIN) {
      throw appError(429, 'OTP_LIMIT', 'Too many codes requested. Please try again in 10 minutes.', { retryAfterSeconds: 600 });
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    // Invalidate older codes so only the newest one works.
    await this.prisma.otpChallenge.updateMany({ where: { phone: challengeKey, consumedAt: null }, data: { consumedAt: new Date() } });
    const ch = await this.prisma.otpChallenge.create({
      data: { phone: challengeKey, ip, codeHash: this.hash(challengeKey, code), expiresAt: new Date(Date.now() + OTP_TTL_S * 1000) },
    });
    if (!demoMode && !allowlistedDemo) {
      try {
        await this.notify.sendOtp(phone, code, `otp_${ch.id}`);
      } catch (err) {
        await this.prisma.otpChallenge.updateMany({ where: { id: ch.id, consumedAt: null }, data: { consumedAt: new Date() } }).catch(() => {});
        throw err;
      }
    }
    const echoDevCode = demoMode || allowlistedDemo || (config.OTP_DEV_ECHO && config.WHATSAPP_PROVIDER !== 'connection');
    return {
      sent: true,
      expiresInSeconds: OTP_TTL_S,
      resendAfterSeconds: OTP_RESEND_S,
      ...(echoDevCode ? { devCode: code } : {}),
    };
  }

  async verifyOtp(input: z.infer<typeof verifyOtpSchema>, demoKey?: string) {
    const demoMode = isAuthorizedDemoKey(demoKey);
    const key = demoMode ? `demo:${input.phone}` : input.phone;
    const ch = await this.prisma.otpChallenge.findFirst({
      where: { phone: key, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!ch) throw appError(400, 'OTP_EXPIRED', 'This code has expired. Please request a new one.');
    if (ch.attempts >= OTP_MAX_ATTEMPTS) throw appError(429, 'OTP_LOCKED', 'Too many wrong attempts. Request a new code.');
    const a = Buffer.from(ch.codeHash, 'hex');
    const b = Buffer.from(this.hash(key, input.code), 'hex');
    if (!timingSafeEqual(a, b)) {
      const upd = await this.prisma.otpChallenge.update({ where: { id: ch.id }, data: { attempts: { increment: 1 } } });
      throw appError(400, 'OTP_INVALID', 'Incorrect code', {
        fieldErrors: { code: [`Incorrect code. ${Math.max(0, OTP_MAX_ATTEMPTS - upd.attempts)} attempts left.`] },
      });
    }
    // Consume atomically so a code cannot be used twice in parallel.
    const consumed = await this.prisma.otpChallenge.updateMany({ where: { id: ch.id, consumedAt: null }, data: { consumedAt: new Date() } });
    if (consumed.count !== 1) throw appError(400, 'OTP_EXPIRED', 'This code was already used. Please request a new one.');
    const now = new Date();
    // Marketing consent is only ever added by an explicit tick; leaving it unticked never removes an earlier opt-in.
    const optIn = input.marketingOptIn ? { marketingOptIn: true, marketingOptInAt: now, marketingOptOutAt: null, marketingSource: 'OTP_FORM' } : {};
    return this.prisma.customer.upsert({
      where: { phone: key },
      create: { phone: key, name: input.name || null, consentAt: now, ...optIn },
      update: { lastSeenAt: now, ...(input.name ? { name: input.name } : {}), ...optIn },
    });
  }

  /** Optional email OTP: uses key `email:<addr>` in OtpChallenge; never marks a mobile number as verified. */
  async requestEmailOtp(email: string, ip: string) {
    const key = `email:${email}`;
    const since = new Date(Date.now() - 10 * 60_000);
    const [recent, byIp] = await Promise.all([
      this.prisma.otpChallenge.findMany({ where: { phone: key, createdAt: { gte: since } }, orderBy: { createdAt: 'desc' } }),
      this.prisma.otpChallenge.count({ where: { ip, createdAt: { gte: since } } }),
    ]);
    const last = recent[0];
    if (last && Date.now() - last.createdAt.getTime() < OTP_RESEND_S * 1000) {
      const wait = Math.ceil(OTP_RESEND_S - (Date.now() - last.createdAt.getTime()) / 1000);
      throw appError(429, 'OTP_COOLDOWN', `Please wait ${wait}s before requesting another code`, { retryAfterSeconds: wait });
    }
    if (recent.length >= OTP_PER_PHONE_10MIN || byIp >= OTP_PER_IP_10MIN) {
      throw appError(429, 'OTP_LIMIT', 'Too many codes requested. Please try again in 10 minutes.', { retryAfterSeconds: 600 });
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await this.prisma.otpChallenge.updateMany({ where: { phone: key, consumedAt: null }, data: { consumedAt: new Date() } });
    await this.prisma.otpChallenge.create({
      data: { phone: key, ip, codeHash: this.hash(key, code), expiresAt: new Date(Date.now() + OTP_TTL_S * 1000) },
    });
    await this.notify.sendEmailOtp(email, code, Math.round(OTP_TTL_S / 60));
    return {
      sent: true,
      expiresInSeconds: OTP_TTL_S,
      resendAfterSeconds: OTP_RESEND_S,
      ...(config.OTP_DEV_ECHO ? { devCode: code } : {}),
    };
  }

  async verifyEmailOtp(input: z.infer<typeof verifyEmailOtpSchema>) {
    const key = `email:${input.email}`;
    const ch = await this.prisma.otpChallenge.findFirst({
      where: { phone: key, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!ch) throw appError(400, 'OTP_EXPIRED', 'This code has expired. Please request a new one.');
    if (ch.attempts >= OTP_MAX_ATTEMPTS) throw appError(429, 'OTP_LOCKED', 'Too many wrong attempts. Request a new code.');
    const a = Buffer.from(ch.codeHash, 'hex');
    const b = Buffer.from(this.hash(key, input.code), 'hex');
    if (!timingSafeEqual(a, b)) {
      const upd = await this.prisma.otpChallenge.update({ where: { id: ch.id }, data: { attempts: { increment: 1 } } });
      throw appError(400, 'OTP_INVALID', 'Incorrect code', {
        fieldErrors: { code: [`Incorrect code. ${Math.max(0, OTP_MAX_ATTEMPTS - upd.attempts)} attempts left.`] },
      });
    }
    const consumed = await this.prisma.otpChallenge.updateMany({ where: { id: ch.id, consumedAt: null }, data: { consumedAt: new Date() } });
    if (consumed.count !== 1) throw appError(400, 'OTP_EXPIRED', 'This code was already used. Please request a new one.');
    if (!input.phone) {
      return { emailVerified: true as const, email: input.email, customer: null };
    }
    const now = new Date();
    const customer = await this.prisma.customer.upsert({
      where: { phone: input.phone },
      create: { phone: input.phone, name: input.name || null, consentAt: now },
      update: { lastSeenAt: now, ...(input.name ? { name: input.name } : {}) },
    });
    return { emailVerified: true as const, email: input.email, customer };
  }
}

const customerMe = (
  c: { id: string; phone: string; email?: string | null; name: string | null; gstin: string | null; marketingOptIn: boolean },
  checkoutVerified = false,
): CustomerMe => ({
  id: c.id,
  phone: c.phone,
  email: c.email ?? null,
  name: c.name,
  gstin: c.gstin,
  marketingOptIn: c.marketingOptIn,
  checkoutVerified,
});

@Controller('auth/customer')
export class CustomerAuthController {
  constructor(
    private readonly svc: CustomerAuthService,
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
  ) {}

  @Post('otp/request')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  request(
    @Body(new ZodPipe(requestOtpSchema)) body: { phone: string },
    @Ip() ip: string,
    @Headers('x-lfc-demo-key') demoKey?: string,
  ) {
    return this.svc.requestOtp(body.phone, ip, demoKey);
  }

  @Post('otp/verify')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async verify(
    @Body(new ZodPipe(verifyOtpSchema)) body: z.infer<typeof verifyOtpSchema>,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-lfc-demo-key') demoKey?: string,
  ): Promise<CustomerMe> {
    const c = await this.svc.verifyOtp(body, demoKey);
    await setCustomerSession(this.jwt, res, c.id);
    await setCheckoutOtpCookie(this.jwt, res, c.id);
    return customerMe(c, true);
  }

  @Post('email-otp/request')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  requestEmail(@Body(new ZodPipe(requestEmailOtpSchema)) body: { email: string }, @Ip() ip: string) {
    return this.svc.requestEmailOtp(body.email, ip);
  }

  @Post('email-otp/verify')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async verifyEmail(
    @Body(new ZodPipe(verifyEmailOtpSchema)) body: z.infer<typeof verifyEmailOtpSchema>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.svc.verifyEmailOtp(body);
    if (r.customer) {
      await setCustomerSession(this.jwt, res, r.customer.id);
      return { emailVerified: true, email: r.email, customer: customerMe(r.customer) };
    }
    return { emailVerified: true, email: r.email, customer: null };
  }

  @Post('me/email/verify')
  @HttpCode(200)
  @UseGuards(CustomerGuard)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async verifyMyEmail(
    @Body(new ZodPipe(verifyMyEmailOtpSchema)) body: z.infer<typeof verifyMyEmailOtpSchema>,
    @CurrentCustomer() p: CustomerPrincipal,
  ): Promise<CustomerMe> {
    await this.svc.verifyEmailOtp({ email: body.email, code: body.code, consent: true });
    const updated = await this.prisma.customer.update({ where: { id: p.id }, data: { email: body.email } });
    return customerMe(updated);
  }

  @Get('me')
  @UseGuards(CustomerGuard)
  async me(@CurrentCustomer() p: CustomerPrincipal, @Req() req: Request): Promise<CustomerMe> {
    const c = await this.prisma.customer.findUnique({ where: { id: p.id } });
    if (!c) throw appError(401, 'SESSION_EXPIRED', 'Please verify your mobile number');
    const checkoutVerified = await hasValidCheckoutOtp(this.jwt, req, p.id);
    return customerMe(c, checkoutVerified);
  }

  /** Customer turns WhatsApp offers on or off (withdrawing consent is as easy as giving it). */
  @Put('me/marketing')
  @UseGuards(CustomerGuard)
  async marketing(@Body(new ZodPipe(marketingPreferenceSchema)) b: { optIn: boolean }, @CurrentCustomer() p: CustomerPrincipal): Promise<CustomerMe> {
    const now = new Date();
    const c = await this.prisma.customer.update({
      where: { id: p.id },
      data: b.optIn
        ? { marketingOptIn: true, marketingOptInAt: now, marketingOptOutAt: null, marketingSource: 'ACCOUNT' }
        : { marketingOptIn: false, marketingOptOutAt: now, marketingSource: 'ACCOUNT' },
    });
    if (!b.optIn) {
      await this.prisma.campaignRecipient.updateMany({ where: { customerId: p.id, status: 'PENDING' }, data: { status: 'SKIPPED', error: 'Customer opted out' } });
    }
    return customerMe(c);
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Res({ passthrough: true }) res: Response) {
    clearCookie(res, CUSTOMER_COOKIE);
    clearCookie(res, CHECKOUT_OTP_COOKIE);
  }
}

@Controller('auth/staff')
export class StaffAuthController {
  constructor(private readonly prisma: PrismaService, private readonly jwt: JwtService) {}

  @Post('login')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async login(
    @Body(new ZodPipe(staffLoginSchema)) body: z.infer<typeof staffLoginSchema>,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StaffMe> {
    const emp = await this.prisma.employee.findFirst({
      where: { OR: [{ username: body.username }, { email: body.username }] },
      include: { branch: true, branches: { include: { branch: true } } },
    });
    const ok = await verifyPassword(body.password, emp?.active ? emp.passwordHash : null);
    const loginId = emp?.username ?? emp?.email;
    if (!emp || !ok || !loginId) throw appError(401, 'INVALID_CREDENTIALS', 'Invalid username/email or password');
    if (!canSignIn(emp)) throw appError(403, 'LOGIN_DISABLED', 'Your assigned branch is closed or login is not active. Please ask the owner.');
    await setStaffSession(this.jwt, res, emp.id, emp.sessionVersion);
    return toPrincipal({ ...emp, username: loginId });
  }

  @Get('me')
  @UseGuards(StaffGuard)
  me(@CurrentStaff() s: StaffPrincipal): StaffMe {
    return s;
  }

  @Post('logout')
  @HttpCode(204)
  logout(@Res({ passthrough: true }) res: Response) {
    clearCookie(res, STAFF_COOKIE);
  }
}

@Module({
  providers: [CustomerAuthService],
  controllers: [CustomerAuthController, StaffAuthController],
})
export class AuthModule {}
