import type { Redis } from 'ioredis';
import { config } from '../../lib/config.ts';
import type { Db } from '../../lib/db.ts';
import { errInfo, log, LOG_STREAM } from '../../lib/log.ts';
import { sleep } from '../../lib/outbox.ts';
import { createBlockingRedis } from '../../lib/redis.ts';

export const ddl = `
CREATE TABLE IF NOT EXISTS ops.logs (
  id bigserial PRIMARY KEY, ts timestamptz NOT NULL, level text NOT NULL, service text NOT NULL, msg text NOT NULL,
  correlation_id text, order_id text, fields jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS logs_ts ON ops.logs (ts);
CREATE INDEX IF NOT EXISTS logs_corr ON ops.logs (correlation_id) WHERE correlation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS logs_order ON ops.logs (order_id) WHERE order_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS ops.red (
  ts timestamptz NOT NULL, service text NOT NULL, route text NOT NULL,
  requests int NOT NULL, errors int NOT NULL, shed int NOT NULL, conflicts int NOT NULL, p50_ms real, p95_ms real
);
CREATE INDEX IF NOT EXISTS red_ts ON ops.red (ts);
CREATE TABLE IF NOT EXISTS ops.signals (ts timestamptz NOT NULL, service text NOT NULL, name text NOT NULL, value float8 NOT NULL);
CREATE INDEX IF NOT EXISTS signals_ts ON ops.signals (ts, name);`;

export const SCRAPE_S = 5;

/** Moves shipped log lines from the broker into Postgres in bulk. */
export function ingestLogs(db: Db, redis: Redis) {
  const blocking = createBlockingRedis();
  const group = 'ops';
  void (async () => {
    let from = '0'; // first whatever an earlier run left unacknowledged, then new entries
    for (;;) {
      try {
        const r = (await blocking.xreadgroup('GROUP', group, 'c', 'COUNT', 20, 'BLOCK', 2000, 'STREAMS', LOG_STREAM, from)) as [string, [string, string[] | null][]][] | null;
        const entries = r?.[0]?.[1] ?? [];
        if (!entries.length) {
          from = '>';
          continue;
        }
        const lines = entries.flatMap(([, f]) => {
          try {
            return f ? (JSON.parse(f[1]) as Record<string, unknown>[]) : [];
          } catch {
            return [];
          }
        });
        const rows = lines.map(({ ts, level, service, msg, correlation_id, order_id, ...fields }) => ({ ts, level, service, msg, correlation_id, order_id, fields }));
        await db.query(
          `INSERT INTO ops.logs (ts, level, service, msg, correlation_id, order_id, fields)
           SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(ts timestamptz, level text, service text, msg text, correlation_id text, order_id text, fields jsonb)`,
          [JSON.stringify(rows)],
        );
        await redis.xack(LOG_STREAM, group, ...entries.map(([id]) => id));
      } catch (err) {
        if (/NOGROUP/.test(String(err))) await redis.xgroup('CREATE', LOG_STREAM, group, '0', 'MKSTREAM').catch(() => {});
        else {
          console.error(JSON.stringify({ level: 'error', service: 'ops', msg: 'log ingest failed', ...errInfo(err) }));
          from = '0';
          await sleep(1000);
        }
      }
    }
  })();
}

type Sample = { name: string; labels: Record<string, string>; value: number };
export function parseMetrics(text: string): Sample[] {
  const out: Sample[] = [];
  for (const line of text.split('\n')) {
    const m = /^([a-zA-Z_:][\w:]*)(?:\{(.*)\})? (\S+)$/.exec(line);
    if (!m) continue;
    const labels: Record<string, string> = {};
    for (const l of (m[2] ?? '').matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)) labels[l[1]] = l[2];
    out.push({ name: m[1], labels, value: Number(m[3]) });
  }
  return out;
}

/** Quantile from histogram bucket increments, interpolated inside the bucket like Prometheus does. */
export function quantile(q: number, buckets: [le: number, cumulative: number][]): number | null {
  buckets.sort((a, b) => a[0] - b[0]);
  const total = buckets.at(-1)?.[1] ?? 0;
  if (!total) return null;
  let lo = 0, below = 0;
  for (const [le, c] of buckets) {
    if (c >= q * total) return le === Infinity ? lo : lo + (le - lo) * ((q * total - below) / Math.max(1e-9, c - below));
    lo = le === Infinity ? lo : le;
    below = c;
  }
  return lo;
}

const DELTAS: Record<string, (l: Record<string, string>) => string> = {
  upstream_errors_total: (l) => `upstream_error:${l.upstream}:${l.reason}`,
  shed_requests_total: (l) => `shed:${l.reason}`,
  reservations_total: (l) => `reservation:${l.outcome}`,
  orders_total: (l) => `order:${l.status}${l.reason ? `:${l.reason}` : ''}`,
  webhooks_total: (l) => `webhook:${l.result}`,
  cache_requests_total: (l) => `cache:${l.result}`,
  events_consumed_total: (l) => `events:${l.group}:${l.result}`,
};

