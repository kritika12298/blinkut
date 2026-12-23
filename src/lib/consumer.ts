import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { config } from './config.ts';
import { isTransient } from './db.ts';
import { type Event, validateEvent } from './events.ts';
import { errInfo, log } from './log.ts';
import { consumerLag, eventsConsumed } from './metrics.ts';
import { sleep, streamKey } from './outbox.ts';
import { createBlockingRedis } from './redis.ts';

/**
 * Ordered, at-least-once consumer on Redis Streams, following the Kafka model:
 *  - a topic is split into partitions by key, so one product always lands in one partition;
 *  - a partition is read by one instance at a time, decided by a short lease;
 *  - the consumer name is fixed per partition, so whoever takes over the lease first re-reads that
 *    name's unacknowledged entries (id "0") and then continues with new ones. Nothing is skipped.
 * Handlers must be idempotent. Poison messages go to `dlq.<group>` after a few attempts so they
 * cannot block their partition; infrastructure errors are retried forever instead.
 */
export interface ConsumerOptions {
  group: string;
  topics: string[];
  redis: Redis;
  handler: (events: Event[]) => Promise<void>;
  batch?: number;
}

type Entry = [id: string, fields: string[] | null];
const LEASE_LUA = `
  local v = redis.call('GET', KEYS[1])
  if v == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1 end
  if not v then redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) return 2 end
  return 0`;

export const dlqStream = (group: string) => `dlq.${group}`;

export function startConsumer({ group, topics, redis, handler, batch = 200 }: ConsumerOptions) {
  const me = randomUUID();
  const blocking = createBlockingRedis();
  const streams = topics.flatMap((t) => Array.from({ length: config.partitions }, (_, p) => streamKey(t, p)));
  const owned = new Map<string, { until: number; recovered: boolean }>();
  let stopped = false;

  const ensureGroup = (s: string) =>
    redis.xgroup('CREATE', s, group, '0', 'MKSTREAM').catch((e: Error) => {
      if (!/BUSYGROUP/.test(e.message)) throw e;
    });

  async function lease() {
    for (const s of streams) {
      try {
        const r = (await redis.eval(LEASE_LUA, 1, `lease:${group}:${s}`, me, config.consumerLeaseMs)) as number;
        if (r === 0) owned.delete(s);
        else {
          const cur = owned.get(s);
          if (!cur) {
            await ensureGroup(s);
            log.info('partition acquired', { group, stream: s });
          }
          owned.set(s, { until: Date.now() + config.consumerLeaseMs, recovered: r === 1 && !!cur?.recovered });
        }
      } catch {
        const cur = owned.get(s);
        if (cur && cur.until < Date.now()) owned.delete(s); // cannot prove ownership any more
      }
    }
  }

  async function dead(stream: string, id: string, raw: string, reason: string, attempts: number) {
    await redis.xadd(dlqStream(group), 'MAXLEN', '~', 10_000, '*', 'e', raw, 'reason', reason, 'stream', stream, 'entry', id, 'attempts', attempts, 'at', new Date().toISOString());
    eventsConsumed.inc({ group, result: 'dead_lettered' });
    log.error('event moved to dead-letter queue', { group, stream, entry: id, reason, attempts });
  }

  async function handleTransientForever(events: Event[]) {
    for (let wait = 100; ; wait = Math.min(wait * 2, 3000)) {
      try {
        return await handler(events);
      } catch (err) {
        if (!isTransient(err) || stopped) throw err;
        log.warn('dependency unavailable, consumer waiting', { group, wait_ms: wait, ...errInfo(err) });
        await sleep(wait);
      }
    }
  }

  async function processBatch(stream: string, entries: Entry[]) {
    const good: { id: string; raw: string; ev: Event }[] = [];
    for (const [id, fields] of entries) {
      const raw = fields?.[1] ?? '';
      if (!fields) continue; // trimmed while pending: nothing left to handle, just acknowledge
      let ev: Event | undefined;
      let bad: string | null;
      try {
        ev = JSON.parse(raw);
        bad = validateEvent(ev);
      } catch {
        bad = 'not JSON';
      }
      if (bad) await dead(stream, id, raw, bad, 1);
      else good.push({ id, raw, ev: ev! });
    }
    if (good.length) {
      try {
        await handleTransientForever(good.map((g) => g.ev));
        eventsConsumed.inc({ group, result: 'ok' }, good.length);
      } catch (err) {
        if (stopped) throw err;
        // The batch rolled back as a unit. Go one at a time to isolate the poison message.
        for (const g of good) {
          for (let attempt = 1; ; attempt++) {
            try {
              await handleTransientForever([g.ev]);
              eventsConsumed.inc({ group, result: 'ok' });
              break;
            } catch (e) {
              if (stopped) throw e;
              eventsConsumed.inc({ group, result: 'retry' });
              if (attempt >= config.consumerMaxAttempts) {
                await dead(stream, g.id, g.raw, errInfo(e).error, attempt);
                break;
              }
              await sleep(50 * 2 ** attempt);
            }
          }
        }
      }
    }
    await redis.xack(stream, group, ...entries.map(([id]) => id));
  }

  const loop = (async () => {
    await lease().catch(() => {});
    while (!stopped) {
      try {
        if (!owned.size) {
          await sleep(200);
          continue;
        }
        for (const [s, st] of owned) {
          while (!st.recovered && !stopped) {
            const r = (await blocking.xreadgroup('GROUP', group, 'c', 'COUNT', batch, 'STREAMS', s, '0')) as [string, Entry[]][] | null;
            const pending = r?.[0]?.[1] ?? [];
            if (!pending.length) {
              const cur = owned.get(s);
              if (cur) cur.recovered = true;
              break;
            }
            log.info('recovering unacknowledged events', { group, stream: s, count: pending.length });
            await processBatch(s, pending);
          }
        }
        const mine = [...owned.keys()];
        const r = (await blocking.xreadgroup('GROUP', group, 'c', 'COUNT', batch, 'BLOCK', 1000, 'STREAMS', ...mine, ...mine.map(() => '>'))) as [string, Entry[]][] | null;
        for (const [s, entries] of r ?? []) await processBatch(s, entries);
      } catch (err) {
        if (stopped) break;
        const m = String((err as Error).message);
        if (/NOGROUP/.test(m)) {
          log.warn('consumer group missing (broker lost data?), recreating', { group });
          await Promise.all(streams.map(ensureGroup)).catch(() => {});
        } else log.error('consumer loop error', { group, ...errInfo(err) });
        // Delivered but unacknowledged entries must be read again before anything newer.
        for (const st of owned.values()) st.recovered = false;
        await sleep(300);
      }
    }
  })();

  const leaseTimer = setInterval(() => void lease(), config.consumerLeaseMs / 3);
  const lagTimer = setInterval(async () => {
    for (const s of owned.keys()) {
      try {
        const groups = (await redis.xinfo('GROUPS', s)) as unknown[][];
        for (const g of groups) {
          const o = Object.fromEntries(Array.from({ length: g.length / 2 }, (_, i) => [g[2 * i], g[2 * i + 1]]));
          if (o.name === group) consumerLag.set({ group, stream: s }, Number(o.lag ?? 0) + Number(o.pending ?? 0));
        }
      } catch {}
    }
  }, 5000);

  return async () => {
    stopped = true;
    clearInterval(leaseTimer);
    clearInterval(lagTimer);
    blocking.disconnect();
    await loop.catch(() => {});
    // Hand partitions over immediately on a clean shutdown.
    for (const s of owned.keys()) await redis.eval(`if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end`, 1, `lease:${group}:${s}`, me).catch(() => {});
  };
}
