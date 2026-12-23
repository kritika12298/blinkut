import { config } from '../../lib/config.ts';
import { startConsumer } from '../../lib/consumer.ts';
import { tx } from '../../lib/db.ts';
import type { Event } from '../../lib/events.ts';
import { HttpError, run } from '../../lib/http.ts';
import { errInfo, log } from '../../lib/log.ts';
import { reservations } from '../../lib/metrics.ts';
import { startRelay } from '../../lib/outbox.ts';
import { boot } from '../../lib/service.ts';
import { ReserveBatcher } from './batcher.ts';
import { ddl, seedRows } from './schema.ts';

const { db, redis, app } = await boot('inventory', ddl);
if (config.seed) await seed();
const batcher = new ReserveBatcher(db);

const id = { type: 'string', minLength: 1, maxLength: 100 };

app.post<{ Body: { store_id: string; product_id: string; qty: number; user_id: string; idem_key?: string; allow_nearby?: boolean } }>(
  '/internal/reservations',
  { schema: { body: { type: 'object', required: ['store_id', 'product_id', 'qty', 'user_id'], properties: { store_id: id, product_id: id, user_id: id, idem_key: { type: 'string', maxLength: 200 }, qty: { type: 'integer', minimum: 1, maximum: config.maxQty }, allow_nearby: { type: 'boolean' } } } } },
  async (req, reply) => {
    const b = req.body;
    const attempt = (store: string) => batcher.reserve({ store, product: b.product_id, user: b.user_id, qty: b.qty, key: b.idem_key ?? null, correlationId: req.id });
    let store = b.store_id;
    let distance = 0;
    let r = await attempt(store);
    if (r.outcome === 'sold_out' && b.allow_nearby) {
      for (const near of await nearestWithStock(b.store_id, b.product_id, b.qty)) {
        const x = await attempt(near.id); // stock may be gone by now, so the row lock decides again
        if (x.outcome === 'reserved' || x.outcome === 'replayed') {
          [r, store, distance] = [x, near.id, near.km];
          break;
        }
      }
    }
    if (r.outcome === 'sold_out') throw new HttpError(409, 'sold_out', 'Not enough stock left');
    if (r.outcome === 'unknown_product') throw new HttpError(404, 'unknown_product', 'This store does not carry that product');
    if (r.outcome === 'key_conflict') throw new HttpError(422, 'idempotency_key_reused', 'This Idempotency-Key was used with a different quantity');
    if (r.outcome === 'reserved') log.info('stock reserved', { correlation_id: req.id, reservation_id: r.reservation_id, store_id: store, product_id: b.product_id, qty: b.qty });
    return reply.code(r.outcome === 'replayed' ? 200 : 201).send({
      reservation_id: r.reservation_id, store_id: store, product_id: b.product_id, qty: b.qty, price_paise: r.price, expires_at: r.expires,
      ...(store !== b.store_id && { fulfilled_from_nearby: true, distance_km: Math.round(distance * 10) / 10 }),
    });
  },
);

async function nearestWithStock(store: string, product: string, qty: number) {
  const { rows } = await db.query<{ id: string; km: number }>(
    `SELECT s.id, 6371 * 2 * asin(sqrt(sin(radians(s.lat - o.lat) / 2) ^ 2 + cos(radians(o.lat)) * cos(radians(s.lat)) * sin(radians(s.lng - o.lng) / 2) ^ 2)) AS km
     FROM inventory.stores o JOIN inventory.stores s ON s.id <> o.id JOIN inventory.stock k ON k.store_id = s.id AND k.product_id = $2
     WHERE o.id = $1 AND k.total - k.reserved - k.sold >= $3 ORDER BY km LIMIT 5`,
    [store, product, qty],
  );
  return rows.filter((r) => r.km <= 25);
}

