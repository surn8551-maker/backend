import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config', () => ({
  config: {
    NODE_ENV: 'production',
    OTP_DEV_ECHO: false,
    DEMO_OTP_ENABLED: true,
    DEMO_OTP_KEY: 'demo-access-key-at-least-16-chars',
    DEMO_OTP_PHONES: ['9876543210'],
    JWT_CUSTOMER_SECRET: 'test-customer-secret-that-is-at-least-32-chars',
    JWT_STAFF_SECRET: 'test-staff-secret-that-is-at-least-32-chars-long',
  },
  isAuthorizedDemoKey: (k?: string) => k === 'demo-access-key-at-least-16-chars',
}));

import { CustomerAuthService } from './auth';

function makeAuthService() {
  const challenges: any[] = [];
  const customers = new Map<string, any>([
    ['9123456789', { id: 'real_cust_1', phone: '9123456789', name: 'Real Customer', gstin: null, marketingOptIn: false }],
  ]);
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
      upsert: vi.fn(async ({ where, create }: any) => {
        if (!customers.has(where.phone)) {
          customers.set(where.phone, { id: `cust_${customers.size + 1}`, ...create, gstin: null, marketingOptIn: false });
        }
        return customers.get(where.phone);
      }),
    },
  };
  const notify: any = { sendOtp: vi.fn(async () => undefined) };
  return { svc: new CustomerAuthService(prisma, notify), notify, challenges, customers };
}

describe('CustomerAuthService real WhatsApp OTP enforcement', () => {
  it('ignores demoKey and allowlisted phones, never exposes devCode, and always sends via notify.sendOtp', async () => {
    const { svc, notify, customers } = makeAuthService();
    const demoKey = 'demo-access-key-at-least-16-chars';

    const res1 = await svc.requestOtp('9123456789', '127.0.0.1', demoKey);
    expect(res1.sent).toBe(true);
    expect(res1).not.toHaveProperty('devCode');

    const res2 = await svc.requestOtp('9876543210', '127.0.0.1', demoKey);
    expect(res2.sent).toBe(true);
    expect(res2).not.toHaveProperty('devCode');

    expect(notify.sendOtp).toHaveBeenCalledTimes(2);
    const [, sentCode] = notify.sendOtp.mock.calls[0]!;
    expect(sentCode).toMatch(/^\d{6}$/);

    await expect(
      svc.verifyOtp({ phone: '9123456789', code: sentCode === '000000' ? '111111' : '000000', consent: true, marketingOptIn: false }, demoKey),
    ).rejects.toThrow(/Incorrect code/);

    const cust = await svc.verifyOtp({ phone: '9123456789', code: sentCode, consent: true, marketingOptIn: false }, demoKey);
    expect(cust.phone).toBe('9123456789');
    expect(cust.id).toBe('real_cust_1');
    expect(customers.has('demo:9123456789')).toBe(false);
  });
});
