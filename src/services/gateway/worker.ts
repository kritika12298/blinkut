import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AggregatorRegistry } from 'prom-client';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { safeEqual, signToken, verifyToken } from '../../lib/auth.ts';
import { Upstream, type UpstreamResponse } from '../../lib/client.ts';
import { assertSafeSecrets, config } from '../../lib/config.ts';
import { createServer, HttpError, run } from '../../lib/http.ts';
import { initLog, log } from '../../lib/log.ts';
import { shed } from '../../lib/metrics.ts';
import { sleep } from '../../lib/outbox.ts';
import { createRedis } from '../../lib/redis.ts';
import { Admission } from './admission.ts';

/** Public edge: authentication, rate limits, waiting room, load shedding. Holds no business state. */
assertSafeSecrets();
if (config.gatewayWorkers > 1) new AggregatorRegistry(); // lets the primary collect this worker's metrics
const redis = createRedis();
initLog('gateway', redis);
const app = createServer('gateway', () => redis.ping());
const admission = new Admission(redis);

// Pools are small on purpose. A burst should queue here for a moment, not open thousands of sockets to the next service.
const catalog = new Upstream('catalog', config.urls.catalog, config.catalogInflight, 32);
const inventory = new Upstream('inventory', config.urls.inventory, config.inventoryInflight, 96);
const checkout = new Upstream('checkout', config.urls.checkout, config.checkoutInflight, 128);
// Webhooks and status reads have their own pool, so a rush of checkouts cannot starve the payments that finish them.
const checkoutPriority = new Upstream('checkout', config.urls.checkout, 1000, 32);
const notification = new Upstream('notification', config.urls.notification, 100, 16);
const ops = new Upstream('ops', config.urls.ops, 50, 16, 120_000) /* the copilot may take a while */;

function userOf(req: FastifyRequest): string {
  const m = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '');
  const user = m && verifyToken(m[1]);
  if (!user) throw new HttpError(401, 'unauthorized', 'Send a valid token as "Authorization: Bearer <token>"', { 'www-authenticate': 'Bearer' });
  return user;
}

async function limit(user: string) {
  const wait = await admission.rateLimit(`u:${user}`, config.userRate, config.userBurst);
  if (!wait) return;
  shed.inc({ reason: 'user_rate_limit' });
  throw new HttpError(429, 'rate_limited', 'Too many requests from this account', { 'retry-after': String(Math.ceil(wait / 1000)) });
}

function relay(reply: FastifyReply, res: UpstreamResponse) {
  for (const h of ['retry-after', 'idempotent-replayed', 'x-cache', 'x-error-code']) if (res.headers[h]) reply.header(h, res.headers[h]);
  if (res.headers['content-type']) reply.type(String(res.headers['content-type']));
  return reply.code(res.status).send(res.body);
}
const enc = encodeURIComponent;
const id = { type: 'string', minLength: 1, maxLength: 100 };
const uuid = { type: 'string', format: 'uuid' };

// --- Catalogue

app.get<{ Params: { storeId: string } }>('/api/stores/:storeId/products', async (req, reply) =>
  relay(reply, await catalog.call('GET', `/internal/stores/${enc(req.params.storeId)}/products`, { correlationId: req.id })),
);

// --- Cart

// The cheapest refusal there is: before the body is parsed, the token checked or Redis asked. When the CPU is the
// limit, work spent on requests that will not be served in time slows down the ones that could be.
let reserving = 0;
const reserveSlot = {
  onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
    if (reserving >= config.reserveInflight) {
      shed.inc({ reason: 'gateway_busy' });
      throw new HttpError(429, 'overloaded', 'High demand, retry shortly', { 'retry-after': '1' });
    }
    reserving++;
    // 'close' fires exactly once, whether the response was sent or the customer hung up.
    reply.raw.once('close', () => reserving--);
  },
};

