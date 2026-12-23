import { randomUUID } from 'node:crypto';
import { verifyWebhook } from '../../lib/auth.ts';
import { Upstream } from '../../lib/client.ts';
import { config } from '../../lib/config.ts';
import { startConsumer } from '../../lib/consumer.ts';
import { type Tx, tx } from '../../lib/db.ts';
import type { Event } from '../../lib/events.ts';
import { HttpError, run } from '../../lib/http.ts';
import { errInfo, log } from '../../lib/log.ts';
import { orders, webhooks } from '../../lib/metrics.ts';
import { startRelay } from '../../lib/outbox.ts';
import { boot } from '../../lib/service.ts';
import { ddl } from './schema.ts';
import { parsePayment } from './webhook.ts';

/**
 * Checkout orchestrates the saga:
 *   claim the reservation (HTTP) -> request payment (event) -> webhook -> confirm stock (event) -> CONFIRMED
 * Compensation: declined or timed-out payment releases the stock; money captured for an order that
 * can no longer be fulfilled is refunded. Each step commits the new state and its outgoing event
 * together, so after a crash the saga resumes from Postgres.
 */
const { db, redis, app } = await boot('checkout', ddl);
// Must give up well before the gateway does, so a slow inventory yields a PENDING order and not a gateway timeout.
const inventory = new Upstream('inventory', config.urls.inventory, config.checkoutInflight, 128, config.upstreamTimeoutMs * 0.4);

interface Order {
  id: string; user_id: string; reservation_id: string; payment_method: string | null; status: string; stage: string; failure_reason: string | null;
  reject: { status: number; code: string; message: string } | null; refund_status: string | null;
  store_id: string; product_id: string; qty: number; amount_paise: number; correlation_id: string; created_at: Date; updated_at: Date; confirmed_at: Date | null;
}

const view = (o: Order) => ({
  id: o.id, order_id: o.id, status: o.status, reservation_id: o.reservation_id, store_id: o.store_id, product_id: o.product_id, qty: o.qty, amount_paise: o.amount_paise,
  currency: 'INR', failure_reason: o.failure_reason, refund_status: o.refund_status, created_at: o.created_at, updated_at: o.updated_at, confirmed_at: o.confirmed_at,
});

app.post<{ Body: { reservation_id: string; user_id: string; idem_key: string; payment_method?: string } }>(
  '/internal/orders',
  { schema: { body: { type: 'object', required: ['reservation_id', 'user_id', 'idem_key'], properties: { reservation_id: { type: 'string', format: 'uuid' }, user_id: { type: 'string' }, idem_key: { type: 'string', minLength: 1, maxLength: 200 }, payment_method: { type: 'string', maxLength: 50 } } } } },
  async (req, reply) => {
    const b = req.body;
    const ins = await db.query<Order>(
      `INSERT INTO checkout.orders (id, user_id, idem_key, reservation_id, payment_method, correlation_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id, idem_key) DO NOTHING RETURNING *`,
      [randomUUID(), b.user_id, b.idem_key, b.reservation_id, b.payment_method ?? null, req.id],
    );
    if (!ins.rows[0]) {
      const o = (await db.query<Order>('SELECT * FROM checkout.orders WHERE user_id = $1 AND idem_key = $2', [b.user_id, b.idem_key])).rows[0];
      if (o.reservation_id !== b.reservation_id.toLowerCase()) throw new HttpError(422, 'idempotency_key_reused', 'This Idempotency-Key was used with a different reservation');
      reply.header('idempotent-replayed', 'true');
      if (o.reject) throw new HttpError(o.reject.status, o.reject.code, o.reject.message);
      return reply.code(200).send(view(o));
    }
    const o = await claim(ins.rows[0]);
    if (o.reject) throw new HttpError(o.reject.status, o.reject.code, o.reject.message);
    return reply.code(201).send(view(o));
  },
);