/** Every 5 s, turns each service's Prometheus counters into per-interval numbers the copilot can query. */
export function scrape(db: Db) {
  const last = new Map<string, Map<string, number>>();
  const once = async () => {
    const ts = new Date();
    const red: object[] = [], signals: { service: string; name: string; value: number }[] = [];
    await Promise.all(
      Object.entries(config.urls).map(async ([service, base]) => {
        let url = base;
        if (service === 'gateway' && config.gatewayWorkers > 1) {
          const u = new URL(base); // a scrape of the public port would reach one random worker
          u.port = String(config.ports.gatewayMetrics);
          url = u.origin;
        }
        let samples: Sample[];
        try {
          const res = await fetch(`${url}/metrics`, { signal: AbortSignal.timeout(3000) });
          samples = parseMetrics(await res.text());
        } catch {
          signals.push({ service, name: 'up', value: 0 });
          return;
        }
        signals.push({ service, name: 'up', value: 1 });
        const now = new Map(samples.map((s) => [`${s.name}|${JSON.stringify(s.labels)}`, s.value]));
        const prev = last.get(service);
        last.set(service, now);
        const started = samples.find((s) => s.name === 'process_start_time_seconds')?.value;
        const loop = samples.find((s) => s.name === 'nodejs_eventloop_lag_p99_seconds')?.value;
        if (loop !== undefined) signals.push({ service, name: 'event_loop_lag_ms', value: loop * 1000 });
        const pending = samples.find((s) => s.name === 'outbox_pending')?.value;
        if (pending !== undefined) signals.push({ service, name: 'outbox_pending', value: pending });
        const lag = samples.filter((s) => s.name === 'consumer_lag_events');
        if (lag.length) signals.push({ service, name: 'consumer_lag', value: lag.reduce((a, s) => a + s.value, 0) });
        if (!prev) return;
        const restarted = prev.get('process_start_time_seconds|{}') !== started;
        if (restarted) signals.push({ service, name: 'restarted', value: 1 });
        const delta = (s: Sample) => {
          const p = restarted ? 0 : (prev.get(`${s.name}|${JSON.stringify(s.labels)}`) ?? 0);
          return Math.max(0, s.value - p);
        };
        const routes = new Map<string, { requests: number; errors: number; shed: number; conflicts: number; b: [number, number][] }>();
        const route = (r: string) => routes.get(r) ?? routes.set(r, { requests: 0, errors: 0, shed: 0, conflicts: 0, b: [] }).get(r)!;
        for (const s of samples) {
          if (s.name === 'http_requests_total') {
            const d = delta(s), r = route(s.labels.route);
            r.requests += d;
            if (s.labels.status >= '500') r.errors += d;
            else if (s.labels.status === '429') r.shed += d;
            else if (s.labels.status === '409') r.conflicts += d;
          } else if (s.name === 'http_request_duration_seconds_bucket') {
            route(s.labels.route).b.push([s.labels.le === '+Inf' ? Infinity : Number(s.labels.le), delta(s)]);
          } else if (DELTAS[s.name]) {
            const d = delta(s);
            if (d) signals.push({ service, name: DELTAS[s.name](s.labels), value: d });
          }
        }
        for (const [name, r] of routes) {
          if (!r.requests || name.startsWith('/ops')) continue;
          const ms = (q: number) => { const v = quantile(q, r.b); return v === null ? null : v * 1000; };
          red.push({ service, route: name, requests: r.requests, errors: r.errors, shed: r.shed, conflicts: r.conflicts, p50_ms: ms(0.5), p95_ms: ms(0.95) });
        }
      }),
    );
    if (red.length)
      await db.query(
        `INSERT INTO ops.red SELECT $2::timestamptz, * FROM jsonb_to_recordset($1::jsonb) AS x(service text, route text, requests int, errors int, shed int, conflicts int, p50_ms real, p95_ms real)`,
        [JSON.stringify(red), ts],
      );
    await db.query(`INSERT INTO ops.signals SELECT $2::timestamptz, * FROM jsonb_to_recordset($1::jsonb) AS x(service text, name text, value float8)`, [JSON.stringify(signals), ts]);
  };
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    await once().catch((e) => log.error('metrics scrape failed', errInfo(e)));
    busy = false;
  }, SCRAPE_S * 1000);
  setInterval(() => {
    for (const t of ['logs', 'red', 'signals']) db.query(`DELETE FROM ops.${t} WHERE ts < now() - $1 * interval '1 hour'`, [config.opsRetentionHours]).catch(() => {});
  }, 10 * 60_000);
}
