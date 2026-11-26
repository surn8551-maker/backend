import { ArgumentsHost, Catch, ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ApiErrorBody } from '../shared';

/** Normalises every error into ApiErrorBody. Unknown errors are logged with a requestId and hidden from clients. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly log = new Logger('Error');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();
    const requestId = randomUUID().slice(0, 8);
    let body: ApiErrorBody;

    if (res.headersSent) return;
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const r = exception.getResponse();
      const obj = (typeof r === 'object' && r !== null ? r : { message: r }) as Record<string, unknown>;
      const retryAfter = Number(res.getHeader('Retry-After') ?? res.getHeader('retry-after-default'));
      body = {
        ...(obj as object),
        statusCode: status,
        code: typeof obj.code === 'string' ? obj.code : defaultCode(status),
        message: Array.isArray(obj.message)
          ? obj.message.join(', ')
          : typeof obj.message === 'string'
            ? status === 429 && typeof obj.code !== 'string' ? 'Too many attempts. Please wait and try again.' : obj.message
            : 'Request failed',
        ...(status === 429 && Number.isFinite(retryAfter) ? { retryAfterSeconds: retryAfter } : {}),
      };
      delete (body as unknown as Record<string, unknown>).error;
    } else if (exception instanceof SyntaxError && (exception as SyntaxError & { status?: number }).status === 400) {
      body = { statusCode: 400, code: 'BAD_REQUEST', message: 'Invalid JSON request body' };
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError && exception.code === 'P2002') {
      body = { statusCode: 409, code: 'CONFLICT', message: 'A record with these details already exists' };
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError && exception.code === 'P2003') {
      body = { statusCode: 409, code: 'CONFLICT', message: 'This record is in use and cannot be removed or changed' };
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError && exception.code === 'P2025') {
      body = { statusCode: 404, code: 'NOT_FOUND', message: 'Record not found' };
    } else {
      this.log.error(`[${requestId}] ${req.method} ${req.originalUrl}`, exception instanceof Error ? exception.stack : String(exception));
      body = { statusCode: 500, code: 'INTERNAL', message: 'Something went wrong. Please try again.', requestId };
    }
    res.status(body.statusCode).json(body);
  }
}

function defaultCode(status: number): string {
  return (
    { 400: 'BAD_REQUEST', 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 429: 'RATE_LIMITED' } as Record<number, string>
  )[status] ?? 'ERROR';
}