/** Saga step 1 and 2. Idempotent, so the recovery loop can call it for an order whose first attempt died. */
async function claim(o: Order): Promise<Order> {
  let res;
  try {
    res = await inventory.call('POST', `/internal/reservations/${o.reservation_id}/claim`, { body: { order_id: o.id, user_id: o.user_id }, correlationId: o.correlation_id });
  } catch {
    return o; // inventory is slow or down: the order stays PENDING and the recovery loop finishes the claim
  }
  if (res.status >= 500 || res.status === 429) return o;
  if (res.status >= 400) {
    const e = res.json();
    const reject = { status: res.status, code: e.error, message: e.message };
    const u = await db.query<Order>(
      `UPDATE checkout.orders SET status = 'FAILED', stage = 'DONE', failure_reason = 'reservation_invalid', reject = $2, updated_at = now() WHERE id = $1 AND stage = 'CLAIMING' RETURNING *`,
      [o.id, reject],
    );
    orders.inc({ status: 'FAILED', reason: 'reservation_invalid' });
    return u.rows[0] ?? { ...o, reject };
  }
  const r = res.json();
  const u = await db.query<Order>({ name: 'begin-payment', text: 'SELECT * FROM checkout.begin_payment($1,$2,$3,$4,$5)', values: [o.id, r.store_id, r.product_id, r.qty, r.qty * r.price_paise] });
  if (!u.rows[0]) return (await db.query<Order>('SELECT * FROM checkout.orders WHERE id = $1', [o.id])).rows[0];
  orders.inc({ status: 'PENDING', reason: '' });
  log.info('order created, payment requested', { correlation_id: o.correlation_id, order_id: o.id, reservation_id: o.reservation_id });
  return u.rows[0];
}

app.get<{ Params: { id: string }; Querystring: { user_id: string } }>('/internal/orders/:id', { schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } } }, async (req) => {
  const o = (await db.query<Order>({ name: 'get-order', text: 'SELECT * FROM checkout.orders WHERE id = $1 AND user_id = $2', values: [req.params.id, req.query.user_id] })).rows[0];
  if (!o) throw new HttpError(404, 'order_not_found', 'No such order');
  return view(o);
});

app.get<{ Querystring: { store_id: string; product_id: string } }>('/internal/admin/audit', async (req) => {
  const { rows } = await db.query(
    `SELECT status, count(*)::int AS orders, coalesce(sum(qty), 0)::int AS units, count(refund_status)::int AS refunds FROM checkout.orders WHERE store_id = $1 AND product_id = $2 GROUP BY status`,
    [req.query.store_id, req.query.product_id],
  );
  return { by_status: rows };
});

/** Fails an order that is still at stage `from`, and lets the FAILED event release its stock. */
async function fail(c: Tx, o: Order, from: string, reason: string, refund = false) {
  const { rows } = await c.query('SELECT checkout.fail_order($1,$2,$3,$4) AS ok', [o.id, from, reason, refund]);
  if (rows[0].ok) reportFailure(o.id, o.correlation_id, reason, refund);
}
function reportFailure(order_id: string, correlation_id: string, reason: string, refund = false) {
  orders.inc({ status: 'FAILED', reason });
  log.warn('order failed', { correlation_id, order_id, reason, refund });
}

// --- Webhook. Its own scope, because the signature covers the raw bytes and not the parsed JSON.
await app.register(async (s) => {
  s.removeAllContentTypeParsers();
  s.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  s.post('/internal/webhooks/payment', async (req, reply) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const sig = verifyWebhook(raw, req.headers['x-signature'] as string | undefined);
    if (sig !== 'ok') {
      webhooks.inc({ result: `signature_${sig}` });
      log.warn('webhook rejected', { correlation_id: req.id, reason: sig });
      throw new HttpError(401, 'invalid_signature', `Webhook signature ${sig}`);
    }
    const p = parsePayment(raw);
    if (!p) {
      webhooks.inc({ result: 'unrecognised' });
      throw new HttpError(422, 'unrecognised_event', 'Expected {id, type: "payment.succeeded" | "payment.failed", data: {order_id}}');
    }
    const { rows } = await db.query({ name: 'apply-payment', text: 'SELECT checkout.apply_payment($1,$2,$3) AS result', values: [p.eventId, p.orderId, p.outcome] });
    const result: string = rows[0].result;
    if (result === 'not_found') throw new HttpError(404, 'order_not_found', 'No such order');
    if (result === 'not_ready') throw new HttpError(409, 'order_not_ready', 'The order is not awaiting payment yet, retry later');
    if (result === 'paid') orders.inc({ status: 'PAID', reason: '' });
    if (result === 'declined') reportFailure(p.orderId, req.id, 'payment_declined');
    webhooks.inc({ result });
    log.info('payment webhook processed', { correlation_id: req.id, order_id: p.orderId, outcome: p.outcome, result });
    return reply.code(200).send({ received: true, result });
  });
});

