import { ConsoleLogger } from '@nestjs/common';

export type AppLogLevel = 'log' | 'warn' | 'error' | 'debug' | 'verbose';

export interface AppLogEntry {
  id: string;
  at: string;
  level: AppLogLevel;
  context: string;
  message: string;
}

const MAX_APP_LOGS = 250;
const buffer: AppLogEntry[] = [];
let seq = 0;

function redact(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/(apiKey|api_key|accessToken|password|secret)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, '$1=[REDACTED]');
}

function formatMessage(message: unknown, optionalParams: unknown[]): { context: string; text: string } {
  let context = 'App';
  const rest = [...optionalParams];
  if (rest.length > 0 && typeof rest[rest.length - 1] === 'string') {
    context = rest.pop() as string;
  }
  const parts = [message, ...rest].map((p) => {
    if (typeof p === 'string') return p;
    if (p instanceof Error) return p.stack || p.message;
    try {
      return JSON.stringify(p);
    } catch {
      return String(p);
    }
  });
  return { context, text: redact(parts.join(' ')).slice(0, 1000) };
}

function pushLog(level: AppLogLevel, message: unknown, optionalParams: unknown[]) {
  const { context, text } = formatMessage(message, optionalParams);
  seq += 1;
  buffer.push({
    id: `app_${seq}`,
    at: new Date().toISOString(),
    level,
    context,
    message: text,
  });
  if (buffer.length > MAX_APP_LOGS) buffer.shift();
}

export class BufferedLogger extends ConsoleLogger {
  override log(message: unknown, ...optionalParams: unknown[]) {
    pushLog('log', message, optionalParams);
    super.log(message, ...optionalParams);
  }

  override warn(message: unknown, ...optionalParams: unknown[]) {
    pushLog('warn', message, optionalParams);
    super.warn(message, ...optionalParams);
  }

  override error(message: unknown, ...optionalParams: unknown[]) {
    pushLog('error', message, optionalParams);
    super.error(message, ...optionalParams);
  }

  override debug(message: unknown, ...optionalParams: unknown[]) {
    pushLog('debug', message, optionalParams);
    super.debug?.(message, ...optionalParams);
  }

  override verbose(message: unknown, ...optionalParams: unknown[]) {
    pushLog('verbose', message, optionalParams);
    super.verbose?.(message, ...optionalParams);
  }
}

export const appLogger = new BufferedLogger();

export function getRecentAppLogs(limit = 150): AppLogEntry[] {
  return buffer.slice(-limit).reverse();
}
