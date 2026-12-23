import { Pool } from 'undici';
import { config } from './config.ts';
import { HttpError } from './http.ts';
import { errInfo, log } from './log.ts';
import { shed, upstreamErrors } from './metrics.ts';

export interface UpstreamResponse { status: number; headers: Record<string, string | string[] | undefined>; body: Buffer; json: () => any }

/**
 * HTTP client for one downstream service with the three protections that stop one slow service
 * from taking the rest down: a bounded number of in-flight calls (bulkhead), a timeout, and a
 * circuit breaker. A full bulkhead is a 429 (try again), an open breaker or timeout is a 503.
 */
export class Upstream {
  private pool: Pool;
  private inflight = 0;
  private failures = 0;
  private openUntil = 0;
  private name: string;
  private maxInflight: number;

  constructor(name: string, url: string, maxInflight: number, connections: number, timeoutMs = config.upstreamTimeoutMs) {
    this.name = name;
    this.maxInflight = maxInflight;
    this.pool = new Pool(url, { connections, keepAliveTimeout: 30_000, headersTimeout: timeoutMs, bodyTimeout: timeoutMs, connectTimeout: 2000 });
  }

  async call(method: string, path: string, opts: { body?: Buffer | string | object; headers?: Record<string, string>; correlationId: string; priority?: boolean }): Promise<UpstreamResponse> {
    if (!opts.priority && this.inflight >= this.maxInflight) {
      shed.inc({ reason: `${this.name}_bulkhead` });
      throw new HttpError(429, 'overloaded', `Too many requests in progress, retry shortly`, { 'retry-after': '1' });
    }
    if (this.openUntil > Date.now()) {
      upstreamErrors.inc({ upstream: this.name, reason: 'circuit_open' });
      throw new HttpError(503, `${this.name}_unavailable`, `${this.name} is temporarily unavailable`, { 'retry-after': '2' });
    }
    this.inflight++;
    try {
      const { body } = opts;
      const raw = body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
      const res = await this.pool.request({
        method: method as 'GET',
        path,
        headers: { 'x-internal-token': config.internalToken, 'x-correlation-id': opts.correlationId, ...(raw !== undefined && { 'content-type': 'application/json' }), ...opts.headers },
        body: raw,
      });
      const buf = Buffer.from(await res.body.arrayBuffer());
      this.failures = 0;
      return { status: res.statusCode, headers: res.headers, body: buf, json: () => JSON.parse(buf.toString()) };
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'unknown';
      const reason = /TIMEOUT/.test(code) ? 'timeout' : 'connection';
      upstreamErrors.inc({ upstream: this.name, reason });
      if (++this.failures >= 20) {
        this.failures = 0;
        this.openUntil = Date.now() + 2000;
        log.error('circuit breaker opened', { upstream: this.name, reason });
      }
      log.warn('upstream call failed', { correlation_id: opts.correlationId, upstream: this.name, path, reason, ...errInfo(err) });
      throw new HttpError(503, `${this.name}_${reason === 'timeout' ? 'timeout' : 'unavailable'}`, `${this.name} did not respond`, { 'retry-after': '2' });
    } finally {
      this.inflight--;
    }
  }
}
