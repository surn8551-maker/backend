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
    await expect(svc.sendBill('9876543210', { orderNo: 1, totalPaise: 10000, billToken: 'tok', invoiceNumber: 'LFC/2627/000001' })).resolves.toBeUndefined();
  });
});
