import type { Redis } from 'ioredis';

/**
 * Structured JSON logs. Lines are buffered and written every 50 ms so a spike does not turn into
 * one write syscall per request. Warnings, errors and business events are also shipped to the
 * `ops.logs` stream, where the ops service indexes them for tracing and the copilot.
 */
export type Level = 'debug' | 'info' | 'warn' | 'error';
export type Fields = Record<string, unknown> & { correlation_id?: string | null };

let service = 'unknown';
let shipTo: Redis | null = null;
let out: string[] = [];
let ship: string[] = [];
let dropped = 0;
const SHIP_MAX = 20_000;
export const LOG_STREAM = 'ops.logs';

export function initLog(name: string, redis: Redis | null) {
  service = name;
  shipTo = redis;
  setInterval(flushLogs, 50).unref();
}

function write(level: Level, msg: string, f: Fields, shipIt: boolean) {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, service, msg, ...f });
  out.push(line);
  if (shipIt && shipTo) ship.length < SHIP_MAX ? ship.push(line) : dropped++;
}

export function flushLogs() {
  if (out.length) {
    process.stdout.write(out.join('\n') + '\n');
    out = [];
  }
  if (ship.length && shipTo?.status === 'ready') {
    const batch = ship.splice(0, 1000);
    // Chunk many lines into one stream entry: logging must stay cheap during the spike.
    shipTo.xadd(LOG_STREAM, 'MAXLEN', '~', 20_000, '*', 'lines', `[${batch.join(',')}]`).catch(() => {});
  }
  if (dropped) {
    const n = dropped;
    dropped = 0;
    write('warn', 'log shipping buffer full, lines dropped', { dropped: n }, false);
  }
}

export const log = {
  /** Local only: high volume, low value. */
  debug: (msg: string, f: Fields = {}) => write('info', msg, f, false),
  /** A business event worth tracing across services. */
  info: (msg: string, f: Fields = {}) => write('info', msg, f, true),
  warn: (msg: string, f: Fields = {}) => write('warn', msg, f, true),
  error: (msg: string, f: Fields = {}) => write('error', msg, f, true),
};

export const errInfo = (err: unknown) => {
  const x = err as { message?: string; code?: string; stack?: string };
  return { error: x?.message || x?.code || String(err), code: x?.code };
};
