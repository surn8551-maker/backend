import { Global, HttpException, Inject, Injectable, Logger, Module, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { formatINR, maskPhone, toWaId } from '../../shared';
import { config } from '../../config';
import { appError } from '../../common/errors';
import { AuditService } from '../../common/audit.service';
import { ConnectionService } from '../marketing/connection.service';
import { ProviderError } from '../marketing/providers';
import { resolveTemplateMapping, type TemplateVariableContext } from '../marketing/template-variables';
import { MarketingModule } from '../marketing/marketing.module';
import {
  otpEmailTemplate,
  ownerPaymentAlertEmailTemplate,
  paidOrderEmailTemplate,
  refundEmailTemplate,
  type EmailContent,
} from './email-templates';

/**
 * WhatsApp delivery port.
 * - "console": development logger
 * - "connection": reuses the encrypted WhatsAppConnection (InHouseProvider / MetaCloudProvider)
 * - "disabled": production-safe mode while WhatsApp is postponed (blocks OTP with 503)
 */
export interface WhatsAppReceiptArgs {
  orderId: string;
  orderNo: number;
  customerName?: string | null;
  totalPaise: number;
  invoiceNumber: string;
  billToken: string;
}

export interface OtpDispatchResult {
  provider?: string;
  messageId?: string;
  localMessageId?: string;
  httpStatus?: number;
  status?: string;
}

export interface WhatsAppProvider {
  sendOtp(phone: string, code: string, clientRef?: string): Promise<OtpDispatchResult | void>;
  sendText(phone: string, text: string): Promise<void>;
  sendReceipt?(phone: string, args: WhatsAppReceiptArgs): Promise<boolean>;
}

/** Development provider: writes messages to the API log instead of sending them. */
class ConsoleWhatsAppProvider implements WhatsAppProvider {
  private readonly log = new Logger('WhatsApp(console)');
  async sendOtp(phone: string, code: string): Promise<OtpDispatchResult> {
    this.log.log(`OTP for ******${phone.slice(-4)}: ${code}`);
    return { provider: 'console', status: 'CONSOLE_ONLY' };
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
    private readonly connection: Pick<ConnectionService, 'port'> &
      Partial<Pick<ConnectionService, 'getOtpTemplate' | 'getReceiptTemplate' | 'getReceiptContext'>>,
    private readonly otpTemplate = config.WHATSAPP_OTP_TEMPLATE,
    private readonly otpLanguage = config.WHATSAPP_OTP_LANGUAGE,
  ) {}

  async sendOtp(phone: string, code: string, clientRef?: string): Promise<OtpDispatchResult> {
    const tpl = (await this.connection.getOtpTemplate?.()) ?? (this.otpTemplate ? { name: this.otpTemplate, language: this.otpLanguage } : null);
    if (!tpl) {
      throw new Error('WhatsApp OTP template is not configured');
    }
    const localMessageId = clientRef ?? `otp_${randomUUID()}`;
    const resolved = tpl.mapping
      ? resolveTemplateMapping(tpl.mapping, { otpCode: code, customer: { phone } })
      : { bodyParams: [code], buttonParams: [code] };
    const buttonParams = resolved.buttonParams?.length ? resolved.buttonParams : [code];
    const port = await this.connection.port();
    const res = await port.sendTemplate({
      to: toWaId(phone),
      template: tpl.name,
      language: tpl.language,
      bodyParams: resolved.bodyParams,
      buttonParams,
      ...(resolved.headerImageUrl ? { headerImageUrl: resolved.headerImageUrl } : {}),
      clientRef: localMessageId,
    });
    return {
      provider: 'connection',
      messageId: res.messageId,
      localMessageId,
      ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
      status: res.status ?? 'ACCEPTED',
    };
  }

  async sendReceipt(phone: string, args: WhatsAppReceiptArgs): Promise<boolean> {
    const tpl = await this.connection.getReceiptTemplate?.();
    if (!tpl) {
      this.log.warn(`Skipped WhatsApp receipt for order #${args.orderNo} (no approved receipt template selected)`);
      return false;
    }

    let bodyParams: string[];
    let buttonParams: string[] | undefined;
    let headerImageUrl: string | null | undefined = tpl.headerImageUrl;

    if (tpl.mapping) {
      const dbCtx = await this.connection.getReceiptContext?.(args.orderId).catch(() => null);
      const ctx: TemplateVariableContext = {
        ...dbCtx,
        customer: {
          name: args.customerName,
          phone,
          ...dbCtx?.customer,
        },
        order: dbCtx?.order ?? {
          id: args.orderId,
          orderNo: args.orderNo,
          type: 'TAKEAWAY',
          status: 'PLACED',
          billType: 'GST',
          customerName: args.customerName,
          subtotalPaise: args.totalPaise,
          discountPaise: 0,
          couponDiscountPaise: 0,
          taxablePaise: args.totalPaise,
          gstRateBp: 0,
          cgstPaise: 0,
          sgstPaise: 0,
          totalPaise: args.totalPaise,
          billToken: args.billToken,
        },
        invoice: dbCtx?.invoice ?? { number: args.invoiceNumber },
        customerOrigin: dbCtx?.customerOrigin ?? config.CUSTOMER_ORIGIN,
      };
      const resolved = resolveTemplateMapping(tpl.mapping, ctx, { defaultHeaderImageUrl: tpl.headerImageUrl });
      bodyParams = resolved.bodyParams;
      buttonParams = resolved.buttonParams;
      headerImageUrl = resolved.headerImageUrl ?? tpl.headerImageUrl;
    } else {
      const customer = args.customerName?.trim() || 'Customer';
      const orderRef = `#${args.orderNo}`;
      const total = formatINR(args.totalPaise);
      bodyParams =
        tpl.variableCount <= 0
          ? []
          : tpl.variableCount === 1
            ? [args.invoiceNumber]
            : tpl.variableCount === 2
              ? [customer, orderRef]
              : [customer, orderRef, total];
    }

    const port = await this.connection.port();
    await port.sendTemplate({
      to: toWaId(phone),
      template: tpl.name,
      language: tpl.language,
      bodyParams,
      ...(buttonParams?.length ? { buttonParams } : {}),
      ...(headerImageUrl ? { headerImageUrl } : {}),
      clientRef: `receipt_${args.orderId}`,
    });
    return true;
  }

  async sendText(phone: string, _text: string): Promise<void> {
    // Transactional bill/ready/refund templates are not configured yet; never block order flows.
    this.log.debug(`Skipped non-template transactional text for ******${phone.slice(-4)} (template not configured)`);
  }
}

export const WHATSAPP = Symbol('WHATSAPP');
export const EMAIL_TRANSPORT = Symbol('EMAIL_TRANSPORT');

export interface MailSender {
  sendMail(opts: { from: string; to: string; subject: string; text: string; html: string }): Promise<unknown>;
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!local || !domain) return '***';
  return `${local.slice(0, 1)}***@${domain}`;
}