// --- Replies from inventory and payment
async function onEvents(events: Event[]) {
  const of = (t: string) => events.filter((e) => e.type === t);
  const confirmed = of('inventory.reservation.confirmed'), rejected = of('inventory.reservation.rejected'), refunded = of('payment.refund.completed');
  if (!confirmed.length && !rejected.length && !refunded.length) return;
  await tx(db, async (c) => {
    if (confirmed.length) {
      const { rows } = await c.query<Order>(
        `WITH u AS (UPDATE checkout.orders SET status = 'CONFIRMED', stage = 'DONE', confirmed_at = now(), updated_at = now() WHERE id = ANY($1::uuid[]) AND status = 'PAID' RETURNING *)
         SELECT u.id, u.correlation_id, checkout.emit_order(u::checkout.orders, 'checkout.order.confirmed') FROM u`,
        [confirmed.map((e) => e.data.order_id)],
      );
      if (rows.length) orders.inc({ status: 'CONFIRMED', reason: '' }, rows.length);
      for (const o of rows) log.info('order confirmed', { correlation_id: o.correlation_id, order_id: o.id });
    }
    for (const e of rejected) {
      const o = (await c.query<Order>('SELECT * FROM checkout.orders WHERE id = $1 FOR UPDATE', [e.data.order_id])).rows[0];
      if (o) await fail(c, o, 'CONFIRMING', 'stock_lost', true);
    }
    if (refunded.length) await c.query(`UPDATE checkout.orders SET refund_status = 'COMPLETED', updated_at = now() WHERE id = ANY($1::uuid[]) AND refund_status = 'REQUESTED'`, [refunded.map((e) => e.data.order_id)]);
  });
}

/** Moves orders that stopped making progress: unfinished claims, silent payments, lost confirmations. */
async function recover() {
  const stuck = await db.query<Order>(`SELECT * FROM checkout.orders WHERE stage = 'CLAIMING' AND updated_at < now() - interval '5 seconds' ORDER BY updated_at LIMIT 50`);
  for (const o of stuck.rows) {
    if (Date.now() - o.created_at.getTime() < 60_000) await claim(o);
    else {
      await db.query(`UPDATE checkout.orders SET status = 'FAILED', stage = 'DONE', failure_reason = 'inventory_unavailable', updated_at = now() WHERE id = $1 AND stage = 'CLAIMING'`, [o.id]);
      orders.inc({ status: 'FAILED', reason: 'inventory_unavailable' });
      log.error('order failed', { correlation_id: o.correlation_id, order_id: o.id, reason: 'inventory_unavailable' });
    }
  }
  await tx(db, async (c) => {
    const late = await c.query<Order>(
      `SELECT * FROM checkout.orders WHERE stage = 'PAYING' AND updated_at < now() - $1 * interval '1 millisecond' ORDER BY updated_at LIMIT 200 FOR UPDATE SKIP LOCKED`,
      [config.paymentTimeoutMs],
    );
    for (const o of late.rows) await fail(c, o, 'PAYING', 'payment_timeout');
    const waiting = await c.query<Order>(
      `WITH u AS (UPDATE checkout.orders SET updated_at = now() WHERE id IN (SELECT id FROM checkout.orders WHERE stage = 'CONFIRMING' AND updated_at < now() - $1 * interval '1 millisecond' ORDER BY updated_at LIMIT 200 FOR UPDATE SKIP LOCKED) RETURNING *)
       SELECT u.id, u.correlation_id, checkout.emit_order(u::checkout.orders, 'checkout.order.paid') FROM u`,
      [config.sagaResendMs],
    );
    for (const o of waiting.rows) log.warn('confirmation overdue, asking inventory again', { correlation_id: o.correlation_id, order_id: o.id });
  });
}
let recovering = false;
const timer = setInterval(async () => {
  if (recovering) return;
  recovering = true;
  await recover().catch((err) => log.error('saga recovery failed', errInfo(err)));
  recovering = false;
}, 1000);

const stopRelay = startRelay(db, redis, 'checkout');
const stopConsumer = startConsumer({ group: 'checkout', topics: ['inventory.events', 'payment.events'], redis, handler: onEvents });
await run('checkout', app, config.ports.checkout, [async () => clearInterval(timer), stopConsumer, stopRelay]);