/** Saga step 1: an order takes ownership of the hold, and its expiry now covers the payment window. */
app.post<{ Params: { id: string }; Body: { order_id: string; user_id: string } }>('/internal/reservations/:id/claim', async (req) => {
  const { order_id, user_id } = req.body;
  const { rows } = await db.query({
    name: 'claim',
    text: `UPDATE inventory.reservations SET state = 'CLAIMED', order_id = $3, expires_at = now() + $4 * interval '1 millisecond'
           WHERE id = $1 AND user_id = $2 AND ((state = 'HELD' AND expires_at > now()) OR (state = 'CLAIMED' AND order_id = $3))
           RETURNING store_id, product_id, qty, price_paise`,
    values: [req.params.id, user_id, order_id, config.paymentTimeoutMs + 60_000],
  });
  if (rows[0]) return rows[0];
  const r = (await db.query('SELECT state, order_id FROM inventory.reservations WHERE id = $1 AND user_id = $2', [req.params.id, user_id])).rows[0];
  if (!r) throw new HttpError(404, 'reservation_not_found', 'No such reservation');
  if (r.state === 'HELD' || r.state === 'EXPIRED') throw new HttpError(410, 'reservation_expired', 'The reservation has expired');
  if (r.order_id) throw new HttpError(409, 'reservation_already_used', 'Another order already uses this reservation');
  throw new HttpError(410, 'reservation_released', 'The reservation is no longer active');
});

app.delete<{ Params: { id: string }; Querystring: { user_id: string } }>('/internal/reservations/:id', async (req, reply) => {
  const r = (await db.query('SELECT store_id, product_id FROM inventory.reservations WHERE id = $1 AND user_id = $2', [req.params.id, req.query.user_id])).rows[0];
  if (!r) throw new HttpError(404, 'reservation_not_found', 'No such reservation');
  const res = await db.query('SELECT outcome FROM inventory.settle_batch($1,$2,ARRAY[$3::uuid],ARRAY[NULL::uuid],ARRAY[\'cancel\'],ARRAY[$4::text])', [r.store_id, r.product_id, req.params.id, req.id]);
  if (res.rows[0].outcome !== 'released') throw new HttpError(409, 'reservation_not_held', 'The reservation is no longer held');
  return reply.code(204).send();
});

app.put<{ Body: { store_id: string; product_id: string; stock: number; price_paise?: number; name?: string } }>('/internal/admin/stock', async (req) => {
  const b = req.body;
  const { rows } = await db.query('SELECT inventory.set_stock($1,$2,$3,$4,$5,$6) AS version', [b.store_id, b.product_id, b.stock, b.price_paise ?? null, b.name ?? null, req.id]);
  log.info('stock seeded', { correlation_id: req.id, store_id: b.store_id, product_id: b.product_id, stock: b.stock });
  return { version: Number(rows[0].version) };
});

/** Recounts reservations from their own rows, independently of the counters they are checked against. */
app.get<{ Querystring: { store_id: string; product_id: string } }>('/internal/admin/audit', async (req, reply) => {
  const { rows } = await db.query(
    `SELECT s.total, s.reserved, s.sold, s.total - s.reserved - s.sold AS available,
       coalesce(sum(r.qty) FILTER (WHERE r.state = 'CONFIRMED'), 0)::int AS confirmed_units,
       coalesce(sum(r.qty) FILTER (WHERE r.state IN ('HELD','CLAIMED')), 0)::int AS held_units
     FROM inventory.stock s LEFT JOIN inventory.reservations r USING (store_id, product_id)
     WHERE s.store_id = $1 AND s.product_id = $2 GROUP BY s.total, s.reserved, s.sold`,
    [req.query.store_id, req.query.product_id],
  );
  if (!rows[0]) return reply.code(404).send({ error: 'unknown_product' });
  const r = rows[0];
  return { ...r, oversold_units: Math.max(0, r.confirmed_units + r.held_units - r.total), counters_match: r.confirmed_units === r.sold && r.held_units === r.reserved };
});

/** Republish history from the outbox, for when the broker has lost it. Consumers ignore what they already have. */
app.post<{ Body: { from_id?: number } | null }>('/internal/admin/republish', async (req) => {
  const r = await db.query(`UPDATE inventory.outbox SET published_at = NULL WHERE id >= $1 AND type = 'inventory.stock.changed'`, [req.body?.from_id ?? 0]);
  return { requeued: r.rowCount };
});

