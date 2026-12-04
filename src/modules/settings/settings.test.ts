import { describe, expect, it, vi } from 'vitest';
import { SettingsService } from './settings';

function makeSettingsHarness(opts: { gstin?: string | null; gstRateBp?: number; mainGst?: boolean; kukatpallyGst?: boolean } = {}) {
  const settingsRow: any = {
    id: 1,
    shopName: 'Lakhan Food Corner',
    address: 'Hyderabad',
    phone: '9876543210',
    gstin: opts.gstin === undefined ? '36AABCU9603R1ZM' : opts.gstin,
    fssaiNo: null,
    gstRateBp: opts.gstRateBp ?? 500,
    allowNonGstBill: false,
    sacCode: '996331',
    billFooter: '',
    updatedById: null,
  };

  const branches: Record<string, any> = {
    br_main: { id: 'br_main', code: 'LFC', name: 'Main branch', address: '', phone: '', gstin: null, fssaiNo: null, gstEnabled: opts.mainGst ?? true, isMain: true, active: true },
    br_kkp: { id: 'br_kkp', code: 'KKP', name: 'Kukatpally', address: 'Kukatpally', phone: '', gstin: null, fssaiNo: null, gstEnabled: opts.kukatpallyGst ?? false, isMain: false, active: true },
  };

  const audit: any = { log: vi.fn(async () => undefined) };
  const branchesSvc: any = {
    main: vi.fn(async () => branches.br_main),
    get: vi.fn(async (id: string) => branches[id]),
  };

  const tx: any = {
    settings: {
      update: vi.fn(async ({ data }: any) => Object.assign(settingsRow, data)),
    },
    branch: {
      update: vi.fn(async ({ where, data }: any) => Object.assign(branches[where.id], data)),
    },
  };

  const prisma: any = {
    settings: {
      upsert: vi.fn(async () => settingsRow),
    },
    branch: {
      count: vi.fn(async ({ where }: any) =>
        Object.values(branches).filter((b) => (!where.gstEnabled || b.gstEnabled) && !b.gstin).length,
      ),
    },
    $transaction: vi.fn(async (fn: any) => fn(tx)),
  };

  const svc = new SettingsService(prisma, audit, branchesSvc);
  return { svc, settingsRow, branches };
}

describe('SettingsService GST billing mode & GSTIN requirements', () => {
  it('supports Main Branch GST and Kukatpally Non-GST independently and persists settings updates', async () => {
    const { svc, branches } = makeSettingsHarness({ mainGst: true, kukatpallyGst: true });

    const kkp = await svc.setGst(false, 'owner_1', 'br_kkp');
    expect(kkp).toEqual({ branchId: 'br_kkp', gstEnabled: false });
    expect(branches.br_main.gstEnabled).toBe(true);
    expect(branches.br_kkp.gstEnabled).toBe(false);

    const saved = await svc.update(
      {
        shopName: 'Lakhan Food Corner',
        address: 'Main Road',
        phone: '9876543210',
        gstin: '36AABCU9603R1ZM',
        fssaiNo: null,
        gstRateBp: 500,
        allowNonGstBill: false,
        sacCode: '996331',
        billFooter: 'Thank you!',
      },
      'owner_1',
    );
    expect(saved.gstin).toBe('36AABCU9603R1ZM');
    expect(saved.gstRateBp).toBe(500);
    expect(saved.billFooter).toBe('Thank you!');
  });

  it('requires a valid Shop/Branch GSTIN when enabling GST billing or saving settings with GST enabled', async () => {
    const { svc } = makeSettingsHarness({ gstin: null, mainGst: false, kukatpallyGst: false });

    await expect(svc.setGst(true, 'owner_1', 'br_main')).rejects.toMatchObject({
      status: 400,
      response: { code: 'GSTIN_REQUIRED' },
    });

    const { svc: activeSvc } = makeSettingsHarness({ gstin: '36AABCU9603R1ZM', mainGst: true });
    await expect(
      activeSvc.update(
        {
          shopName: 'Lakhan Food Corner',
          address: 'Main Road',
          phone: '9876543210',
          gstin: null,
          fssaiNo: null,
          gstRateBp: 500,
          allowNonGstBill: false,
          sacCode: '996331',
          billFooter: '',
        },
        'owner_1',
      ),
    ).rejects.toMatchObject({ status: 400, response: { code: 'VALIDATION' } });
  });
});
