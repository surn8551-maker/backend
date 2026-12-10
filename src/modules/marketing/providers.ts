import { Logger } from '@nestjs/common';
import type { TemplateButtonInfo, TemplateHeaderType, TemplateInfo } from '../../shared';
import { extractBodyPlaceholders } from './template-variables';

/**
 * WhatsApp sending port used by campaigns. Two adapters:
 *  - InHouseProvider: the in-house WhatsApp marketing tool, via the connector contract in
 *    docs/whatsapp-integration.md (the tool implements those endpoints).
 *  - MetaCloudProvider: WhatsApp Cloud API (graph.facebook.com) directly.
 * Marketing messages to users outside a 24-hour service window must use approved templates.
 */
export interface SendTemplateArgs {
  /** WhatsApp ID: E.164 without "+", e.g. 919876543210 */
  to: string;
  template: string;
  language: string;
  bodyParams: string[];
  /** Parameters for template buttons (e.g. Authentication/Copy-Code OTP button at index 0). */
  buttonParams?: string[];
  headerImageUrl?: string | null;
  /** Optional business sender phone number (international digits without "+"). */
  senderPhoneNumber?: string | null;
  /** Stable per recipient; the in-house tool uses it as an idempotency key. */
  clientRef: string;
}

export interface SendTemplateResult {
  messageId: string;
  status?: string;
  httpStatus?: number;
}

