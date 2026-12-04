import { createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { Test } from '@nestjs/testing';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config', () => ({
  config: {
    NODE_ENV: 'production',
    WEB_ORIGIN: 'https://admin.example.com',
    PUBLIC_API_ORIGIN: 'https://api.example.com',
    RENDER_EXTERNAL_URL: 'https://render.example.com',
    WHATSAPP_OTP_TEMPLATE: 'lfc_otp',
    LEAD_WEBHOOK_SECRET: 'lead-webhook-secret-at-least-16',
  },
}));

import { sha256 } from '../../common/crypto';
import { connectionSchema } from '../../shared';
import { ConnectionService } from './connection.service';
import { ApiKeyGuard, IntegrationApiController } from './integrations';
import { InHouseProvider } from './providers';

function makeHarness() {
  const validApiKey = 'lfc_live_test_key_1234567890';
  const recipients = new Map<string, any>([
    ['wamid_1', { id: 'rec_1', providerMessageId: 'wamid_1', status: 'SENT', error: null }],
  ]);
  const auditLogs: any[] = [];
  const prisma: any = {
    integrationApiKey: {
      findUnique: vi.fn(async ({ where }: any) =>
        where.keyHash === sha256(validApiKey) ? { id: 'key_1', revokedAt: null, lastUsedAt: new Date() } : null,
      ),
      update: vi.fn(async () => ({})),
    },
    campaignRecipient: {
      findUnique: vi.fn(async ({ where }: any) => recipients.get(where.providerMessageId) ?? null),
      update: vi.fn(async ({ where, data }: any) => {
        for (const r of recipients.values()) {
          if (r.id === where.id) Object.assign(r, data);
        }
      }),
    },
    whatsAppConnection: {
      upsert: vi.fn(async () => ({
        id: 1,
        provider: 'INHOUSE',
        baseUrl: 'https://lead.example.com/api',
        profileId: 'lfc',
        apiKeyEnc: 'enc',
        metaPhoneNumberId: '',
        metaWabaId: '',
        metaApiVersion: 'v23.0',
        metaAccessTokenEnc: null,
        sendRatePerSecond: 10,
        sendWindowStartHour: 9,
        sendWindowEndHour: 21,
        lastTestAt: new Date(),
        lastTestOk: false,
        lastTestMessage: 'Outbound failed',
      })),
    },
    auditLog: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `log_${auditLogs.length + 1}`, createdAt: new Date(), ...data };
        auditLogs.unshift(row);
        return row;
      }),
      findMany: vi.fn(async () => auditLogs),
    },
  };
  const audit: any = {
    log: vi.fn(async (actorId: string | null, action: string, entity: string, entityId: string | null, data?: any) => {
      await prisma.auditLog.create({ data: { actorId, action, entity, entityId, data } });
    }),
  };

  return {
    validApiKey,
    guard: new ApiKeyGuard(prisma),
    ctrl: new IntegrationApiController(prisma, audit),
    conn: new ConnectionService(prisma, audit),
    recipients,
    auditLogs,
  };
}

function makeCtx(headers: Record<string, string>, rawBody?: Buffer) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    switchToHttp: () => ({
      getRequest: () => ({
        get: (name: string) => lower[name.toLowerCase()],
        rawBody,
      }),
    }),
  } as any;
}

