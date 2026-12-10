import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config', () => ({
  config: {
    NODE_ENV: 'production',
    WEB_ORIGIN: 'https://admin.example.com',
    CUSTOMER_ORIGIN: 'https://order.example.com',
    WHATSAPP_OTP_LANGUAGE: 'en',
  },
}));

import { WHATSAPP_TEMPLATE_FIELDS, type TemplateInfo } from '../../shared';
import { InHouseProvider } from './providers';
import { ConnectionService } from './connection.service';
import { ConnectionWhatsAppProvider, NotificationsService } from '../notifications/notifications';
import {
  extractBodyPlaceholders,
  resolveTemplateMapping,
  TEMPLATE_VARIABLE_RESOLVERS,
  validateTemplateMappingAgainstLead,
  type TemplateVariableContext,
} from './template-variables';

describe('WhatsApp template variable registry & Lead mapping', () => {
  it('provides a working resolver for all 48 registered WHATSAPP_TEMPLATE_FIELDS keys', () => {
    expect(WHATSAPP_TEMPLATE_FIELDS).toHaveLength(48);
    const fullCtx: TemplateVariableContext = {
      otpCode: '654321',
      shop: {
        shopName: 'Lakhan Food Corner',
        address: 'Main Road, Hyderabad',
        phone: '9876500000',
        gstin: '36AABFL1234F1Z5',
        fssaiNo: '13624011000123',
        sacCode: '996331',
      },
      branch: {
        id: 'br_1',
        code: 'KUK',
        name: 'Kukatpally',
        address: 'Road No 1, KPHB',
        phone: '9876511111',
        gstin: '36AABFL1234F1Z5',
        fssaiNo: '13624011000999',
        isMain: false,
      },
      customer: { name: 'Priya', phone: '9876543210', email: 'priya@example.com', gstin: '36AABCU9603R1ZM' },
      order: {
        id: 'ord_1',
        orderNo: 42,
        type: 'DINE_IN',
        status: 'PLACED',
        paymentStatus: 'PAID',
        billType: 'GST',
        customerName: 'Priya S',
        customerGstin: '36AABCU9603R1ZM',
        note: 'Less spicy',
        tableLabel: 'T4',
        subtotalPaise: 26000,
        discountPaise: 2000,
        couponCode: 'WELCOME20',
        couponDiscountPaise: 2000,
        taxablePaise: 24000,
        gstRateBp: 500,
        cgstPaise: 600,
        sgstPaise: 600,
        totalPaise: 25200,
        billToken: 'bt_42',
        createdAt: new Date('2026-12-10T07:00:00Z'),
        paidAt: new Date('2026-12-10T07:01:00Z'),
        items: [{ name: 'Paneer Tikka', qty: 2 }],
      },
      invoice: { number: 'KUK/2627/000042' },
      payment: { method: 'UPI', provider: 'razorpay', amountPaise: 25200 },
    };

    for (const def of WHATSAPP_TEMPLATE_FIELDS) {
      expect(typeof TEMPLATE_VARIABLE_RESOLVERS[def.key]).toBe('function');
      const val = TEMPLATE_VARIABLE_RESOLVERS[def.key](fullCtx, 'Fallback');
      expect(String(val ?? '').trim().length, `Resolver for ${def.key} returned empty`).toBeGreaterThan(0);
    }
  });

  it('maps 3-variable, 5-variable, and 7-variable templates with required header/button params', () => {
    const ctx: TemplateVariableContext = {
      shop: { shopName: 'Lakhan Food Corner', address: 'Hyd', phone: '9876500000', sacCode: '996331' },
      branch: { id: 'b1', code: 'KUK', name: 'Kukatpally', address: 'KPHB', phone: '9876511111', isMain: false },
      customer: { name: 'Priya', phone: '9876543210' },
      order: {
        id: 'ord_1',
        orderNo: 42,
        type: 'TAKEAWAY',
        status: 'PLACED',
        paymentStatus: 'PAID',
        billType: 'GST',
        subtotalPaise: 26000,
        discountPaise: 2000,
        couponCode: 'WELCOME20',
        couponDiscountPaise: 2000,
        taxablePaise: 24000,
        gstRateBp: 500,
        cgstPaise: 600,
        sgstPaise: 600,
        totalPaise: 25200,
        billToken: 'bt_42',
        items: [{ name: 'Paneer Tikka', qty: 2 }],
      },
      invoice: { number: 'KUK/2627/000042' },
      payment: { method: 'UPI', provider: 'razorpay', amountPaise: 25200 },
    };

    // 3-variable template
    const res3 = resolveTemplateMapping(
      {
        body: [
          { index: 1, field: 'customer.name' },
          { index: 2, field: 'order.no' },
          { index: 3, field: 'totals.total' },
        ],
      },
      ctx,
    );
    expect(res3.bodyParams).toEqual(['Priya', '#42', '₹252.00']);

    // 5-variable template with image header
    const res5 = resolveTemplateMapping(
      {
        body: [
          { index: 1, field: 'customer.name' },
          { index: 2, field: 'branch.name' },
          { index: 3, field: 'items.summary' },
          { index: 4, field: 'gst.totalTaxAmount' },
          { index: 5, field: 'totals.total' },
        ],
        headerImageUrl: 'https://order.example.com/receipt-header.png',
      },
      ctx,
    );
    expect(res5.bodyParams).toEqual(['Priya', 'Kukatpally', '2x Paneer Tikka', '₹12.00', '₹252.00']);
    expect(res5.headerImageUrl).toBe('https://order.example.com/receipt-header.png');

    // 7-variable template with button param
    const res7 = resolveTemplateMapping(
      {
        body: [
          { index: 1, field: 'customer.name' },
          { index: 2, field: 'order.no' },
          { index: 3, field: 'gst.invoiceNumber' },
          { index: 4, field: 'totals.subtotal' },
          { index: 5, field: 'totals.discount' },
          { index: 6, field: 'payment.method' },
          { index: 7, field: 'order.billUrl' },
        ],
        buttons: [{ index: 0, field: 'order.billToken' }],
      },
      ctx,
    );
    expect(res7.bodyParams).toEqual([
      'Priya',
      '#42',
      'KUK/2627/000042',
      '₹260.00',
      '₹20.00',
      'UPI',
      'https://order.example.com/bill/bt_42',
    ]);
    expect(res7.buttonParams).toEqual(['bt_42']);
  });

  it('always sends OTP buttonParams for Meta #131008 even when Lead omits button metadata', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          templates: [{ name: 'lfc_otp', language: 'en', category: 'AUTHENTICATION', status: 'APPROVED', body: '*{{1}}* is your code' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as any;

    try {
      const inHouse = new InHouseProvider('https://api.leadforyourbusiness.com', 'lead_key');
      const tpls = await inHouse.listTemplates();
      expect(tpls[0]?.buttonParamCount).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }

    const sendTemplate = vi.fn(async () => ({ messageId: 'wamid.otp1' }));
    const provider = new ConnectionWhatsAppProvider({
      port: async () => ({ test: async () => 'ok', listTemplates: async () => [], sendTemplate }),
      getOtpTemplate: async () => ({
        name: 'lfc_otp',
        language: 'en',
        mapping: { body: [{ index: 1, field: 'otp.code' }] },
      }),
    });
    const svc = new NotificationsService(provider);
    await svc.sendOtp('9876543210', '654321', 'otp_meta_131008');
    expect(sendTemplate).toHaveBeenCalledWith({
      to: '919876543210',
      template: 'lfc_otp',
      language: 'en',
      bodyParams: ['654321'],
      buttonParams: ['654321'],
      clientRef: 'otp_meta_131008',
    });
  });

  it('resolves customer, order, items, branch, payment, GST, totals, and static fields', () => {
    const ctx: TemplateVariableContext = {
      shop: {
        shopName: 'Lakhan Food Corner',
        address: 'Main Road, Hyderabad',
        phone: '9876500000',
        gstin: '36AABFL1234F1Z5',
        fssaiNo: '13624011000123',
        sacCode: '996331',
      },
      branch: {
        id: 'br_1',
        code: 'KUK',
        name: 'Kukatpally',
        address: 'Road No 1, KPHB',
        phone: '9876511111',
        gstin: null,
        fssaiNo: '13624011000999',
        isMain: false,
      },
      customer: { name: 'Priya', phone: '9876543210', email: 'priya@example.com', gstin: null },
      order: {
        id: 'ord_1',
        orderNo: 42,
        type: 'TAKEAWAY',
        status: 'PLACED',
        paymentStatus: 'PAID',
        billType: 'GST',
        customerName: 'Priya S',
        note: 'Less spicy',
        subtotalPaise: 26000,
        discountPaise: 2000,
        couponCode: 'WELCOME20',
        couponDiscountPaise: 2000,
        taxablePaise: 24000,
        gstRateBp: 500,
        cgstPaise: 600,
        sgstPaise: 600,
        totalPaise: 25200,
        billToken: 'bt_42',
        items: [
          { name: 'Paneer Tikka', qty: 2 },
          { name: 'Butter Naan', qty: 1 },
        ],
      },
      invoice: { number: 'KUK/2627/000042' },
      payment: { method: 'UPI', provider: 'razorpay', amountPaise: 25200 },
    };

    const resolved = resolveTemplateMapping(
      {
        body: [
          { index: 1, field: 'customer.name' },
          { index: 2, field: 'order.no' },
          { index: 3, field: 'items.summary' },
          { index: 4, field: 'branch.name' },
          { index: 5, field: 'gst.totalTaxAmount' },
          { index: 6, field: 'totals.total' },
          { index: 7, field: 'payment.method' },
          { index: 8, field: 'order.billUrl' },
          { index: 9, field: 'static.text', fallback: 'Visit again!' },
        ],
        headerImageUrl: 'https://order.example.com/receipt-header.png',
        buttons: [{ index: 0, field: 'order.billToken' }],
      },
      ctx,
    );

    expect(resolved.bodyParams).toEqual([
      'Priya S',
      '#42',
      '2x Paneer Tikka, 1x Butter Naan',
      'Kukatpally',
      '₹12.00',
      '₹252.00',
      'UPI',
      'https://order.example.com/bill/bt_42',
      'Visit again!',
    ]);
    expect(resolved.buttonParams).toEqual(['bt_42']);
    expect(resolved.headerImageUrl).toBe('https://order.example.com/receipt-header.png');
  });

  it('validates body, header, and button parameters against Lead documented API', () => {
    const receiptTpl: TemplateInfo = {
      name: 'order_confirmed',
      language: 'en',
      category: 'UTILITY',
      status: 'APPROVED',
      body: 'Hi {{1}}, order {{2}} at {{3}} total {{4}}',
      variableCount: 4,
      bodyPlaceholders: extractBodyPlaceholders('Hi {{1}}, order {{2}} at {{3}} total {{4}}'),
      hasImageHeader: true,
      headerType: 'IMAGE',
      buttonParamCount: 1,
    };

    // Missing placeholder {{4}}, missing headerImageUrl, missing button param
    const errs = validateTemplateMappingAgainstLead(
      receiptTpl,
      {
        body: [
          { index: 1, field: 'customer.name' },
          { index: 2, field: 'order.no' },
          { index: 3, field: 'branch.name' },
        ],
        headerImageUrl: '',
      },
      { kind: 'receipt' },
    );
    expect(errs).toEqual(
      expect.arrayContaining([
        expect.stringContaining('{{4}}'),
        expect.stringContaining('headerImageUrl'),
        expect.stringContaining('Button parameter #1'),
      ]),
    );

    // Unsupported dynamic TEXT header
    const dynamicTextHeaderTpl: TemplateInfo = {
      ...receiptTpl,
      hasImageHeader: false,
      headerType: 'TEXT',
      headerHasVariable: true,
      buttonParamCount: 0,
    };
    const headerErrs = validateTemplateMappingAgainstLead(
      dynamicTextHeaderTpl,
      {
        body: [
          { index: 1, field: 'customer.name' },
          { index: 2, field: 'order.no' },
          { index: 3, field: 'branch.name' },
          { index: 4, field: 'totals.total' },
        ],
      },
      { kind: 'receipt' },
    );
    expect(headerErrs).toEqual([expect.stringContaining('TEXT headers')]);

    // Valid mapping passes
    expect(
      validateTemplateMappingAgainstLead(
        receiptTpl,
        {
          body: [
            { index: 1, field: 'customer.name' },
            { index: 2, field: 'order.no' },
            { index: 3, field: 'branch.name' },
            { index: 4, field: 'totals.total' },
          ],
          headerImageUrl: 'https://order.example.com/receipt-header.png',
          buttons: [{ index: 0, field: 'order.billToken' }],
        },
        { kind: 'receipt' },
      ),
    ).toEqual([]);
  });

  it('persists templateMappings in ConnectionService and resolves them in ConnectionWhatsAppProvider.sendReceipt', async () => {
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
      templateMappings: null,
    };
    const prisma: any = {
      whatsAppConnection: {
        upsert: vi.fn(async () => connRow),
        update: vi.fn(async ({ data }: any) => Object.assign(connRow, data)),
      },
      auditLog: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
    };
    const conn = new ConnectionService(prisma, { log: vi.fn(async () => {}) } as any);
    vi.spyOn(conn, 'templates').mockResolvedValue([
      {
        name: 'order_confirmed',
        language: 'en',
        category: 'UTILITY',
        status: 'APPROVED',
        body: 'Hi {{1}}, {{2}} ({{3}}) total {{4}}',
        variableCount: 4,
        bodyPlaceholders: [1, 2, 3, 4],
        hasImageHeader: true,
        headerType: 'IMAGE',
      },
    ]);

    const saved = await conn.saveTemplates(
      {
        receiptTemplateName: 'order_confirmed',
        receiptTemplateLanguage: 'en',
        receiptMapping: {
          body: [
            { index: 1, field: 'customer.name' },
            { index: 2, field: 'order.no' },
            { index: 3, field: 'items.summary' },
            { index: 4, field: 'totals.total' },
          ],
          headerImageUrl: 'https://order.example.com/receipt-header.png',
        },
      },
      'staff_1',
    );
    expect(saved.receiptMapping?.body).toHaveLength(4);

    const sendTemplate = vi.fn(async () => ({ messageId: 'wamid.mapped' }));
    const provider = new ConnectionWhatsAppProvider({
      port: async () => ({ test: async () => 'ok', listTemplates: async () => [], sendTemplate }),
      getReceiptTemplate: async () => conn.getReceiptTemplate(),
      getReceiptContext: async () => ({
        customer: { name: 'Priya', phone: '9876543210' },
        order: {
          id: 'ord_1',
          orderNo: 42,
          type: 'DINE_IN',
          status: 'PLACED',
          billType: 'GST',
          subtotalPaise: 24000,
          discountPaise: 0,
          couponDiscountPaise: 0,
          taxablePaise: 24000,
          gstRateBp: 500,
          cgstPaise: 600,
          sgstPaise: 600,
          totalPaise: 25200,
          billToken: 'bt_42',
          items: [{ name: 'Masala Dosa', qty: 2 }],
        },
        invoice: { number: 'KUK/2627/000042' },
      }),
    });

    const svc = new NotificationsService(provider);
    const ok = await svc.sendBill('9876543210', {
      orderId: 'ord_1',
      customerName: 'Priya',
      orderNo: 42,
      totalPaise: 25200,
      billToken: 'bt_42',
      invoiceNumber: 'KUK/2627/000042',
    });
    expect(ok).toBe(true);
    expect(sendTemplate).toHaveBeenCalledWith({
      to: '919876543210',
      template: 'order_confirmed',
      language: 'en',
      bodyParams: ['Priya', '#42', '2x Masala Dosa', '₹252.00'],
      headerImageUrl: 'https://order.example.com/receipt-header.png',
      clientRef: 'receipt_ord_1',
    });
  });
});