app.post<{ Body: { store_id: string; product_id: string; qty: number; allow_nearby?: boolean } }>(
  '/api/cart/reserve',
  { ...reserveSlot, schema: { body: { type: 'object', required: ['store_id', 'product_id'], properties: { store_id: id, product_id: id, qty: { type: 'integer', minimum: 1, maximum: config.maxQty, default: 1 }, allow_nearby: { type: 'boolean' } } } } },
  async (req, reply) => {
    const user = userOf(req);
    const b = req.body;
    await limit(user);
    const place = await admission.enter(b.store_id, b.product_id, user);
    if (!place.admitted) {
      shed.inc({ reason: 'waiting_room' });
      return reply.code(429).header('retry-after', String(Math.max(1, Math.ceil(place.waitMs / 1000)))).send({
        error: 'waiting_room', message: 'High demand. You are in the queue; retry and your place is kept.',
        position: place.position, queue_length: place.queueLength, estimated_wait_ms: place.waitMs, correlation_id: req.id,
      });
    }
    const key = req.headers['idempotency-key'];
    return relay(reply, await inventory.call('POST', '/internal/reservations', { correlationId: req.id, body: { store_id: b.store_id, product_id: b.product_id, qty: b.qty, allow_nearby: b.allow_nearby, user_id: user, ...(typeof key === 'string' && key && { idem_key: key }) } }));
  },
);

app.delete<{ Params: { id: string } }>('/api/cart/reservations/:id', { schema: { params: { type: 'object', properties: { id: uuid } } } }, async (req, reply) => {
  const user = userOf(req);
  await limit(user);
  return relay(reply, await inventory.call('DELETE', `/internal/reservations/${req.params.id}?user_id=${enc(user)}`, { correlationId: req.id }));
});

app.get<{ Params: { storeId: string; productId: string } }>('/api/waiting-room/:storeId/:productId', async (req) => {
  const p = await admission.enter(req.params.storeId, req.params.productId, userOf(req), true);
  return { queue_length: p.queueLength, position: p.position, estimated_wait_ms: p.waitMs, open: p.waitMs === 0 };
});

// --- Checkout and orders

app.post<{ Body: { reservation_id: string; payment_method?: string } }>(
  '/api/checkout',
  { schema: { body: { type: 'object', required: ['reservation_id'], properties: { reservation_id: uuid, payment_method: { type: 'string', maxLength: 50 } } } } },
  async (req, reply) => {
    const user = userOf(req);
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !key || key.length > 200) throw new HttpError(400, 'idempotency_key_required', 'Send an Idempotency-Key header of 1 to 200 characters');
    await limit(user);
    return relay(reply, await checkout.call('POST', '/internal/orders', { correlationId: req.id, body: { ...req.body, user_id: user, idem_key: key } }));
  },
);

app.get<{ Params: { id: string } }>('/api/orders/:id', { schema: { params: { type: 'object', properties: { id: uuid } } } }, async (req, reply) => {
  const user = userOf(req);
  return relay(reply, await checkoutPriority.call('GET', `/internal/orders/${req.params.id}?user_id=${enc(user)}`, { correlationId: req.id }));
});

app.get('/api/notifications', async (req, reply) => relay(reply, await notification.call('GET', `/internal/notifications?user_id=${enc(userOf(req))}`, { correlationId: req.id })));

// The raw bytes go through untouched because checkout verifies the signature over them.
await app.register(async (s) => {
  s.removeAllContentTypeParsers();
  s.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  s.post('/api/payments/webhook', async (req, reply) => {
    const sig = req.headers['x-signature'];
    return relay(reply, await checkoutPriority.call('POST', '/internal/webhooks/payment', { correlationId: req.id, body: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), headers: typeof sig === 'string' ? { 'x-signature': sig } : {}, priority: true }));
  });
});

/** Demo sign-in. A real deployment would exchange an OTP or OAuth login for the same token. */
app.post('/api/auth/guest', async (req, reply) => {
  const wait = await admission.rateLimit(`ip:${req.ip}`, config.ipAuthRate, config.ipAuthRate * 2);
  if (wait) throw new HttpError(429, 'rate_limited', 'Too many sign-ins', { 'retry-after': String(Math.ceil(wait / 1000)) });
  const user = `guest-${randomUUID()}`;
  return reply.code(201).send({ id: user, token: signToken(user) });
});

app.get<{ Querystring: Record<string, string> }>('/api/restock-suggestions', async (req, reply) => relay(reply, await inventory.call('GET', `/internal/restock?${new URLSearchParams(req.query)}`, { correlationId: req.id })));

// --- Evaluation hooks