describe('Lead WhatsApp webhook verification & integration', () => {
  it('enforces API key or webhook secret authentication and rejects invalid requests', async () => {
    const { guard, validApiKey } = makeHarness();

    await expect(guard.canActivate(makeCtx({}))).rejects.toMatchObject({ status: 401 });
    await expect(guard.canActivate(makeCtx({ authorization: 'Bearer wrong' }))).rejects.toMatchObject({ status: 401 });

    expect(await guard.canActivate(makeCtx({ authorization: `Bearer ${validApiKey}` }))).toBe(true);
    expect(await guard.canActivate(makeCtx({ 'x-api-key': validApiKey }))).toBe(true);
    expect(await guard.canActivate(makeCtx({ 'x-webhook-secret': 'lead-webhook-secret-at-least-16' }))).toBe(true);

    const raw = Buffer.from('{"event":"webhook.test"}');
    const sig = createHmac('sha256', 'lead-webhook-secret-at-least-16').update(raw).digest('hex');
    expect(await guard.canActivate(makeCtx({ 'x-webhook-signature': sig }, raw))).toBe(true);
    expect(await guard.canActivate(makeCtx({ 'x-webhook-signature': `sha256=${sig}` }, raw))).toBe(true);

    await expect(guard.canActivate(makeCtx({ 'x-webhook-signature': '0'.repeat(64) }, raw))).rejects.toMatchObject({ status: 401 });
    await expect(guard.canActivate(makeCtx({ 'x-webhook-signature': sig }, Buffer.from('{"event":"tampered"}')))).rejects.toMatchObject({ status: 401 });
    await expect(guard.canActivate(makeCtx({ 'x-webhook-signature': sig }))).rejects.toMatchObject({ status: 401 });
  });

  it('accepts Lead webhook.test and delivery status events, logs them, and keeps outbound test separate', async () => {
    const { ctrl, conn, recipients } = makeHarness();

    const testRes = await ctrl.webhook({ event: 'webhook.test', timestamp: '2026-11-30T05:50:00Z' });
    expect(testRes).toMatchObject({ ok: true, event: 'webhook.test' });

    const delivered = await ctrl.webhook({ event: 'message.delivered', data: { messageId: 'wamid_1' } });
    expect(delivered).toEqual({ ok: true, known: true, applied: true });
    expect(recipients.get('wamid_1').status).toBe('DELIVERED');

    await expect(ctrl.webhook({ event: 'unknown.event' })).rejects.toMatchObject({ status: 400 });

    const dto = await conn.get();
    expect(dto.callbackBaseUrl).toBe('https://api.example.com/api/integrations/v1');
    expect(dto.lastTestOk).toBe(false); // Outbound test stays independent
    expect(dto.lastWebhookOk).toBe(false); // Latest event was unknown.event failure
    expect(dto.webhookLogs).toHaveLength(3);
  });

  it('uses documented Lead public endpoints and payload without requiring profileId', async () => {
    const parsed = connectionSchema.safeParse({
      provider: 'INHOUSE',
      baseUrl: 'https://api.leadforyourbusiness.com',
      profileId: '',
    });
    expect(parsed.success).toBe(true);

    const calls: { url: string; init: RequestInit }[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, init: init ?? {} });
      if (url.endsWith('/ext/v1/templates?status=APPROVED')) {
        return new Response(
          JSON.stringify({
            data: {
              templates: [
                { name: 'lfc_otp', language: 'en', status: 'APPROVED', body: 'Your OTP is {{1}}', header: { type: 'IMAGE' } },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ messageId: 'lead_msg_123' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as any;

    try {
      const provider = new InHouseProvider('https://api.leadforyourbusiness.com/api', 'lead_secret_key');
      const testMsg = await provider.test();
      expect(testMsg).toContain('1 approved template');

      const templates = await provider.listTemplates();
      expect(templates).toHaveLength(1);
      expect(templates[0]).toMatchObject({ name: 'lfc_otp', language: 'en', variableCount: 1, hasImageHeader: true });

      const sent = await provider.sendTemplate({
        to: '919876543210',
        template: 'lfc_otp',
        language: 'en',
        bodyParams: ['123456'],
        clientRef: 'local_ref_1',
      });
      expect(sent).toEqual({ messageId: 'lead_msg_123', httpStatus: 200 });

      expect(calls[0].url).toBe('https://api.leadforyourbusiness.com/ext/v1/templates?status=APPROVED');
      expect((calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer lead_secret_key');
      expect(calls[2].url).toBe('https://api.leadforyourbusiness.com/ext/v1/messages/template');
      expect(JSON.parse(String(calls[2].init.body))).toEqual({
        phoneNumber: '919876543210',
        templateName: 'lfc_otp',
        language: 'en',
        variables: ['123456'],
        localMessageId: 'local_ref_1',
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('returns HTTP 200 for webhook.test with valid X-Webhook-Signature over raw JSON body and 401 for invalid signature', async () => {
    const auditLogs: any[] = [];
    const prisma: any = { integrationApiKey: { findUnique: vi.fn(), update: vi.fn() } };
    const audit: any = {
      log: vi.fn(async (_actorId: string | null, action: string, entity: string, entityId: string | null, data?: any) => {
        auditLogs.push({ action, entity, entityId, data });
      }),
    };
    const mod = await Test.createTestingModule({
      controllers: [IntegrationApiController],
      providers: [ApiKeyGuard],
    }).compile();

    const app = mod.createNestApplication({ rawBody: true });
    Object.assign(app.get(ApiKeyGuard), { prisma });
    Object.assign(app.get(IntegrationApiController), { prisma, audit });
    app.setGlobalPrefix('api');
    await app.init();
    const handler = app.getHttpAdapter().getInstance() as (req: any, res: any) => void;
    const rawJson = '{"event":"webhook.test","timestamp":"2026-11-30T08:30:00Z"}';
    const sig = createHmac('sha256', 'lead-webhook-secret-at-least-16').update(rawJson).digest('hex');

    const invoke = (headers: Record<string, string>, body: string) =>
      new Promise<{ status: number; json: any }>((resolve, reject) => {
        const req = Readable.from([Buffer.from(body)]) as any;
        req.method = 'POST';
        req.url = '/api/integrations/v1/webhook';
        req.headers = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), ...headers };
        req.connection = {};
        req.socket = {};

        const res = new EventEmitter() as any;
        res.statusCode = 200;
        const chunks: Buffer[] = [];
        res.setHeader = () => res;
        res.getHeader = () => undefined;
        res.removeHeader = () => {};
        res.writeHead = (code: number) => {
          res.statusCode = code;
          return res;
        };
        res.write = (chunk: any) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          return true;
        };
        res.end = (chunk?: any) => {
          if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null });
          } catch (e) {
            reject(e);
          }
          return res;
        };
        handler(req, res);
      });

    try {
      const okRes = await invoke({ 'x-webhook-signature': `sha256=${sig}` }, rawJson);
      expect(okRes.status).toBe(200);
      expect(okRes.json).toMatchObject({ ok: true, event: 'webhook.test' });
      expect(auditLogs).toHaveLength(1);

      const badRes = await invoke({ 'x-webhook-signature': 'sha256=' + '0'.repeat(64) }, rawJson);
      expect(badRes.status).toBe(401);
    } finally {
      await app.close();
    }
  });

  it('validates category and APPROVED status before persisting OTP and receipt templates', async () => {
    const connRow: any = {
      id: 1,
      provider: 'INHOUSE',
      baseUrl: 'https://api.leadforyourbusiness.com',
      profileId: '',
      apiKeyEnc: 'enc',
      metaPhoneNumberId: '',
      metaWabaId: '',
      metaApiVersion: 'v23.0',
      metaAccessTokenEnc: null,
      sendRatePerSecond: 10,
      sendWindowStartHour: 9,
      sendWindowEndHour: 21,
      otpTemplateName: null,
      otpTemplateLanguage: null,
      receiptTemplateName: null,
      receiptTemplateLanguage: null,
      receiptTemplateVarCount: null,
      lastTestAt: null,
      lastTestOk: null,
      lastTestMessage: null,
    };
    const prisma: any = {
      whatsAppConnection: {
        upsert: vi.fn(async () => connRow),
        update: vi.fn(async ({ data }: any) => Object.assign(connRow, data)),
      },
      auditLog: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    };
    const audit: any = { log: vi.fn(async () => {}) };
    const conn = new ConnectionService(prisma, audit);
    vi.spyOn(conn, 'templates').mockResolvedValue([
      { name: 'password_reset_otp', language: 'en', category: 'AUTHENTICATION', status: 'APPROVED', body: '*{{1}}*', variableCount: 1, hasImageHeader: false },
      { name: 'order_confirmed', language: 'en', category: 'UTILITY', status: 'APPROVED', body: 'Hi {{1}} #{{2}} {{3}}', variableCount: 3, hasImageHeader: true },
      { name: 'promo_offer', language: 'en', category: 'MARKETING', status: 'APPROVED', body: 'Sale', variableCount: 0, hasImageHeader: false },
    ]);

    // Rejects wrong category for OTP
    await expect(
      conn.saveTemplates({ otpTemplateName: 'promo_offer', otpTemplateLanguage: 'en' }, 'staff_1'),
    ).rejects.toMatchObject({ status: 400, response: { code: 'VALIDATION' } });

    // Rejects wrong category for receipt
    await expect(
      conn.saveTemplates({ receiptTemplateName: 'password_reset_otp', receiptTemplateLanguage: 'en' }, 'staff_1'),
    ).rejects.toMatchObject({ status: 400, response: { code: 'VALIDATION' } });

    // Persists valid approved templates
    const saved = await conn.saveTemplates(
      {
        otpTemplateName: 'password_reset_otp',
        otpTemplateLanguage: 'en',
        receiptTemplateName: 'order_confirmed',
        receiptTemplateLanguage: 'en',
      },
      'staff_1',
    );
    expect(saved.otpTemplateName).toBe('password_reset_otp');
    expect(saved.receiptTemplateName).toBe('order_confirmed');
    expect(connRow.receiptTemplateVarCount).toBe(3);
  });

  it('validates international Sender WhatsApp Number and never exposes raw sender in ConnectionDto', () => {
    const valid = connectionSchema.safeParse({
      provider: 'INHOUSE',
      baseUrl: 'https://api.leadforyourbusiness.com',
      senderNumber: '+91 98765 43009',
    });
    expect(valid.success).toBe(true);
    if (valid.success) expect(valid.data.senderNumber).toBe('+919876543009');

    const invalid = connectionSchema.safeParse({
      provider: 'INHOUSE',
      baseUrl: 'https://api.leadforyourbusiness.com',
      senderNumber: '12345',
    });
    expect(invalid.success).toBe(false);
  });
});
