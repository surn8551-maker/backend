import { describe, expect, it, vi } from 'vitest';
import { ConnectionWhatsAppProvider, NotificationsService } from './notifications';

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
});
