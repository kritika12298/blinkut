import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { safeEqual } from './auth.ts';
import { config } from './config.ts';
import { errInfo, flushLogs, log } from './log.ts';
import { httpDuration, httpRequests, register } from './metrics.ts';
import { sleep } from './outbox.ts';

export class HttpError extends Error {
  status: number;
  code: string;
  headers?: Record<string, string>;
  constructor(status: number, code: string, message: string, headers?: Record<string, string>) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export interface Fault { latency_ms?: number; error_rate?: number }
let fault: Fault | null = null;

/** Fault injection for incident drills. Only wired up when EVAL_MODE is on. */
export function watchFaults(service: string, redis: Redis) {
  if (!config.evalMode) return;
  setInterval(async () => {
    const raw = await redis.hget('chaos', service).catch(() => null);
    const next = raw ? (JSON.parse(raw) as Fault) : null;
    if (JSON.stringify(next) !== JSON.stringify(fault)) log.warn(next ? 'fault injected' : 'fault cleared', { fault: next });
    fault = next;
  }, 1000).unref();
}

export const correlationId = (req: FastifyRequest) => req.id;

export function createServer(service: string, ready: () => Promise<unknown>): FastifyInstance {
  const app = Fastify({
    logger: false,
    bodyLimit: 64 * 1024,
    keepAliveTimeout: 75_000,
    requestIdHeader: false,
    trustProxy: config.trustProxy ? ['loopback', 'uniquelocal'] : false,
    genReqId: (req) => {
      const h = req.headers['x-correlation-id'];
      return typeof h === 'string' && /^[\w.:-]{1,100}$/.test(h) ? h : randomUUID();
    },
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-correlation-id', req.id);
    const path = req.routeOptions.url ?? '';
    if (path.startsWith('/internal/')) {
      if (!safeEqual(String(req.headers['x-internal-token'] ?? ''), config.internalToken)) throw new HttpError(401, 'unauthorized', 'Internal endpoint');
      const f = fault; // it may be cleared while this request sleeps
      if (f && !path.startsWith('/internal/admin')) {
        if (f.latency_ms) await sleep(f.latency_ms);
        if (f.error_rate && Math.random() < f.error_rate) throw new HttpError(500, 'injected_fault', 'Fault injection is active');
      }
    }
  });

  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    if (route === '/health' || route === '/metrics' || route === '/ready') return;
    const status = reply.statusCode;
    httpRequests.inc({ route, method: req.method, status });
    httpDuration.observe({ route }, reply.elapsedTime / 1000);
    const f = { correlation_id: req.id, route, method: req.method, status, ms: Math.round(reply.elapsedTime * 10) / 10 };
    if (status >= 500) log.error('request failed', { ...f, error_code: reply.getHeader('x-error-code') });
    else if (reply.elapsedTime > 2000) log.warn('slow request', f);
    else if (Math.random() < config.logSample) log.debug('request', f);
  });

  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof HttpError) {
      if (err.headers) reply.headers(err.headers);
      if (err.status >= 500) reply.header('x-error-code', err.code);
      return reply.code(err.status).send({ error: err.code, message: err.message, correlation_id: req.id });
    }
    if (err.validation || (err.statusCode >= 400 && err.statusCode < 500)) {
      return reply.code(err.statusCode ?? 400).send({ error: 'invalid_request', message: err.message, correlation_id: req.id });
    }
    log.error('unhandled error', { correlation_id: req.id, route: req.routeOptions.url, stack: err.stack, ...errInfo(err) });
    reply.header('x-error-code', 'internal');
    return reply.code(500).send({ error: 'internal', message: 'Unexpected error', correlation_id: req.id });
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'not_found', message: `No route ${req.method} ${req.url.split('?')[0]}`, correlation_id: req.id }));

  app.get('/health', async () => ({ status: 'ok', service }));
  app.get('/ready', async (_req, reply) => {
    try {
      await ready();
      return { status: 'ready', service };
    } catch (err) {
      return reply.code(503).send({ status: 'not_ready', service, ...errInfo(err) });
    }
  });
  app.get('/metrics', async (_req, reply) => reply.type(register.contentType).send(await register.metrics()));
  return app;
}

/** Start listening and shut down cleanly: stop accepting, finish work, release leases. */
export async function run(service: string, app: FastifyInstance, port: number, stop: (() => Promise<unknown>)[] = []) {
  await app.listen({ port, host: '0.0.0.0' });
  log.info('service started', { port, pid: process.pid });
  let closing = false;
  const close = async (sig: string) => {
    if (closing) return;
    closing = true;
    log.info('shutting down', { signal: sig });
    setTimeout(() => process.exit(1), 10_000).unref();
    await app.close().catch(() => {});
    for (const s of stop) await s().catch(() => {});
    flushLogs();
    process.exit(0);
  };
  process.on('SIGTERM', () => close('SIGTERM'));
  process.on('SIGINT', () => close('SIGINT'));
  process.on('unhandledRejection', (err) => log.error('unhandled rejection', errInfo(err)));
}

export const send = (reply: FastifyReply, status: number, error: string, message: string) => reply.code(status).send({ error, message, correlation_id: reply.request.id });
