import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config', () => ({
  config: {
    NODE_ENV: 'production',
    OTP_DEV_ECHO: false,
    DEMO_OTP_PHONES: ['9876543210'],
    JWT_CUSTOMER_SECRET: 'test-customer-secret-that-is-at-least-32-chars',
    JWT_STAFF_SECRET: 'test-staff-secret-that-is-at-least-32-chars-long',
  },
}));

import { CustomerAuthService } from './auth';

function makeAuthService() {
  const challenges: any[] = [];
  const prisma: any = {
    otpChallenge: {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      updateMany: vi.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const c of challenges) {
          if ((where.id ? c.id === where.id : c.phone === where.phone) && c.consumedAt === null) {
            c.consumedAt = data.consumedAt;
            count++;
          }
        }
        return { count };
      }),
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `ch_${challenges.length + 1}`, ...data, attempts: 0, consumedAt: null, createdAt: new Date() };
        challenges.push(row);
        return row;
      }),
      findFirst: vi.fn(async ({ where }: any) =>
        [...challenges].reverse().find((c) => c.phone === where.phone && c.consumedAt === null && c.expiresAt > new Date()) ?? null,
      ),
      update: vi.fn(async ({ where }: any) => {
        const row = challenges.find((c) => c.id === where.id);
        row.attempts += 1;
        return row;
      }),
    },
    customer: {
      upsert: vi.fn(async ({ where }: any) => ({ id: 'cust_1', phone: where.phone, name: null, gstin: null, marketingOptIn: false })),
    },
  };
  const notify: any = { sendOtp: vi.fn(async () => undefined) };
  return { svc: new CustomerAuthService(prisma, notify), notify, challenges };
}

describe('CustomerAuthService allowlisted DEMO OTP mode', () => {
  it('returns random 6-digit devCode without WhatsApp for allowlisted phone and verifies via OtpChallenge', async () => {
    const { svc, notify } = makeAuthService();
    const res = await svc.requestOtp('9876543210', '127.0.0.1');
    expect(res.sent).toBe(true);
    expect(res.devCode).toMatch(/^\d{6}$/);
    expect(notify.sendOtp).not.toHaveBeenCalled();

    await expect(
      svc.verifyOtp({ phone: '9876543210', code: res.devCode === '000000' ? '111111' : '000000', consent: true, marketingOptIn: false }),
    ).rejects.toThrow(/Incorrect code/);

    const customer = await svc.verifyOtp({ phone: '9876543210', code: res.devCode!, consent: true, marketingOptIn: false });
    expect(customer.phone).toBe('9876543210');
  });

  it('never exposes devCode and still calls notify.sendOtp for non-allowlisted phones', async () => {
    const { svc, notify } = makeAuthService();
    const res = await svc.requestOtp('9123456789', '127.0.0.1');
    expect(res.sent).toBe(true);
    expect(res).not.toHaveProperty('devCode');
    expect(notify.sendOtp).toHaveBeenCalledTimes(1);
  });
});
