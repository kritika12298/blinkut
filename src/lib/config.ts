import { availableParallelism } from 'node:os';

/** Every environment variable the system reads, in one place. */
const e = process.env;
const num = (k: string, d: number) => {
  const v = e[k];
  if (v === undefined || v === '') return d;
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`env ${k} must be a number, got "${v}"`);
  return n;
};
const bool = (k: string, d: boolean) => (e[k] ? e[k] === 'true' || e[k] === '1' : d);

const DEV = { jwt: 'dev-jwt-secret-change-me', internal: 'dev-internal-token-change-me', admin: 'dev-admin-token-change-me' };

export const config = {
  databaseUrl: e.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:55432/blinkut',
  redisUrl: e.REDIS_URL ?? 'redis://127.0.0.1:56379',
  publicUrl: e.PUBLIC_URL ?? `http://127.0.0.1:${e.PORT ?? 8080}`,

  jwtSecret: e.JWT_SECRET ?? DEV.jwt,
  internalToken: e.INTERNAL_TOKEN ?? DEV.internal,
  adminToken: e.ADMIN_TOKEN ?? DEV.admin,
  webhookSecret: e.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
  webhookToleranceS: num('WEBHOOK_TOLERANCE_S', 300),
  evalMode: bool('EVAL_MODE', false),
  seed: bool('SEED', true),
  /** Take the client address from X-Forwarded-For, but only when a private address (our own proxy) sent it. */
  trustProxy: bool('TRUST_PROXY', false),

  ports: {
    gateway: num('PORT', 8080),
    catalog: num('CATALOG_PORT', 8101),
    inventory: num('INVENTORY_PORT', 8102),
    checkout: num('CHECKOUT_PORT', 8103),
    payment: num('PAYMENT_PORT', 8104),
    notification: num('NOTIFICATION_PORT', 8105),
    ops: num('OPS_PORT', 8106),
    gatewayMetrics: num('GATEWAY_METRICS_PORT', 8107),
  },
  urls: {
    gateway: e.GATEWAY_URL ?? `http://127.0.0.1:${num('PORT', 8080)}`,
    catalog: e.CATALOG_URL ?? `http://127.0.0.1:${num('CATALOG_PORT', 8101)}`,
    inventory: e.INVENTORY_URL ?? `http://127.0.0.1:${num('INVENTORY_PORT', 8102)}`,
    checkout: e.CHECKOUT_URL ?? `http://127.0.0.1:${num('CHECKOUT_PORT', 8103)}`,
    payment: e.PAYMENT_URL ?? `http://127.0.0.1:${num('PAYMENT_PORT', 8104)}`,
    notification: e.NOTIFICATION_URL ?? `http://127.0.0.1:${num('NOTIFICATION_PORT', 8105)}`,
    ops: e.OPS_URL ?? `http://127.0.0.1:${num('OPS_PORT', 8106)}`,
  },
  /** The payment provider calls this. Loopback by default so it never depends on public DNS. */
  webhookUrl: e.WEBHOOK_URL ?? `${e.GATEWAY_URL ?? `http://127.0.0.1:${num('PORT', 8080)}`}/api/payments/webhook`,

  // Inventory
  reservationTtlMs: num('RESERVATION_TTL_MS', 120_000),
  maxQty: num('MAX_QTY', 100),
  reserveBatchMax: num('RESERVE_BATCH_MAX', 400),

  // Checkout saga
  paymentTimeoutMs: num('PAYMENT_TIMEOUT_MS', 45_000),
  sagaResendMs: num('SAGA_RESEND_MS', 10_000),

  // Mock payment provider
  declineRate: num('PAYMENT_DECLINE_RATE', 0.05),
  payDelayMin: num('PAYMENT_DELAY_MIN_MS', 200),
  payDelayMax: num('PAYMENT_DELAY_MAX_MS', 1500),
  webhookFailRate: num('WEBHOOK_FAIL_RATE', 0.1),
  webhookDupRate: num('WEBHOOK_DUPLICATE_RATE', 0.1),

  // Spike protection
  gatewayWorkers: num('GATEWAY_WORKERS', Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)))),
  userRate: num('USER_RATE_PER_S', 20),
  userBurst: num('USER_BURST', 100),
  ipAuthRate: num('IP_AUTH_RATE_PER_S', 50),
  admitRate: num('ADMIT_RATE_PER_S', 2000),
  admitBurst: num('ADMIT_BURST', 3000),
  /** Reservations one gateway worker handles at once. Past this it refuses before doing any work. */
  reserveInflight: num('RESERVE_MAX_INFLIGHT', 1000),
  inventoryInflight: num('INVENTORY_MAX_INFLIGHT', 2000),
  checkoutInflight: num('CHECKOUT_MAX_INFLIGHT', 1000),
  catalogInflight: num('CATALOG_MAX_INFLIGHT', 2000),
  upstreamTimeoutMs: num('UPSTREAM_TIMEOUT_MS', 5000),

  // Broker
  partitions: num('PARTITIONS', 4),
  streamMaxLen: num('STREAM_MAXLEN', 200_000),
  consumerLeaseMs: num('CONSUMER_LEASE_MS', 5000),
  consumerMaxAttempts: num('CONSUMER_MAX_ATTEMPTS', 5),

  opsTz: e.OPS_TZ ?? 'Asia/Kolkata',
  opsRetentionHours: num('OPS_RETENTION_HOURS', 48),
  logSample: num('LOG_SAMPLE', 0.05),
  pgPoolMax: num('PG_POOL_MAX', 10),
};

/** Refuse to run a production deployment on the published development secrets. */
export function assertSafeSecrets() {
  if (e.NODE_ENV !== 'production') return;
  const bad = [
    config.jwtSecret === DEV.jwt && 'JWT_SECRET',
    config.internalToken === DEV.internal && 'INTERNAL_TOKEN',
    config.adminToken === DEV.admin && 'ADMIN_TOKEN',
  ].filter(Boolean);
  if (bad.length) throw new Error(`NODE_ENV=production but ${bad.join(', ')} still use development defaults`);
}
