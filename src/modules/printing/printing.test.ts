import { describe, expect, it, vi } from 'vitest';
import { branchPrinterConfigSchema } from '../../shared';
import { PrintingService } from './printing';

describe('Branch Printer Management & KOT Job Lifecycle', () => {
  it('validates Browser, USB, LAN, and Bluetooth printer configurations', () => {
    expect(
      branchPrinterConfigSchema.safeParse({
        name: 'Counter Printer',
        enabled: true,
        connectionType: 'BROWSER',
        transport: 'BROWSER_DIALOG',
        paperWidth: 80,
      }).success,
    ).toBe(true);

    // LAN via Local Connector requires connectorUrl and lanHost
    expect(
      branchPrinterConfigSchema.safeParse({
        name: 'Kitchen LAN',
        enabled: true,
        connectionType: 'LAN',
        transport: 'LOCAL_CONNECTOR',
        connectorUrl: 'http://127.0.0.1:9100',
        lanHost: '192.168.1.100',
        lanPort: 9100,
        paperWidth: 80,
      }).success,
    ).toBe(true);

    expect(
      branchPrinterConfigSchema.safeParse({
        name: 'Kitchen LAN',
        enabled: true,
        connectionType: 'LAN',
        transport: 'LOCAL_CONNECTOR',
        connectorUrl: 'http://127.0.0.1:9100',
        lanHost: '',
      }).success,
    ).toBe(false);

    // Bluetooth via Local Connector requires deviceName
    expect(
      branchPrinterConfigSchema.safeParse({
        name: 'BT KOT',
        enabled: true,
        connectionType: 'BLUETOOTH',
        transport: 'LOCAL_CONNECTOR',
        connectorUrl: 'http://127.0.0.1:9100',
        deviceName: '00:11:22:33:44:55',
        paperWidth: 58,
      }).success,
    ).toBe(true);
  });

  it('prevents duplicate KOT claims and only allows retrying FAILED jobs', async () => {
    let jobRow: any = null;
    const orderRow: any = { id: 'ord_1', branchId: 'br_1', printedAt: null, paymentStatus: 'PAID' };
    const printerRow: any = {
      id: 'prn_1',
      branchId: 'br_1',
      name: 'Kitchen LAN',
      enabled: true,
      connectionType: 'LAN',
      transport: 'LOCAL_CONNECTOR',
      connectorUrl: 'http://127.0.0.1:9100',
      connectorTokenEnc: null,
      lanHost: '192.168.1.100',
      lanPort: 9100,
      deviceName: '',
      paperWidth: 80,
      autoPrintKot: true,
      status: 'UNKNOWN',
      lastSeenAt: null,
      lastTestAt: null,
      lastTestOk: null,
      lastError: null,
      updatedAt: new Date(),
    };

    const prisma: any = {
      branch: { findUnique: vi.fn(async () => ({ id: 'br_1', code: 'MAIN', name: 'Main Branch', updatedAt: new Date() })) },
      branchPrinter: {
        findUnique: vi.fn(async () => printerRow),
        upsert: vi.fn(async ({ create, update }: any) => Object.assign(printerRow, update ?? create)),
        updateMany: vi.fn(async ({ data }: any) => {
          Object.assign(printerRow, data);
          return { count: 1 };
        }),
      },
      order: {
        findFirst: vi.fn(async () => (orderRow.printedAt ? null : orderRow)),
        updateMany: vi.fn(async ({ data }: any) => {
          Object.assign(orderRow, data);
          return { count: 1 };
        }),
      },
      printJob: {
        createMany: vi.fn(async ({ data }: any) => {
          if (!jobRow) {
            jobRow = {
              id: 'job_1',
              ...data[0],
              attempts: 0,
              claimedByDevice: null,
              claimedAt: null,
              printedAt: null,
              failedAt: null,
              lastError: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
          }
          return { count: 1 };
        }),
        create: vi.fn(async ({ data }: any) => ({ id: 'test_job_1', ...data, createdAt: new Date() })),
        updateMany: vi.fn(async ({ where, data }: any) => {
          if (!jobRow || jobRow.orderId !== where.orderId) return { count: 0 };
          const isPending = jobRow.status === 'PENDING';
          if (!isPending) return { count: 0 };
          Object.assign(jobRow, {
            ...data,
            attempts: data.attempts?.increment ? jobRow.attempts + data.attempts.increment : jobRow.attempts,
          });
          return { count: 1 };
        }),
        findUnique: vi.fn(async () => jobRow),
        findFirst: vi.fn(async () => jobRow),
        update: vi.fn(async ({ data }: any) => {
          Object.assign(jobRow, data);
          return { ...jobRow, order: { orderNo: 101 } };
        }),
      },
      $transaction: vi.fn(async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg))),
    };
    const audit: any = { log: vi.fn(async () => {}) };
    const svc = new PrintingService(prisma, audit);

    // First claim succeeds
    const first = await svc.claimKotJob('ord_1', ['br_1'], 'kitchen-pc');
    expect(first).toEqual({ claimed: true, jobId: 'job_1' });
    expect(jobRow.status).toBe('CLAIMED');

    // Second claim is blocked (duplicate prevention)
    const second = await svc.claimKotJob('ord_1', ['br_1'], 'other-tablet');
    expect(second).toEqual({ claimed: false });

    // Failure -> safe retry -> completion
    await svc.failJob('job_1', 'Printer offline', ['br_1']);
    expect(jobRow.status).toBe('FAILED');
    expect(printerRow.status).toBe('ERROR');

    const retried = await svc.retryJob('job_1', ['br_1']);
    expect(retried.status).toBe('PENDING');

    const completed = await svc.completeJob('job_1', ['br_1']);
    expect(completed.status).toBe('PRINTED');
    expect(orderRow.printedAt).toBeTruthy();

    // Already PRINTED job cannot be retried
    await expect(svc.retryJob('job_1', ['br_1'])).rejects.toMatchObject({ status: 409, response: { code: 'INVALID_STATE' } });
  });
});
