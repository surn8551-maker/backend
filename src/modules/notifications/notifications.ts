import { Global, Inject, Injectable, Logger, Module } from '@nestjs/common';
import { formatINR } from '../../shared';
import { config } from '../../config';
import { appError } from '../../common/errors';

/**
 * WhatsApp delivery port. To integrate the in-house WhatsApp tool:
 *  1. implement this interface in e.g. InHouseWhatsAppProvider (HTTP call to that API, with timeout),
 *  2. add its name to WHATSAPP_PROVIDER in config.ts and select it in the factory below.
 * OTP messages normally require an approved "authentication" template on the WhatsApp Business account.
 */
export interface WhatsAppProvider {
  sendOtp(phone: string, code: string): Promise<void>;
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

export const WHATSAPP = Symbol('WHATSAPP');

@Injectable()
export class NotificationsService {
  private readonly log = new Logger('Notifications');
  constructor(@Inject(WHATSAPP) private readonly wa: WhatsAppProvider) {}

  /** OTP delivery failure must surface to the user (they cannot proceed). */
  async sendOtp(phone: string, code: string): Promise<void> {
    try {
      await this.wa.sendOtp(phone, code);
    } catch (e) {
      this.log.error(`OTP send failed: ${(e as Error).message}`);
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
  providers: [
    {
      provide: WHATSAPP,
      useFactory: (): WhatsAppProvider => {
        switch (config.WHATSAPP_PROVIDER) {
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