@Injectable()
export class NotificationsService {
  private readonly log = new Logger('Notifications');
  constructor(
    @Inject(WHATSAPP) private readonly wa: WhatsAppProvider,
    @Inject(EMAIL_TRANSPORT) private readonly mailer: MailSender | null = null,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /** OTP delivery failure must surface to the user (they cannot proceed). */
  async sendOtp(phone: string, code: string, clientRef?: string): Promise<void> {
    const timestamp = new Date().toISOString();
    const phoneSuffix = maskPhone(phone);
    try {
      const res = await this.wa.sendOtp(phone, code, clientRef);
      const localMessageId = res?.localMessageId ?? clientRef ?? null;
      this.log.log(
        JSON.stringify({
          event: 'whatsapp.otp.dispatched',
          timestamp,
          provider: res?.provider ?? config.WHATSAPP_PROVIDER,
          httpStatus: res?.httpStatus ?? null,
          status: res?.status ?? 'ACCEPTED',
          messageId: res?.messageId ?? null,
          localMessageId,
          phoneSuffix,
        }),
      );
      await this.audit?.log(null, 'whatsapp.otp', 'WhatsAppConnection', '1', {
        ok: true,
        provider: res?.provider ?? config.WHATSAPP_PROVIDER,
        httpStatus: res?.httpStatus ?? null,
        status: res?.status ?? 'ACCEPTED',
        messageId: res?.messageId ?? null,
        localMessageId,
        phoneSuffix,
      }).catch(() => {});
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unknown error';
      const pe = e instanceof ProviderError ? e : null;
      this.log.error(
        JSON.stringify({
          event: 'whatsapp.otp.failed',
          timestamp,
          provider: config.WHATSAPP_PROVIDER,
          httpStatus: pe?.status ?? null,
          leadErrorCode: pe?.errorCode ?? null,
          leadErrorMessage: msg.slice(0, 200),
          localMessageId: clientRef ?? null,
          phoneSuffix,
        }),
      );
      await this.audit?.log(null, 'whatsapp.otp', 'WhatsAppConnection', '1', {
        ok: false,
        provider: config.WHATSAPP_PROVIDER,
        httpStatus: pe?.status ?? null,
        leadErrorCode: pe?.errorCode ?? null,
        status: pe ? `HTTP_${pe.status ?? 'ERR'}` : 'ERROR',
        localMessageId: clientRef ?? null,
        phoneSuffix,
        error: msg.slice(0, 200),
      }).catch(() => {});
      if (e instanceof HttpException) throw e;
      if (e instanceof ProviderError) {
        if (e.status === 401 || e.status === 403) {
          throw appError(503, 'OTP_SEND_FAILED', 'WhatsApp OTP service rejected authentication. Please contact the restaurant.');
        }
        if (e.status === 400 || e.status === 404 || e.status === 422 || !e.retryable) {
          throw appError(503, 'OTP_SEND_FAILED', `Could not send WhatsApp OTP (${msg.slice(0, 140)}).`);
        }
      }
      throw appError(503, 'OTP_SEND_FAILED', 'Could not send the code right now. Please try again shortly.');
    }
  }

  /** Email OTP delivery: fails closed when SMTP is disabled or delivery fails; never logs OTP or credentials. */
  async sendEmailOtp(email: string, code: string, expiresMinutes = 5, shopName = 'Lakhan Food Corner'): Promise<void> {
    if (!this.mailer) {
      this.log.warn(`Blocked email OTP for ${maskEmail(email)} because SMTP_ENABLED=false`);
      throw appError(503, 'EMAIL_DISABLED', 'Email verification is temporarily unavailable.');
    }
    const content = otpEmailTemplate({ shopName, code, expiresMinutes });
    try {
      await this.sendEmail(email, content);
    } catch (e) {
      this.log.error(`Email OTP send failed for ${maskEmail(email)}: ${(e as Error).message}`);
      throw appError(503, 'EMAIL_OTP_SEND_FAILED', 'Could not send the verification email right now. Please try again shortly.');
    }
  }

  async sendPaidOrderEmail(
    email: string,
    args: { shopName?: string; branchName: string; orderNo: number; invoiceNumber: string; totalPaise: number; billToken: string; items: { name: string; qty: number }[] },
  ): Promise<void> {
    const billUrl = `${config.CUSTOMER_ORIGIN}/bill/${args.billToken}`;
    const content = paidOrderEmailTemplate({
      shopName: args.shopName ?? 'Lakhan Food Corner',
      branchName: args.branchName,
      orderNo: args.orderNo,
      invoiceNumber: args.invoiceNumber,
      totalPaise: args.totalPaise,
      billUrl,
      items: args.items,
    });
    await this.safeEmail(email, content);
  }

  async sendRefundEmail(
    email: string,
    args: { shopName?: string; branchName: string; orderNo: number; totalPaise: number; reason?: string | null },
  ): Promise<void> {
    const content = refundEmailTemplate({
      shopName: args.shopName ?? 'Lakhan Food Corner',
      branchName: args.branchName,
      orderNo: args.orderNo,
      totalPaise: args.totalPaise,
      reason: args.reason,
    });
    await this.safeEmail(email, content);
  }

  async sendOwnerPaymentAlert(
    email: string,
    args: { shopName?: string; branchName: string; orderNo: number; invoiceNumber: string; totalPaise: number; paymentMethod: string; orderType: string },
  ): Promise<void> {
    const content = ownerPaymentAlertEmailTemplate({
      shopName: args.shopName ?? 'Lakhan Food Corner',
      branchName: args.branchName,
      orderNo: args.orderNo,
      invoiceNumber: args.invoiceNumber,
      totalPaise: args.totalPaise,
      paymentMethod: args.paymentMethod,
      orderType: args.orderType,
    });
    await this.safeEmail(email, content);
  }

  /** Bill/ready messages are best-effort: the order is already valid; failures are logged, not thrown. */
  async sendBill(
    phone: string,
    args: { orderId?: string; customerName?: string | null; orderNo: number; totalPaise: number; billToken: string; invoiceNumber: string },
  ): Promise<boolean> {
    if (this.wa.sendReceipt && args.orderId) {
      try {
        return await this.wa.sendReceipt(phone, {
          orderId: args.orderId,
          orderNo: args.orderNo,
          customerName: args.customerName,
          totalPaise: args.totalPaise,
          invoiceNumber: args.invoiceNumber,
          billToken: args.billToken,
        });
      } catch (e) {
        this.log.error(`WhatsApp receipt failed for order #${args.orderNo} (******${phone.slice(-4)}): ${(e as Error).message}`);
        return false;
      }
    }
    const url = `${config.CUSTOMER_ORIGIN}/bill/${args.billToken}`;
    await this.safe(phone, `Thank you! Order #${args.orderNo} is confirmed. Bill ${args.invoiceNumber} for ${formatINR(args.totalPaise)}: ${url}`);
    return false;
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

  private async sendEmail(to: string, content: EmailContent): Promise<void> {
    if (!this.mailer) return;
    const from = config.SMTP_FROM ?? (config.SMTP_USER ? `Lakhan Food Corner <${config.SMTP_USER}>` : 'no-reply@localhost');
    await this.mailer.sendMail({ from, to, subject: content.subject, text: content.text, html: content.html });
  }

  private async safeEmail(to: string, content: EmailContent): Promise<void> {
    if (!this.mailer) return;
    try {
      await this.sendEmail(to, content);
    } catch (e) {
      this.log.error(`Email send failed for ${maskEmail(to)}: ${(e as Error).message}`);
    }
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
    {
      provide: EMAIL_TRANSPORT,
      useFactory: (): Transporter | null => {
        if (!config.SMTP_ENABLED || !config.SMTP_USER || !config.SMTP_PASS) return null;
        return nodemailer.createTransport({
          host: config.SMTP_HOST,
          port: config.SMTP_PORT,
          secure: config.SMTP_SECURE,
          auth: { user: config.SMTP_USER, pass: config.SMTP_PASS },
        });
      },
    },
    NotificationsService,
  ],
  exports: [NotificationsService],
})
export class NotificationsModule {}
