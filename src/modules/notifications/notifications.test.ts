import { describe, expect, it, vi } from 'vitest';
import { ConnectionWhatsAppProvider, DisabledWhatsAppProvider, NotificationsService } from './notifications';

describe('ConnectionWhatsAppProvider & NotificationsService', () => {
  it('sends OTP using configured template, language, toWaId and idempotent clientRef', async () => {
    const sendTemplate = vi.fn(async () => ({ messageId: 'wamid.123' }));
    const provider = new ConnectionWhatsAppProvider(
      { port: async () => ({ test: async () => 'ok', listTemplates: async () => [], sendTemplate }) },
      'lfc_otp_auth',
      'en',
    );
    const svc = new NotificationsService(provider);

    await svc.sendOtp('9876543210', '654321', 'otp_ch1');
    expect(sendTemplate).toHaveBeenCalledTimes(1);
    expect(sendTemplate).toHaveBeenCalledWith({
      to: '919876543210',
      template: 'lfc_otp_auth',
      language: 'en',
      bodyParams: ['654321'],
      buttonParams: ['654321'],
      clientRef: 'otp_ch1',
    });
  });

  it('fails closed with 503 OTP_SEND_FAILED when OTP template is missing without exposing the code', async () => {
    const provider = new ConnectionWhatsAppProvider(
      { port: async () => ({ test: async () => 'ok', listTemplates: async () => [], sendTemplate: async () => ({ messageId: 'x' }) }) },
      undefined,
      'en',
    );
    const svc = new NotificationsService(provider);

    await expect(svc.sendOtp('9876543210', '654321', 'otp_ch2')).rejects.toMatchObject({
      status: 503,
      response: { code: 'OTP_SEND_FAILED' },
    });
  });

  it('blocks OTP with 503 WHATSAPP_DISABLED and skips text when WHATSAPP_PROVIDER=disabled', async () => {
    const svc = new NotificationsService(new DisabledWhatsAppProvider());
    await expect(svc.sendOtp('9876543210', '654321', 'otp_ch3')).rejects.toMatchObject({
      status: 503,
      response: { code: 'WHATSAPP_DISABLED' },
    });
    await expect(svc.sendBill('9876543210', { orderNo: 1, totalPaise: 10000, billToken: 'tok', invoiceNumber: 'LFC/2627/000001' })).resolves.toBe(false);
  });

  it('sends email OTP and transactional emails via Nodemailer transport without failing orders on SMTP errors', async () => {
    const sendMail = vi.fn(async () => ({ messageId: 'msg-1' }));
    const svc = new NotificationsService(new DisabledWhatsAppProvider(), { sendMail });

    await svc.sendEmailOtp('Customer@Example.com', '123456');
    expect(sendMail).toHaveBeenCalledTimes(1);
    const otpCall = sendMail.mock.calls[0]![0] as { to: string; subject: string; text: string; html: string };
    expect(otpCall.to).toBe('Customer@Example.com');
    expect(otpCall.text).toContain('123456');

    await svc.sendPaidOrderEmail('Customer@Example.com', {
      branchName: 'Kukatpally',
      orderNo: 42,
      invoiceNumber: '121/2627/000001',
      totalPaise: 25200,
      billToken: 'bill_tok',
      items: [{ name: 'Paneer Tikka', qty: 1 }],
    });
    await svc.sendOwnerPaymentAlert('owner@example.com', {
      branchName: 'Kukatpally',
      orderNo: 42,
      invoiceNumber: '121/2627/000001',
      totalPaise: 25200,
      paymentMethod: 'UPI',
      orderType: 'TAKEAWAY',
    });
    await svc.sendRefundEmail('Customer@Example.com', {
      branchName: 'Kukatpally',
      orderNo: 42,
      totalPaise: 25200,
      reason: 'Item unavailable',
    });
    expect(sendMail).toHaveBeenCalledTimes(4);

    // Non-blocking on SMTP failure for order alerts:
    const failingSvc = new NotificationsService(new DisabledWhatsAppProvider(), {
      sendMail: async () => {
        throw new Error('SMTP down');
      },
    });
    await expect(failingSvc.sendEmailOtp('a@b.com', '123456')).rejects.toMatchObject({ status: 503, response: { code: 'EMAIL_OTP_SEND_FAILED' } });
    await expect(
      failingSvc.sendOwnerPaymentAlert('owner@example.com', {
        branchName: 'Kukatpally',
        orderNo: 42,
        invoiceNumber: '121/2627/000001',
        totalPaise: 25200,
        paymentMethod: 'CASH',
        orderType: 'DINE_IN',
      }),
    ).resolves.toBeUndefined();

    // Fails closed when SMTP is disabled:
    const disabledSvc = new NotificationsService(new DisabledWhatsAppProvider(), null);
    await expect(disabledSvc.sendEmailOtp('a@b.com', '123456')).rejects.toMatchObject({ status: 503, response: { code: 'EMAIL_DISABLED' } });
  });

  it('uses persisted OTP and receipt templates and returns false without throwing on receipt delivery failure', async () => {
    const sendTemplate = vi.fn(async () => ({ messageId: 'wamid.rcpt' }));
    const provider = new ConnectionWhatsAppProvider(
      {
        port: async () => ({ test: async () => 'ok', listTemplates: async () => [], sendTemplate }),
        getOtpTemplate: async () => ({ name: 'password_reset_otp', language: 'en' }),
        getReceiptTemplate: async () => ({
          name: 'order_confirmed',
          language: 'en',
          variableCount: 3,
          headerImageUrl: 'https://qr-orders-one.vercel.app/receipt-header.png',
        }),
      },
      undefined,
      'en',
    );
    const svc = new NotificationsService(provider);

    await svc.sendOtp('9876543210', '112233', 'otp_db');
    expect(sendTemplate).toHaveBeenNthCalledWith(1, {
      to: '919876543210',
      template: 'password_reset_otp',
      language: 'en',
      bodyParams: ['112233'],
      buttonParams: ['112233'],
      clientRef: 'otp_db',
    });

    const sent = await svc.sendBill('9876543210', {
      orderId: 'ord_99',
      customerName: 'Priya',
      orderNo: 42,
      totalPaise: 25200,
      billToken: 'bt_99',
      invoiceNumber: 'LFC/2627/000042',
    });
    expect(sent).toBe(true);
    expect(sendTemplate).toHaveBeenNthCalledWith(2, {
      to: '919876543210',
      template: 'order_confirmed',
      language: 'en',
      bodyParams: ['Priya', '#42', '₹252.00'],
      headerImageUrl: 'https://qr-orders-one.vercel.app/receipt-header.png',
      clientRef: 'receipt_ord_99',
    });

    const failingSvc = new NotificationsService(
      new ConnectionWhatsAppProvider({
        port: async () => ({
          test: async () => 'ok',
          listTemplates: async () => [],
          sendTemplate: async () => {
            throw new Error('Lead 502');
          },
        }),
        getReceiptTemplate: async () => ({ name: 'order_confirmed', language: 'en', variableCount: 3 }),
      }),
    );
    await expect(
      failingSvc.sendBill('9876543210', {
        orderId: 'ord_100',
        orderNo: 43,
        totalPaise: 10000,
        billToken: 'bt_100',
        invoiceNumber: 'LFC/2627/000043',
      }),
    ).resolves.toBe(false);
  });

  it('surfaces non-retryable ProviderError details on OTP failure without exposing the OTP code', async () => {
    const { ProviderError } = await import('../marketing/providers');
    const svc = new NotificationsService(
      new ConnectionWhatsAppProvider({
        port: async () => ({
          test: async () => 'ok',
          listTemplates: async () => [],
          sendTemplate: async () => {
            throw new ProviderError('Template language mismatch', false, 400);
          },
        }),
        getOtpTemplate: async () => ({ name: 'password_reset_otp', language: 'en' }),
      }),
    );

    await expect(svc.sendOtp('9876543210', '998877', 'otp_err')).rejects.toMatchObject({
      status: 503,
      response: {
        code: 'OTP_SEND_FAILED',
        message: 'Could not send WhatsApp OTP (Template language mismatch).',
      },
    });
  });
});
