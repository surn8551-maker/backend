import type { TemplateInfo } from '../../shared';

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
  headerImageUrl?: string | null;
  /** Stable per recipient; the in-house tool uses it as an idempotency key. */
  clientRef: string;
}

export interface MessagingPort {
  test(): Promise<string>;
  listTemplates(): Promise<TemplateInfo[]>;
  sendTemplate(args: SendTemplateArgs): Promise<{ messageId: string }>;
}

export class ProviderError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
  }
}

const TIMEOUT_MS = 15_000;

async function call(url: string, init: RequestInit & { token: string }): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: { authorization: `Bearer ${init.token}`, 'content-type': 'application/json', accept: 'application/json', ...(init.headers ?? {}) },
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
    const b = body as { error?: { message?: string } | string; message?: string } | null;
    const msg = (typeof b?.error === 'object' ? b.error?.message : b?.error) ?? b?.message ?? `HTTP ${res.status}`;
    const hint = res.status === 404 ? ` (${init.method ?? 'GET'} ${new URL(url).pathname} — verify API Base URL and Profile ID)` : '';
    throw new ProviderError(`${String(msg).slice(0, 220)}${hint}`.slice(0, 300), res.status === 429 || res.status >= 500);
  }
  return body;
}

const countVars = (body: string) => new Set([...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => m[1])).size;

export class InHouseProvider implements MessagingPort {
  constructor(private readonly baseUrl: string, private readonly profileId: string, private readonly apiKey: string) {}

  private url(path: string) {
    return `${this.baseUrl.replace(/\/+$/, '')}/v1/profiles/${encodeURIComponent(this.profileId)}${path}`;
  }

  async test(): Promise<string> {
    const b = (await call(this.url(''), { method: 'GET', token: this.apiKey })) as { name?: string; phone?: string } | null;
    return `Connected to profile ${b?.name ?? this.profileId}${b?.phone ? ` (${b.phone})` : ''}`;
  }

  async listTemplates(): Promise<TemplateInfo[]> {
    const b = (await call(this.url('/templates'), { method: 'GET', token: this.apiKey })) as
      | { templates?: { name: string; language: string; category?: string; status?: string; body?: string; headerType?: string }[] }
      | null;
    return (b?.templates ?? []).map((t) => ({
      name: t.name,
      language: t.language,
      category: t.category ?? 'MARKETING',
      status: t.status ?? 'APPROVED',
      body: t.body ?? '',
      variableCount: countVars(t.body ?? ''),
      hasImageHeader: (t.headerType ?? '').toUpperCase() === 'IMAGE',
    }));
  }

  async sendTemplate(a: SendTemplateArgs): Promise<{ messageId: string }> {
    const b = (await call(this.url('/messages/template'), {
      method: 'POST',
      token: this.apiKey,
      headers: { 'idempotency-key': a.clientRef },
      body: JSON.stringify({
        to: a.to,
        template: a.template,
        language: a.language,
        bodyParams: a.bodyParams,
        headerImageUrl: a.headerImageUrl ?? undefined,
        clientRef: a.clientRef,
      }),
    })) as { messageId?: string } | null;
    if (!b?.messageId) throw new ProviderError('The WhatsApp tool did not return a messageId', false);
    return { messageId: b.messageId };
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
    })) as { data?: { name: string; language: string; status: string; category: string; components?: { type: string; format?: string; text?: string }[] }[] } | null;
    return (b?.data ?? []).map((t) => {
      const body = t.components?.find((c) => c.type === 'BODY')?.text ?? '';
      const header = t.components?.find((c) => c.type === 'HEADER');
      return {
        name: t.name,
        language: t.language,
        category: t.category,
        status: t.status,
        body,
        variableCount: countVars(body),
        hasImageHeader: header?.format === 'IMAGE',
      };
    });
  }

  async sendTemplate(a: SendTemplateArgs): Promise<{ messageId: string }> {
    const components: unknown[] = [];
    if (a.headerImageUrl) components.push({ type: 'header', parameters: [{ type: 'image', image: { link: a.headerImageUrl } }] });
    if (a.bodyParams.length) components.push({ type: 'body', parameters: a.bodyParams.map((text) => ({ type: 'text', text })) });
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
