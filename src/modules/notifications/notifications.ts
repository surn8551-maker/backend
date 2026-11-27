import { Global, HttpException, Inject, Injectable, Logger, Module } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { formatINR, toWaId } from '../../shared';
import { config } from '../../config';
import { appError } from '../../common/errors';
import { ConnectionService } from '../marketing/connection.service';
import { MarketingModule } from '../marketing/marketing.module';

/**
 * WhatsApp delivery port.
 * - "console": development logger
 * - "connection": reuses the encrypted WhatsAppConnection (InHouseProvider / MetaCloudProvider)
 */
export interface WhatsAppProvider {
  sendOtp(phone: string, code: string, clientRef?: string): Promise<void>;
  sendText(phone: string, text: string): Promise<void>;
}

/** Development provider: writes messages to the API log instead of sending them. */
class ConsoleWhatsAppProvider implements WhatsAppProvider {
  private readonly log = new Logger('WhatsApp(console)');
  async sendOtp(phone: string, code: string) {
    this.log.log(`OTP for ******${phone.slice(-4)}: ${code}`);
  }
  async sendText(phone: string, text: string) {
    this.log.log(`To ******${phone.slice(-4)}: ${text}`);
  }
}

/** Production-safe disabled provider: boots without WhatsApp and blocks OTP with 503 Service Unavailable. */
export class DisabledWhatsAppProvider implements WhatsAppProvider {
  private readonly log = new Logger('WhatsApp(disabled)');

  async sendOtp(phone: string): Promise<never> {
    this.log.warn(`Blocked OTP request for ******${phone.slice(-4)} because WHATSAPP_PROVIDER=disabled`);
    throw appError(503, 'WHATSAPP_DISABLED', 'WhatsApp OTP login is temporarily unavailable. Please order at the counter.');
  }

  async sendText(phone: string): Promise<void> {
    this.log.debug(`Skipped WhatsApp message for ******${phone.slice(-4)} because WHATSAPP_PROVIDER=disabled`);
  }
}

/** Production provider: sends OTP via the configured WhatsAppConnection (InHouseProvider / MetaCloudProvider). */
export class ConnectionWhatsAppProvider implements WhatsAppProvider {
  private readonly log = new Logger('WhatsApp(connection)');

  constructor(
    private readonly connection: Pick<ConnectionService, 'port'>,
    private readonly otpTemplate = config.WHATSAPP_OTP_TEMPLATE,
    private readonly otpLanguage = config.WHATSAPP_OTP_LANGUAGE,
  ) {}

  async sendOtp(phone: string, code: string, clientRef?: string): Promise<void> {
    if (!this.otpTemplate) {
      throw new Error('WHATSAPP_OTP_TEMPLATE is not configured');
    }
    const port = await this.connection.port();
    await port.sendTemplate({
      to: toWaId(phone),
      template: this.otpTemplate,
      language: this.otpLanguage,
      bodyParams: [code],
      clientRef: clientRef ?? `otp_${randomUUID()}`,
    });
  }

  async sendText(phone: string, _text: string): Promise<void> {
    // Transactional bill/ready/refund templates are not configured yet; never block order flows.
    this.log.debug(`Skipped non-template transactional text for ******${phone.slice(-4)} (template not configured)`);
  }
}

export const WHATSAPP = Symbol('WHATSAPP');

@Injectable()
export class NotificationsService {
  private readonly log = new Logger('Notifications');
  constructor(@Inject(WHATSAPP) private readonly wa: WhatsAppProvider) {}

  /** OTP delivery failure must surface to the user (they cannot proceed). */
  async sendOtp(phone: string, code: string, clientRef?: string): Promise<void> {
    try {
      await this.wa.sendOtp(phone, code, clientRef);
    } catch (e) {
      if (e instanceof HttpException) throw e;
      this.log.error(`OTP send failed for ******${phone.slice(-4)}: ${(e as Error).message}`);
      throw appError(503, 'OTP_SEND_FAILED', 'Could not send the code right now. Please try again shortly.');
    }
  }

  /** Bill/ready messages are best-effort: the order is already valid; failures are logged, not thrown. */
  async sendBill(phone: string, args: { orderNo: number; totalPaise: number; billToken: string; invoiceNumber: string }) {
    const url = `${config.CUSTOMER_ORIGIN}/bill/${args.billToken}`;
    await this.safe(phone, `Thank you! Order #${args.orderNo} is confirmed. Bill ${args.invoiceNumber} for ${formatINR(args.totalPaise)}: ${url}`);
  }

  async sendReady(phone: string, args: { orderNo: number; type: 'DINE_IN' | 'TAKEAWAY' }) {
    await this.safe(
      phone,
      args.type === 'TAKEAWAY'
        ? `Order #${args.orderNo} is ready for pickup at the counter.`
        : `Order #${args.orderNo} is ready and will be served shortly.`,
    );
  }

  async sendRefund(phone: string, args: { orderNo: number; totalPaise: number }) {
    await this.safe(phone, `Order #${args.orderNo}: ${formatINR(args.totalPaise)} has been refunded. Sorry for the inconvenience.`);
  }

  private async safe(phone: string, text: string) {
    try {
      await this.wa.sendText(phone, text);
    } catch (e) {
      this.log.error(`WhatsApp send failed: ${(e as Error).message}`);
    }
  }
}

@Global()
@Module({
  imports: [MarketingModule],
  providers: [
    {
      provide: WHATSAPP,
      inject: [ConnectionService],
      useFactory: (connection: ConnectionService): WhatsAppProvider => {
        switch (config.WHATSAPP_PROVIDER) {
          case 'connection':
            return new ConnectionWhatsAppProvider(connection);
          case 'disabled':
            return new DisabledWhatsAppProvider();
          case 'console':
            return new ConsoleWhatsAppProvider();
        }
      },
    },
    NotificationsService,
  ],
  exports: [NotificationsService],
})
export class NotificationsModule {}
