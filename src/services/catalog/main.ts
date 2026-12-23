import { randomUUID } from 'node:crypto';
import { config } from '../../lib/config.ts';
import { startConsumer } from '../../lib/consumer.ts';
import { type Tx, tx } from '../../lib/db.ts';
import { type Event, validateEvent } from '../../lib/events.ts';
import { HttpError, run } from '../../lib/http.ts';
import { errInfo, log } from '../../lib/log.ts';
import { cacheHits, readModelDelay } from '../../lib/metrics.ts';
import { streamKey } from '../../lib/outbox.ts';
import { boot } from '../../lib/service.ts';

/**
 * Read side of CQRS. It is built only from inventory.stock.changed events and never calls
 * inventory, so browsing keeps working while inventory is slow or down.
 */
const { db, redis, app } = await boot(
  'catalog',
  `CREATE TABLE IF NOT EXISTS catalog.stock_view (
     store_id text NOT NULL, product_id text NOT NULL, name text, price_paise int NOT NULL,
     total int NOT NULL, reserved int NOT NULL, sold int NOT NULL, available int NOT NULL,
     version bigint NOT NULL, event_at timestamptz NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (store_id, product_id)
   );`,
  6,
);

// --- Projection

interface Row { store_id: string; product_id: string; version: number; event_at: string }
const toRow = (e: Event): Row => ({ ...e.data, event_at: e.occurred_at });

/** Events carry the whole stock state, so only the newest version per product matters. */
function fold(into: Map<string, Row>, events: Event[]) {
  for (const e of events) {
    if (e.type !== 'inventory.stock.changed') continue;
    const k = JSON.stringify([e.data.store_id, e.data.product_id]);
    const cur = into.get(k);
    if (!cur || e.data.version > cur.version) into.set(k, toRow(e));
  }
  return into;
}

const upsert = (c: Tx | typeof db, rows: Row[]) =>
  c.query(
    `INSERT INTO catalog.stock_view AS v (store_id, product_id, name, price_paise, total, reserved, sold, available, version, event_at)
     SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(store_id text, product_id text, name text, price_paise int, total int, reserved int, sold int, available int, version bigint, event_at timestamptz)
     ORDER BY store_id, product_id
     ON CONFLICT (store_id, product_id) DO UPDATE SET name = excluded.name, price_paise = excluded.price_paise, total = excluded.total, reserved = excluded.reserved,
       sold = excluded.sold, available = excluded.available, version = excluded.version, event_at = excluded.event_at, updated_at = now()
     WHERE excluded.version > v.version`, // duplicates and stale deliveries change nothing
    [JSON.stringify(rows)],
  );

/** The live consumer sent broken events to the dead-letter queue, but they are still in the stream, so a replay skips them too. */
function parseValid(raw: string): Event[] {
  try {
    const e = JSON.parse(raw);
    return validateEvent(e) ? [] : [e];
  } catch {
    return [];
  }
}

async function onEvents(events: Event[]) {
  const rows = [...fold(new Map(), events).values()];
  if (!rows.length) return;
  await upsert(db, rows);
  // After the commit, and also for duplicates: a crash before this line redelivers the event and invalidates then.
  await invalidate(new Set(rows.map((r) => r.store_id)));
  for (const r of rows) readModelDelay.observe(Math.max(0, Date.now() - Date.parse(r.event_at)) / 1000);
}

// --- Cache
// L1: this process, 250 ms, one loader per store. L2: Redis, shared by replicas.
// An L2 value is tagged with the generation read BEFORE its database read, and is used only while
// that is still the current generation. A slow reader can therefore never put back old data over an
// invalidation that happened in between.

const L1_MS = 250, STALE_MS = 10 * 60_000, L2_S = 60;
interface Entry { body: string | null; at: number; loading: Promise<string | null> | null }
const l1 = new Map<string, Entry>();
const genKey = (s: string) => `cat:{${s}}:gen`, valKey = (s: string) => `cat:{${s}}:val`;

async function invalidate(stores: Set<string>) {
  const p = redis.pipeline();
  for (const s of stores) p.set(genKey(s), randomUUID(), 'EX', 24 * 3600);
  const res = await p.exec();
  const failed = res?.find(([e]) => e);
  if (!res || failed) throw failed?.[0] ?? new Error('Connection is closed.'); // retried by the consumer
}

