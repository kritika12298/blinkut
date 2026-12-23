import type { Redis } from 'ioredis';
import { crc32 } from 'node:zlib';
import { config } from './config.ts';
import { type Db, type Tx, tx } from './db.ts';
import { log, errInfo } from './log.ts';
import { outboxPending } from './metrics.ts';

/**
 * Transactional outbox. Services insert events in the same transaction as the state change, and
 * this relay copies them to Redis Streams afterwards, so there is never a dual write.
 *
 * Ordering: a producer inserts while holding the lock on the product (or order) row, so for one key
 * `id` order equals commit order. One relay per service (advisory lock) publishes in `id` order.
 * Delivery is at least once: a crash between XADD and COMMIT republishes, and consumers deduplicate.
 */
export const outboxDdl = (schema: string) => `
  CREATE TABLE IF NOT EXISTS ${schema}.outbox (
    id bigserial PRIMARY KEY,
    event_id uuid NOT NULL DEFAULT gen_random_uuid(),
    type text NOT NULL,
    key text NOT NULL,
    data jsonb NOT NULL,
    correlation_id text,
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    published_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS outbox_unpublished ON ${schema}.outbox (id) WHERE published_at IS NULL;`;

export const streamKey = (topic: string, partition: number) => `${topic}:${partition}`;
export const partitionOf = (key: string) => crc32(key) % config.partitions;

export async function emit(c: Tx, schema: string, type: string, key: string, data: object, correlationId: string | null) {
  await c.query({
    name: `emit-${schema}`,
    text: `INSERT INTO ${schema}.outbox (type, key, data, correlation_id) VALUES ($1,$2,$3,$4)`,
    values: [type, key, JSON.stringify(data), correlationId],
  });
}

export function startRelay(db: Db, redis: Redis, schema: string) {
  const topic = `${schema}.events`;
  const BATCH = 500;
  let stopped = false;

  const pump = () =>
    tx(db, async (c) => {
      const lock = await c.query(`SELECT pg_try_advisory_xact_lock(hashtext($1)) AS ok`, [`outbox:${schema}`]);
      if (!lock.rows[0].ok) return 0;
      const { rows } = await c.query(
        `SELECT id, event_id, type, key, data, correlation_id, occurred_at FROM ${schema}.outbox
         WHERE published_at IS NULL ORDER BY id LIMIT ${BATCH}`,
      );
      if (!rows.length) return 0;
      const pipe = redis.pipeline();
      for (const r of rows) {
        const e = { id: r.event_id, type: r.type, source: schema, key: r.key, occurred_at: r.occurred_at.toISOString(), correlation_id: r.correlation_id, data: r.data };
        pipe.xadd(streamKey(topic, partitionOf(r.key)), 'MAXLEN', '~', config.streamMaxLen, '*', 'e', JSON.stringify(e));
      }
      const res = await pipe.exec();
      const failed = res?.find(([err]) => err);
      if (!res || failed) throw failed?.[0] ?? new Error('pipeline aborted');
      await c.query(`UPDATE ${schema}.outbox SET published_at = now() WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.id)]);
      return rows.length;
    });

  const done = (async () => {
    let lastErr = 0;
    while (!stopped) {
      let n = 0;
      try {
        n = await pump();
      } catch (err) {
        if (Date.now() - lastErr > 5000) {
          lastErr = Date.now();
          log.error('outbox relay failed, will retry', { schema, ...errInfo(err) });
        }
        await sleep(300);
      }
      if (n < BATCH) await sleep(25);
    }
  })();

  const gauge = setInterval(() => {
    db.query(`SELECT count(*)::int AS n FROM ${schema}.outbox WHERE published_at IS NULL`).then((r) => outboxPending.set(r.rows[0].n), () => {});
  }, 5000);
  return async () => {
    stopped = true;
    clearInterval(gauge);
    await done;
  };
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
