import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import pg from 'pg';

/** Boots all services as separate processes on their own ports, database and Redis index. */
export const SERVICES = ['inventory', 'checkout', 'payment', 'catalog', 'notification', 'ops', 'gateway'] as const;
type Name = (typeof SERVICES)[number];
const root = fileURLToPath(new URL('..', import.meta.url));

export async function startStack(opts: { basePort: number; dbName: string; redisDb: number; env?: Record<string, string> }) {
  const adminUrl = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://postgres@127.0.0.1:55432/postgres';
  const redisUrl = `${process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379'}/${opts.redisDb}`;
  if (!process.env.TEST_DATABASE_ADMIN_URL) spawnSync('bash', ['scripts/local-infra.sh', 'start'], { cwd: root, stdio: 'ignore' });
  const admin = new pg.Client(adminUrl);
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${opts.dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${opts.dbName}`);
  await admin.end();
  const redis = new Redis(redisUrl);
  await redis.flushdb();
  const dbUrl = Object.assign(new URL(adminUrl), { pathname: `/${opts.dbName}` }).toString();
  const db = new pg.Pool({ connectionString: dbUrl, max: 4 });
  db.on('error', () => {});

  const p = opts.basePort;
  const env: Record<string, string> = {
    PATH: process.env.PATH!, DATABASE_URL: dbUrl, REDIS_URL: redisUrl, PORT: String(p), CATALOG_PORT: String(p + 1), INVENTORY_PORT: String(p + 2), CHECKOUT_PORT: String(p + 3),
    PAYMENT_PORT: String(p + 4), NOTIFICATION_PORT: String(p + 5), OPS_PORT: String(p + 6), GATEWAY_METRICS_PORT: String(p + 7), GATEWAY_WORKERS: '2', EVAL_MODE: 'true', PAYMENT_DECLINE_RATE: '0', PAYMENT_DELAY_MIN_MS: '50', PAYMENT_DELAY_MAX_MS: '300',
    CONSUMER_LEASE_MS: '2000', ...opts.env,
  };
  mkdirSync(`${root}.data`, { recursive: true });
  const logFile = `${root}.data/${opts.dbName}.log`;
  const out = openSync(logFile, 'w');
  const procs = new Map<Name, ChildProcess>();
  const start = (n: Name) => procs.set(n, spawn(process.execPath, [`${root}src/services/${n}/main.ts`], { env, stdio: ['ignore', out, out] }));
  const base = `http://127.0.0.1:${p}`;
  const portOf = (n: Name) => (n === 'gateway' ? p : p + 1 + ['catalog', 'inventory', 'checkout', 'payment', 'notification', 'ops'].indexOf(n));
  const ready = async (n: Name) => {
    for (let i = 0; i < 200; i++) {
      if (await fetch(`http://127.0.0.1:${portOf(n)}/ready`).then((r) => r.ok, () => false)) return;
      await wait(100);
    }
    throw new Error(`${n} did not start, see ${logFile}`);
  };
  SERVICES.forEach(start);
  await Promise.all(SERVICES.map(ready));

  const call = async (method: string, path: string, o: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(o.body !== undefined || o.raw !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.token && { authorization: `Bearer ${o.token}` }), ...o.headers },
      body: o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body)),
    });
    const text = await res.text();
    let body: any = text;
    try { body = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, body };
  };
  return {
    base, db, redis, call, start, ready, logFile,
    async setup(store: string, product: string, stock: number, users = 1) {
      const r = await call('POST', '/api/eval/setup', { body: { store_id: store, product_id: product, stock, users } });
      if (r.status !== 200) throw new Error(JSON.stringify(r.body));
      return r.body.users as { id: string; token: string }[];
    },
    reserve: (token: string, store: string, product: string, qty = 1, extra: object = {}, headers: Record<string, string> = {}) => call('POST', '/api/cart/reserve', { token, body: { store_id: store, product_id: product, qty, ...extra }, headers }),
    checkout: (token: string, reservation_id: string, key: string, payment_method = 'pm_ok') => call('POST', '/api/checkout', { token, body: { reservation_id, payment_method }, headers: { 'idempotency-key': key } }),
    audit: async (store: string, product: string) => (await call('GET', `/api/eval/audit?store_id=${store}&product_id=${product}`)).body,
    async waitOrder(token: string, id: string, want: string, ms = 15_000) {
      return until(async () => { const r = await call('GET', `/api/orders/${id}`, { token }); return r.body.status === want ? r.body : null; }, ms, `order ${id} to be ${want}`);
    },
    kill: (n: Name) => new Promise<void>((r) => { const c = procs.get(n)!; c.once('exit', () => r()); c.kill('SIGKILL'); }),
    async stop() {
      await Promise.all([...procs.values()].map((c) => new Promise<void>((r) => { if (c.exitCode !== null || c.signalCode !== null) return r(); c.once('exit', () => r()); c.kill('SIGTERM'); })));
      await db.end();
      redis.disconnect();
    },
  };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;

/** Responses per status code, e.g. {201: 100, 409: 1400}. */
export const tally = (rs: { status: number }[]) => rs.reduce<Record<number, number>>((a, r) => ({ ...a, [r.status]: (a[r.status] ?? 0) + 1 }), {});
export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function until<T>(fn: () => Promise<T | null | undefined | false>, ms: number, what: string): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(50);
  }
}