async function load(store: string): Promise<string | null> {
  const [gen, val] = await redis.mget(genKey(store), valKey(store)).catch(() => [undefined, undefined] as const);
  if (gen && val?.startsWith(`${gen}|`)) {
    cacheHits.inc({ result: 'l2_hit' });
    return val.slice(gen.length + 1);
  }
  cacheHits.inc({ result: 'miss' });
  const { rows } = await db.query({ name: 'store-products', text: 'SELECT product_id, name, price_paise, available, version, event_at FROM catalog.stock_view WHERE store_id = $1 ORDER BY product_id', values: [store] });
  if (!rows.length) return null;
  const body = JSON.stringify({
    store_id: store,
    products: rows.map((r) => ({ id: r.product_id, product_id: r.product_id, name: r.name ?? r.product_id, price_paise: r.price_paise, available: r.available, stock: r.available, in_stock: r.available > 0, version: Number(r.version), as_of: r.event_at })),
  });
  if (gen) redis.set(valKey(store), `${gen}|${body}`, 'EX', L2_S).catch(() => {});
  return body;
}

app.get<{ Params: { storeId: string } }>('/internal/stores/:storeId/products', async (req, reply) => {
  const s = req.params.storeId;
  let e = l1.get(s);
  if (!e) {
    if (l1.size > 5000) l1.delete(l1.keys().next().value!);
    l1.set(s, (e = { body: null, at: 0, loading: null }));
  }
  let how = 'l1';
  if (Date.now() - e.at >= L1_MS) {
    how = 'fresh';
    const entry = e;
    entry.loading ??= load(s)
      .then((b) => {
        entry.body = b;
        entry.at = Date.now();
        return b;
      })
      .finally(() => (entry.loading = null));
    try {
      await entry.loading;
    } catch (err) {
      if (!entry.body || Date.now() - entry.at > STALE_MS) throw err;
      how = 'stale';
      log.warn('serving stale catalogue', { correlation_id: req.id, store_id: s, ...errInfo(err) });
    }
  }
  if (how !== 'fresh') cacheHits.inc({ result: how === 'l1' ? 'l1_hit' : 'stale' });
  if (!e.body) throw new HttpError(404, 'store_not_found', 'No products for this store');
  return reply.type('application/json').header('x-cache', how).send(e.body);
});

app.get<{ Querystring: { store_id: string; product_id: string } }>('/internal/version', async (req) => {
  const r = await db.query('SELECT version FROM catalog.stock_view WHERE store_id = $1 AND product_id = $2', [req.query.store_id, req.query.product_id]);
  return { version: Number(r.rows[0]?.version ?? 0) };
});

/**
 * Rebuild the read model by replaying the whole event stream. Writers wait on the table lock while
 * readers keep the old rows until COMMIT; the live consumer then continues, guarded by versions.
 */
app.post('/internal/admin/rebuild', async (_req, reply) => {
  const started = Date.now();
  const streams = Array.from({ length: config.partitions }, (_, p) => streamKey('inventory.events', p));
  for (const s of streams) {
    const info = (await redis.xinfo('STREAM', s).catch(() => [])) as unknown[];
    const get = (k: string) => Number(info[info.indexOf(k) + 1]);
    if (info.length && get('entries-added') !== get('length')) return reply.code(409).send({ error: 'stream_trimmed', message: `${s} no longer holds the full history. Republish from the inventory outbox first (npm run replay -- --from-outbox).` });
  }
  let read = 0, skipped = 0;
  const stats = await tx(db, async (c) => {
    await c.query('SET LOCAL idle_in_transaction_session_timeout = 0');
    await c.query('LOCK TABLE catalog.stock_view IN EXCLUSIVE MODE');
    const state = new Map<string, Row>();
    for (const s of streams) {
      for (let from = '-'; ; ) {
        const page = await redis.xrange(s, from, '+', 'COUNT', 2000);
        const events = page.flatMap(([, f]) => parseValid(f[1]));
        fold(state, events);
        read += events.length;
        skipped += page.length - events.length;
        if (page.length < 2000) break;
        from = `(${page.at(-1)![0]}`;
      }
    }
    if (!state.size) throw new HttpError(409, 'nothing_to_replay', 'The stream holds no stock events');
    const before = (await c.query('DELETE FROM catalog.stock_view')).rowCount;
    await upsert(c, [...state.values()]);
    return { rows_before: before, rows_after: state.size, stores: new Set([...state.values()].map((r) => r.store_id)) };
  });
  await invalidate(stats.stores);
  const out = { events_replayed: read, events_skipped: skipped, rows_before: stats.rows_before, rows_after: stats.rows_after, ms: Date.now() - started };
  log.info('read model rebuilt from events', out);
  return out;
});

const stopConsumer = startConsumer({ group: 'catalog', topics: ['inventory.events'], redis, handler: onEvents, batch: 500 });
await run('catalog', app, config.ports.catalog, [stopConsumer]);
