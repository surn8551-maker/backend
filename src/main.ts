import 'reflect-metadata';
import { config } from './config';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import type { NextFunction, Request, Response } from 'express';
import { AppModule } from './app.module';
import { appLogger } from './common/app-log';
import { AllExceptionsFilter } from './common/http-exception.filter';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: appLogger, bufferLogs: false, rawBody: true });
  app.setGlobalPrefix('api');
  // In production (Render), trust only the single immediate reverse-proxy hop (never `true`).
  // In local dev/test, trust only the loopback Next.js proxy.
  app.set('trust proxy', config.NODE_ENV === 'production' ? 1 : 'loopback');
  app.disable('x-powered-by');
  app.use(cookieParser());

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (!res.getHeader('Cache-Control')) res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // CSRF: cookie-authenticated state changes must carry a custom header, which browsers
  // only allow cross-origin after a CORS preflight that this server does not grant.
  // Server-to-server routes are exempt: payment webhooks (signature-verified) and the
  // Integration API used by the WhatsApp tool (API-key authenticated, no cookies).
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (SAFE_METHODS.has(req.method) || req.path.startsWith('/api/payments/webhook/') || req.path.startsWith('/api/integrations/')) return next();
    if (req.get('x-lfc-csrf') !== '1') {
      res.status(403).json({ statusCode: 403, code: 'CSRF', message: 'Missing request header' });
      return;
    }
    next();
  });

  app.enableCors({ origin: [config.WEB_ORIGIN, config.CUSTOMER_ORIGIN], credentials: true });
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();
  const host = config.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1';
  await app.listen(config.PORT, host);
  new Logger('Bootstrap').log(`API listening on http://${host}:${config.PORT}/api (payment=${config.PAYMENT_PROVIDER}, whatsapp=${config.WHATSAPP_PROVIDER})`);
}

void bootstrap();
