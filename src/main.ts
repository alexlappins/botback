import { mkdirSync } from 'fs';
import { join } from 'path';
import express from 'express';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import session from 'express-session';
import { DataSource } from 'typeorm';
import { PgSessionStore } from './auth/pg-session.store';
import { DbLoggerService } from './dev-panel/logs/db-logger.service';

async function bootstrap() {
  const uploadsPath = join(process.cwd(), 'uploads');
  mkdirSync(uploadsPath, { recursive: true });

  // Capture the raw bytes for the Twitch webhook BEFORE Nest's default JSON
  // body parsing eats them — HMAC verification requires the original buffer,
  // not a re-stringified JSON. Everything else keeps the normal JSON parser.
  // bodyParser is also disabled below so we don't double-parse on other routes.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    // Buffer startup logs so nothing is lost before the DB logger is attached.
    bufferLogs: true,
  });
  // Every Logger call now also lands in system_logs (dev panel stage 6).
  app.useLogger(app.get(DbLoggerService));
  // Behind nginx/caddy: trust X-Forwarded-* so req.protocol/host reflect the
  // real public https origin (upload URLs, secure cookies).
  app.set('trust proxy', 1);
  // Serve uploaded files under /api/ so they ride the same reverse-proxy
  // route as the REST API — a bare /uploads/ path would need its own nginx
  // location and otherwise falls through to the SPA (broken previews/embeds).
  // The legacy /uploads/ prefix stays for URLs already saved in messages.
  app.useStaticAssets(uploadsPath, { prefix: '/api/uploads/' });
  app.useStaticAssets(uploadsPath, { prefix: '/uploads/' });

  // Twitch webhook: raw bytes go through, parsed JSON attached as req.body.
  app.use(
    '/api/twitch/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
  );
  // YouTube push hub: signed Atom XML.
  app.use(
    '/api/youtube/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
  );
  // Kick webhook: the signature covers the raw body.
  app.use(
    '/api/kick/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
  );
  // Stripe webhook: same story — signature verification needs the raw buffer.
  app.use(
    '/api/stripe/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
  );
  // Everything else: standard JSON + urlencoded.
  app.use(express.json({ limit: '5mb' }));
  app.use(express.urlencoded({ extended: true, limit: '5mb' }));

  const secret = process.env.SESSION_SECRET || 'change-me-in-production';
  const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  // Sessions live in Postgres so restarts don't sign everyone out. If the store
  // can't be built for any reason, fall back to the old in-memory behaviour.
  let sessionStore: session.Store | undefined;
  try {
    sessionStore = new PgSessionStore(app.get(DataSource), SESSION_TTL_MS);
  } catch (e) {
    console.error('[sessions] falling back to in-memory store:', (e as Error).message);
  }
  app.use(
    session({
      name: 'bot.sid',
      secret,
      ...(sessionStore ? { store: sessionStore } : {}),
      resave: false,
      saveUninitialized: false,
      cookie: {
        maxAge: SESSION_TTL_MS,
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
      },
    }),
  );

  const passport = (await import('passport')).default;
  app.use(passport.initialize());
  app.use(passport.session());

  const corsOrigin = process.env.FRONTEND_URL || 'http://localhost:5173';
  app.enableCors({ origin: corsOrigin, credentials: true });

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  console.log(`HTTP server: http://localhost:${port}`);
}

bootstrap();