export interface MessagingPort {
  test(): Promise<string>;
  listTemplates(): Promise<TemplateInfo[]>;
  sendTemplate(args: SendTemplateArgs): Promise<SendTemplateResult>;
  getMessageStatus?(id: string): Promise<unknown>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    readonly errorCode?: string,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 15_000;
const providerLog = new Logger('WhatsAppProvider');

async function callWithMeta(url: string, init: RequestInit & { token: string }): Promise<{ status: number; body: unknown }> {
  let res: Response;
  const method = init.method ?? 'GET';
  const headers: Record<string, string> = {
    authorization: `Bearer ${init.token}`,
    accept: 'application/json',
    'user-agent': 'LakhanFoodCorner/1.0',
    ...(init.body ? { 'content-type': 'application/json' } : {}),
    ...(init.headers as Record<string, string> | undefined),
  };
  try {
    res = await fetch(url, {
      ...init,
      method,
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new ProviderError(`Could not reach the WhatsApp service (${(e as Error).name === 'TimeoutError' ? 'timeout' : 'network error'})`, true);
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text.slice(0, 300);
  }
  if (!res.ok) {
    const server = res.headers.get('server') ?? undefined;
    const cfRay = res.headers.get('cf-ray') ?? undefined;
    const contentType = res.headers.get('content-type') ?? undefined;
    const parsedUrl = new URL(url);
    providerLog.warn(
      `Upstream ${method} ${parsedUrl.origin}${parsedUrl.pathname} failed with HTTP ${res.status} (server=${server ?? 'unknown'}, cf-ray=${cfRay ?? 'none'}, content-type=${contentType ?? 'unknown'})`,
    );
    const b = typeof body === 'object' && body !== null
      ? (body as { error?: { message?: string; code?: string | number } | string; code?: string | number; message?: string | string[] })
      : null;
    const rawCode = (typeof b?.error === 'object' ? b.error?.code : undefined) ?? b?.code;
    const rawMsg =
      (Array.isArray(b?.message) ? b.message.join('; ') : b?.message) ??
      (typeof b?.error === 'object' ? b.error?.message : b?.error);
    const msg = rawMsg ?? `HTTP ${res.status}${server ? ` (${server}${cfRay ? ` · cf-ray ${cfRay}` : ''})` : ''}`;
    const hint = res.status === 404 ? ` (${method} ${parsedUrl.pathname} — verify API Base URL)` : '';
    throw new ProviderError(
      `${String(msg).slice(0, 220)}${hint}`.slice(0, 300),
      res.status === 429 || res.status >= 500,
      res.status,
      rawCode !== undefined ? String(rawCode) : undefined,
    );
  }
  return { status: res.status, body };
}

async function call(url: string, init: RequestInit & { token: string }): Promise<unknown> {
  const { body } = await callWithMeta(url, init);
  return body;
}

const countVars = (body: string) => new Set([...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => m[1])).size;

type RawLeadComponent = {
  type?: string;
  format?: string;
  text?: string;
  buttons?: { type?: string; text?: string; url?: string; example?: string[] }[];
};

type RawLeadTemplate = {
  name?: string;
  templateName?: string;
  language?: string;
  lang?: string;
  category?: string;
  status?: string;
  body?: string;
  headerType?: string;
  headerText?: string;
  header?: { type?: string; text?: string };
  buttons?: { type?: string; text?: string; url?: string; example?: string[] }[];
  components?: RawLeadComponent[];
};

function extractTemplates(body: unknown): RawLeadTemplate[] {
  if (Array.isArray(body)) return body as RawLeadTemplate[];
  if (!body || typeof body !== 'object') return [];
  const obj = body as Record<string, unknown>;
  if (Array.isArray(obj.templates)) return obj.templates as RawLeadTemplate[];
  if (Array.isArray(obj.items)) return obj.items as RawLeadTemplate[];
  if (Array.isArray(obj.data)) return obj.data as RawLeadTemplate[];
  if (obj.data && typeof obj.data === 'object') {
    const data = obj.data as Record<string, unknown>;
    if (Array.isArray(data.templates)) return data.templates as RawLeadTemplate[];
    if (Array.isArray(data.items)) return data.items as RawLeadTemplate[];
  }
  return [];
}

function extractTemplateBody(t: RawLeadTemplate): string {
  if (typeof t.body === 'string') return t.body;
  return t.components?.find((c) => c.type?.toUpperCase() === 'BODY')?.text ?? '';
}

function extractHeaderInfo(t: RawLeadTemplate): {
  headerType: TemplateHeaderType;
  headerText: string | null;
  headerHasVariable: boolean;
  hasImageHeader: boolean;
} {
  const headerComp = t.components?.find((c) => c.type?.toUpperCase() === 'HEADER');
  const rawType = (t.headerType ?? t.header?.type ?? headerComp?.format ?? 'NONE').toUpperCase();
  const headerType: TemplateHeaderType =
    rawType === 'IMAGE' || rawType === 'TEXT' || rawType === 'DOCUMENT' || rawType === 'VIDEO' ? rawType : 'NONE';
  const headerText = t.headerText ?? t.header?.text ?? headerComp?.text ?? null;
  const headerHasVariable = Boolean(headerText && /\{\{\s*\d+\s*\}\}/.test(headerText));
  return {
    headerType,
    headerText,
    headerHasVariable,
    hasImageHeader: headerType === 'IMAGE',
  };
}

function extractButtonsInfo(t: RawLeadTemplate): { buttons: TemplateButtonInfo[]; buttonParamCount: number } {
  const buttonsComp = t.components?.find((c) => c.type?.toUpperCase() === 'BUTTONS');
  const rawButtons = t.buttons ?? buttonsComp?.buttons ?? [];
  const isAuth = String(t.category ?? '').toUpperCase() === 'AUTHENTICATION';
  const buttons: TemplateButtonInfo[] = rawButtons.map((b, index) => {
    const type = String(b.type ?? 'QUICK_REPLY').toUpperCase();
    const url = b.url;
    const hasVarInUrl = Boolean(url && /\{\{\s*\d+\s*\}\}/.test(url));
    const isOtpCopy = type === 'OTP' || type === 'COPY_CODE' || (isAuth && type === 'URL');
    return {
      index,
      type,
      ...(b.text ? { text: b.text } : {}),
      ...(url ? { url } : {}),
      hasVariable: hasVarInUrl || isOtpCopy,
    };
  });
  const detectedCount = buttons.filter((b) => b.hasVariable).length;
  // AUTHENTICATION templates with copy-code/one-tap buttons require buttonParams[0] (Meta #131008) even when Lead omits button metadata.
  const buttonParamCount = isAuth && detectedCount === 0 ? 1 : detectedCount;
  return { buttons, buttonParamCount };
}

export class InHouseProvider implements MessagingPort {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly defaultSenderPhone?: string | null,
  ) {}

  private url(path: string) {
    const raw = (this.baseUrl || 'https://api.leadforyourbusiness.com').trim().replace(/\/+$/, '').replace(/\/api$/i, '');
    try {
      const parsed = new URL(raw);
      if (parsed.hostname === 'leadforyourbusiness.com' || parsed.hostname === 'www.leadforyourbusiness.com' || parsed.hostname === 'api.leadforyourbusiness.com') {
        return `https://api.leadforyourbusiness.com${path}`;
      }
    } catch {
      // fall through to raw
    }
    return `${raw}${path}`;
  }

  async test(): Promise<string> {
    const b = await call(this.url('/ext/v1/templates?status=APPROVED'), { method: 'GET', token: this.apiKey });
    const count = extractTemplates(b).length;
    return `Connected to Lead WhatsApp API (${count} approved template${count === 1 ? '' : 's'})`;
  }

  async listTemplates(): Promise<TemplateInfo[]> {
    const b = await call(this.url('/ext/v1/templates?status=APPROVED'), { method: 'GET', token: this.apiKey });
    return extractTemplates(b)
      .map((t) => {
        const body = extractTemplateBody(t);
        const bodyPlaceholders = extractBodyPlaceholders(body);
        const header = extractHeaderInfo(t);
        const { buttons, buttonParamCount } = extractButtonsInfo(t);
        return {
          name: String(t.name ?? t.templateName ?? ''),
          language: String(t.language ?? t.lang ?? 'en'),
          category: String(t.category ?? 'MARKETING'),
          status: String(t.status ?? 'APPROVED'),
          body,
          variableCount: countVars(body),
          bodyPlaceholders,
          ...header,
          buttons,
          buttonParamCount,
        };
      })
      .filter((t) => Boolean(t.name));
  }

  async sendTemplate(a: SendTemplateArgs): Promise<SendTemplateResult> {
    const phoneSuffix = `******${a.to.slice(-4)}`;
    let httpStatus: number;
    let raw: unknown;
    try {
      const res = await callWithMeta(this.url('/ext/v1/messages/template'), {
        method: 'POST',
        token: this.apiKey,
        headers: { 'idempotency-key': a.clientRef },
        body: JSON.stringify({
          phoneNumber: a.to,
          templateName: a.template,
          language: a.language,
          variables: a.bodyParams,
          ...(a.buttonParams?.length ? { buttonParams: a.buttonParams } : {}),
          ...(a.headerImageUrl ? { headerImageUrl: a.headerImageUrl } : {}),
          localMessageId: a.clientRef,
        }),
      });
      httpStatus = res.status;
      raw = res.body;
    } catch (e) {
      const pe = e instanceof ProviderError ? e : null;
      providerLog.error(
        JSON.stringify({
          event: 'whatsapp.lead.send_error',
          timestamp: new Date().toISOString(),
          template: a.template,
          localMessageId: a.clientRef,
          phoneSuffix,
          httpStatus: pe?.status ?? null,
          leadErrorCode: pe?.errorCode ?? null,
          leadErrorMessage: e instanceof Error ? e.message : 'Unknown error',
        }),
      );
      throw e;
    }
    const b = raw as {
      success?: boolean;
      ok?: boolean;
      status?: string;
      code?: string | number;
      error?: string | { message?: string; code?: string | number };
      message?: string;
      messageId?: string;
      id?: string;
      data?: { messageId?: string; id?: string; status?: string; error?: string; code?: string | number };
    } | null;
    if (b?.success === false || b?.ok === false || b?.status === 'failed' || b?.data?.status === 'failed') {
      const errCode = (typeof b.error === 'object' ? b.error?.code : undefined) ?? b.data?.code ?? b.code;
      const errMsg = (typeof b.error === 'object' ? b.error?.message : b.error) ?? b.data?.error ?? b.message ?? 'WhatsApp provider rejected the message';
      providerLog.error(
        JSON.stringify({
          event: 'whatsapp.lead.rejected',
          timestamp: new Date().toISOString(),
          template: a.template,
          localMessageId: a.clientRef,
          phoneSuffix,
          httpStatus,
          leadErrorCode: errCode !== undefined ? String(errCode) : null,
          leadErrorMessage: String(errMsg).slice(0, 220),
        }),
      );
      throw new ProviderError(String(errMsg).slice(0, 220), false, httpStatus, errCode !== undefined ? String(errCode) : undefined);
    }
    const messageId = b?.messageId ?? b?.data?.messageId ?? b?.id ?? b?.data?.id;
    if (!messageId) {
      providerLog.error(
        JSON.stringify({
          event: 'whatsapp.lead.missing_message_id',
          timestamp: new Date().toISOString(),
          template: a.template,
          localMessageId: a.clientRef,
          phoneSuffix,
          httpStatus,
        }),
      );
      throw new ProviderError('The WhatsApp tool did not return a messageId', false, httpStatus);
    }
    const status = b?.data?.status ?? b?.status;
    providerLog.log(
      JSON.stringify({
        event: 'whatsapp.lead.accepted',
        timestamp: new Date().toISOString(),
        template: a.template,
        httpStatus,
        messageId: String(messageId),
        localMessageId: a.clientRef,
        status: status ? String(status) : 'ACCEPTED',
        phoneSuffix,
      }),
    );
    return { messageId: String(messageId), ...(status ? { status: String(status) } : {}), httpStatus };
  }

  async getMessageStatus(id: string): Promise<unknown> {
    return call(this.url(`/ext/v1/messages/${encodeURIComponent(id)}`), { method: 'GET', token: this.apiKey });
  }
}

export class MetaCloudProvider implements MessagingPort {
  constructor(
    private readonly phoneNumberId: string,
    private readonly wabaId: string,
    private readonly version: string,
    private readonly token: string,
  ) {}

  private url(path: string) {
    return `https://graph.facebook.com/${this.version}/${path}`;
  }

  async test(): Promise<string> {
    const b = (await call(this.url(`${this.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`), {
      method: 'GET',
      token: this.token,
    })) as { display_phone_number?: string; verified_name?: string; quality_rating?: string } | null;
    return `Connected to ${b?.verified_name ?? 'WhatsApp number'} ${b?.display_phone_number ?? ''}${b?.quality_rating ? ` · quality ${b.quality_rating}` : ''}`.trim();
  }

  async listTemplates(): Promise<TemplateInfo[]> {
    const b = (await call(this.url(`${this.wabaId}/message_templates?fields=name,language,status,category,components&limit=200`), {
      method: 'GET',
      token: this.token,
    })) as { data?: RawLeadTemplate[] } | null;
    return (b?.data ?? []).map((t) => {
      const body = extractTemplateBody(t);
      const bodyPlaceholders = extractBodyPlaceholders(body);
      const header = extractHeaderInfo(t);
      const { buttons, buttonParamCount } = extractButtonsInfo(t);
      return {
        name: String(t.name ?? ''),
        language: String(t.language ?? 'en'),
        category: String(t.category ?? 'MARKETING'),
        status: String(t.status ?? 'APPROVED'),
        body,
        variableCount: countVars(body),
        bodyPlaceholders,
        ...header,
        buttons,
        buttonParamCount,
      };
    });
  }

  async sendTemplate(a: SendTemplateArgs): Promise<{ messageId: string; status?: string }> {
    const components: unknown[] = [];
    if (a.headerImageUrl) components.push({ type: 'header', parameters: [{ type: 'image', image: { link: a.headerImageUrl } }] });
    if (a.bodyParams.length) components.push({ type: 'body', parameters: a.bodyParams.map((text) => ({ type: 'text', text })) });
    if (a.buttonParams?.length) {
      a.buttonParams.forEach((text, index) => {
        components.push({
          type: 'button',
          sub_type: 'url',
          index: String(index),
          parameters: [{ type: 'text', text }],
        });
      });
    }
    const b = (await call(this.url(`${this.phoneNumberId}/messages`), {
      method: 'POST',
      token: this.token,
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: a.to,
        type: 'template',
        template: { name: a.template, language: { code: a.language }, ...(components.length ? { components } : {}) },
        biz_opaque_callback_data: a.clientRef,
      }),
    })) as { messages?: { id: string }[] } | null;
    const id = b?.messages?.[0]?.id;
    if (!id) throw new ProviderError('WhatsApp did not return a message id', false);
    return { messageId: id };
  }
}