if (config.evalMode) {
  app.post<{ Body: { store_id: string; product_id: string; stock: number; users: number; price_paise?: number; name?: string } }>(
    '/api/eval/setup',
    { schema: { body: { type: 'object', required: ['store_id', 'product_id', 'stock'], properties: { store_id: id, product_id: id, stock: { type: 'integer', minimum: 0, maximum: 10_000_000 }, users: { type: 'integer', minimum: 0, maximum: 50_000, default: 1 }, price_paise: { type: 'integer', minimum: 0, maximum: 10_000_000 }, name: { type: 'string', maxLength: 200 } } } } },
    async (req, reply) => {
      const b = req.body;
      const res = await inventory.call('PUT', '/internal/admin/stock', { correlationId: req.id, body: { store_id: b.store_id, product_id: b.product_id, stock: b.stock, price_paise: b.price_paise, name: b.name } });
      if (res.status >= 300) return relay(reply, res);
      await admission.reset(b.store_id, b.product_id);
      // Wait briefly until the read model has it, so the caller can browse what it just seeded.
      const { version } = res.json();
      const q = `/internal/version?store_id=${enc(b.store_id)}&product_id=${enc(b.product_id)}`;
      let visible = false;
      for (let i = 0; i < 40 && !visible; i++) {
        visible = (await catalog.call('GET', q, { correlationId: req.id }).then((r) => r.json().version, () => 0)) >= version;
        if (!visible) await sleep(50);
      }
      const run = randomUUID().slice(0, 8);
      const users = Array.from({ length: b.users }, (_, i) => ({ id: `eval-${run}-${i + 1}`, token: '' }));
      for (const u of users) u.token = signToken(u.id);
      return { users, store_id: b.store_id, product_id: b.product_id, stock: b.stock, visible_in_catalog: visible };
    },
  );

  app.get<{ Querystring: { store_id: string; product_id: string } }>('/api/eval/audit', async (req, reply) => {
    const q = `/internal/admin/audit?store_id=${enc(req.query.store_id)}&product_id=${enc(req.query.product_id)}`;
    const [i, c] = await Promise.all([inventory.call('GET', q, { correlationId: req.id }), checkout.call('GET', q, { correlationId: req.id })]);
    if (i.status !== 200) return relay(reply, i);
    return { store_id: req.query.store_id, product_id: req.query.product_id, inventory: i.json(), orders: c.json().by_status, oversold_units: i.json().oversold_units };
  });

  // Fault injection and rebuilds can hurt a live system, so they also need the admin token.
  const admin = (req: FastifyRequest) => {
    if (!safeEqual(String(req.headers['x-admin-token'] ?? ''), config.adminToken)) throw new HttpError(403, 'forbidden', 'Send X-Admin-Token');
  };
  app.post<{ Body: { service: string; latency_ms?: number; error_rate?: number } }>(
    '/api/eval/chaos',
    { schema: { body: { type: 'object', required: ['service'], properties: { service: { enum: ['catalog', 'inventory', 'checkout', 'payment'] }, latency_ms: { type: 'integer', minimum: 0, maximum: 30_000 }, error_rate: { type: 'number', minimum: 0, maximum: 1 } } } } },
    async (req) => {
      admin(req);
      const { service, latency_ms, error_rate } = req.body;
      if (latency_ms || error_rate) await redis.hset('chaos', service, JSON.stringify({ latency_ms, error_rate }));
      else await redis.hdel('chaos', service);
      return { service, latency_ms: latency_ms ?? 0, error_rate: error_rate ?? 0 };
    },
  );
  app.post('/api/eval/rebuild-read-model', async (req, reply) => {
    admin(req);
    return relay(reply, await catalog.call('POST', '/internal/admin/rebuild', { correlationId: req.id }));
  });
  app.post('/api/eval/republish', async (req, reply) => {
    admin(req);
    return relay(reply, await inventory.call('POST', '/internal/admin/republish', { correlationId: req.id, body: {} }));
  });
}

// --- Ops console and docs

app.route<{ Body: unknown }>({
  method: ['GET', 'POST'],
  url: '/ops*',
  handler: async (req, reply) => {
    const path = req.url === '/ops' ? '/ops/' : req.url;
    return relay(reply, await ops.call(req.method, path, { correlationId: req.id, ...(req.method === 'POST' && { body: (req.body ?? {}) as object }) }));
  },
});
const openapi = readFileSync(new URL('../../../contracts/openapi.yaml', import.meta.url));
app.get('/openapi.yaml', async (_req, reply) => reply.type('application/yaml').send(openapi));
app.get('/', async () => ({ service: 'Blinkut flash sale', docs: '/openapi.yaml', dashboard: '/ops', health: '/health', eval_mode: config.evalMode }));

log.info('gateway configured', { eval_mode: config.evalMode, admit_rate: config.admitRate, user_rate: config.userRate });
await run('gateway', app, config.ports.gateway, [async () => redis.disconnect()]);
