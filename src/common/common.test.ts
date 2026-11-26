import { describe, expect, it } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { createOrderSchema } from '../shared';
import { hashPassword, verifyPassword } from './password';
import { ZodPipe } from './zod.pipe';
import { addDays, istRange } from './util';

describe('password hashing', () => {
  it('verifies the right password and rejects others', async () => {
    const h = await hashPassword('s3cret-pass');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('s3cret-pass', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
    expect(await verifyPassword('anything', null)).toBe(false);
  });
});

describe('ZodPipe', () => {
  const pipe = new ZodPipe(createOrderSchema);
  it('returns field errors keyed by dotted path', () => {
    try {
      pipe.transform({ idempotencyKey: 'x', type: 'DINE_IN', billType: 'GST', items: [{ menuItemId: 'a', qty: 0 }] });
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      const body = (e as BadRequestException).getResponse() as { code: string; fieldErrors: Record<string, string[]> };
      expect(body.code).toBe('VALIDATION');
      expect(Object.keys(body.fieldErrors)).toEqual(expect.arrayContaining(['idempotencyKey', 'items.0.qty']));
    }
  });
  it('rejects client-sent prices (unknown keys are stripped)', () => {
    const out = pipe.transform({
      idempotencyKey: '7f1c5b1e-1d7a-4c56-9a43-3c1d0a2f9b10',
      type: 'TAKEAWAY',
      billType: 'NON_GST',
      items: [{ menuItemId: 'a', qty: 1, pricePaise: 1 }],
      totalPaise: 1,
    }) as Record<string, unknown>;
    expect(out.totalPaise).toBeUndefined();
    expect((out.items as Record<string, unknown>[])[0]!.pricePaise).toBeUndefined();
  });
});

describe('date helpers', () => {
  it('builds IST day bounds and adds days across months', () => {
    expect(istRange('2026-11-20', '2026-11-20').gte.toISOString()).toBe('2026-11-19T18:30:00.000Z');
    expect(addDays('2026-10-04', 60)).toBe('2026-12-03');
  });
});