/** Restock suggestions: recent sales velocity against what is left. */
app.get<{ Querystring: { window_min?: string; cover_min?: string; store_id?: string } }>('/internal/restock', async (req) => {
  const window = Math.min(Math.max(Number(req.query.window_min) || 15, 1), 1440);
  const cover = Math.min(Math.max(Number(req.query.cover_min) || 60, 1), 1440);
  const { rows } = await db.query(
    `WITH v AS (SELECT store_id, product_id, sum(qty)::int AS sold_units FROM inventory.reservations
       WHERE state = 'CONFIRMED' AND confirmed_at > now() - $1 * interval '1 minute' GROUP BY 1, 2)
     SELECT k.store_id, k.product_id, k.name, v.sold_units, k.total - k.reserved - k.sold AS available, round(v.sold_units / $1::numeric, 2)::float AS units_per_min
     FROM v JOIN inventory.stock k USING (store_id, product_id) WHERE $2::text IS NULL OR k.store_id = $2 ORDER BY v.sold_units DESC LIMIT 200`,
    [window, req.query.store_id ?? null],
  );
  return {
    window_min: window, cover_min: cover,
    suggestions: rows
      .map((r) => ({ ...r, minutes_to_stockout: Math.round((r.available / r.units_per_min) * 10) / 10, suggested_restock: Math.max(0, Math.ceil(r.units_per_min * cover - r.available)) }))
      .filter((r) => r.suggested_restock > 0)
      .sort((a, b) => a.minutes_to_stockout - b.minutes_to_stockout || b.units_per_min - a.units_per_min)
      .slice(0, 50),
  };
});

// --- Saga step 3: confirm or release, driven by checkout events and grouped per product
const ACTIONS: Record<string, string> = { 'checkout.order.paid': 'confirm', 'checkout.order.failed': 'release' };
async function settle(events: Event[]) {
  const groups = new Map<string, Event[]>();
  for (const e of events) {
    if (!ACTIONS[e.type]) continue;
    const k = JSON.stringify([e.data.store_id, e.data.product_id]);
    const g = groups.get(k);
    g ? g.push(e) : groups.set(k, [e]);
  }
  for (const g of groups.values()) {
    const { rows } = await db.query('SELECT * FROM inventory.settle_batch($1,$2,$3::uuid[],$4::uuid[],$5::text[],$6::text[])', [
      g[0].data.store_id, g[0].data.product_id, g.map((e) => e.data.reservation_id), g.map((e) => e.data.order_id), g.map((e) => ACTIONS[e.type]), g.map((e) => e.correlation_id),
    ]);
    for (const r of rows) {
      const e = g[r.idx - 1];
      reservations.inc({ outcome: r.outcome });
      log.info(`reservation ${r.outcome}`, { correlation_id: e.correlation_id, order_id: e.data.order_id, reservation_id: e.data.reservation_id });
    }
  }
}

let sweeping = false;
const sweeper = setInterval(async () => {
  if (sweeping) return;
  sweeping = true;
  try {
    const { rows } = await db.query(
      `SELECT DISTINCT store_id, product_id FROM (SELECT store_id, product_id FROM inventory.reservations WHERE state IN ('HELD','CLAIMED') AND expires_at < now() ORDER BY expires_at LIMIT 2000) x`,
    );
    for (const r of rows) {
      const n = (await db.query('SELECT inventory.expire($1,$2) AS n', [r.store_id, r.product_id])).rows[0].n;
      if (n) {
        reservations.inc({ outcome: 'expired' }, n);
        log.info('expired reservations returned to stock', { store_id: r.store_id, product_id: r.product_id, count: n });
      }
    }
  } catch (err) {
    log.error('expiry sweep failed', errInfo(err));
  } finally {
    sweeping = false;
  }
}, 500);

async function seed() {
  await tx(db, async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('inventory-seed'))`);
    if ((await c.query('SELECT 1 FROM inventory.stores LIMIT 1')).rowCount) return;
    const { stores, products } = seedRows();
    await c.query('INSERT INTO inventory.stores SELECT * FROM unnest($1::text[],$2::text[],$3::float8[],$4::float8[])', [stores.map((s) => s.id), stores.map((s) => s.name), stores.map((s) => s.lat), stores.map((s) => s.lng)]);
    await c.query(
      `WITH ins AS (INSERT INTO inventory.stock (store_id, product_id, name, price_paise, total)
         SELECT s.id, p.* , 5 FROM inventory.stores s CROSS JOIN unnest($1::text[],$2::text[],$3::int[]) p ON CONFLICT DO NOTHING RETURNING *)
       SELECT count(inventory.emit_stock(ins::inventory.stock, 'seeded', 'seed')) FROM ins`,
      [products.map((p) => p.id), products.map((p) => p.name), products.map((p) => p.price)],
    );
    log.info('seeded catalogue', { stores: stores.length, products: products.length });
  });
}

const stopRelay = startRelay(db, redis, 'inventory');
const stopConsumer = startConsumer({ group: 'inventory', topics: ['checkout.events'], redis, handler: settle });
await run('inventory', app, config.ports.inventory, [async () => clearInterval(sweeper), stopConsumer, stopRelay]);
