import type { Redis } from 'ioredis';
import { config } from '../../lib/config.ts';
import { log } from '../../lib/log.ts';

/** Per-user token bucket. Returns 0 when allowed, otherwise milliseconds until the next token. */
const BUCKET = `
local t = redis.call('HMGET', KEYS[1], 'n', 'ts')
local rate, burst, now = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local n = math.min(burst, (tonumber(t[1]) or burst) + math.max(0, now - (tonumber(t[2]) or now)) * rate / 1000)
local wait = 0
if n >= 1 then n = n - 1 else wait = math.ceil((1 - n) * 1000 / rate) end
redis.call('HSET', KEYS[1], 'n', n, 'ts', now)
redis.call('PEXPIRE', KEYS[1], math.ceil(burst * 1000 / rate) + 1000)
return wait`;

/**
 * Waiting room for one flash product. Admissions refill at a fixed rate that inventory is known to
 * sustain. While capacity is free nobody waits. Otherwise a customer joins a FIFO queue, keeps the
 * same place across retries, and is let in when enough capacity has built up for everyone ahead.
 * People who stop polling are dropped so they cannot block the head of the queue.
 * Returns {admitted, position, wait_ms, queue_length}.
 */
const ROOM = `
local b, q, seen, seq = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local user, now, rate, burst, stale, peek = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5]), ARGV[6] == '1'
local t = redis.call('HMGET', b, 'n', 'ts')
local n = math.min(burst, (tonumber(t[1]) or burst) + math.max(0, now - (tonumber(t[2]) or now)) * rate / 1000)
local gone = redis.call('ZRANGEBYSCORE', seen, '-inf', now - stale, 'LIMIT', 0, 200)
if #gone > 0 then redis.call('ZREM', q, unpack(gone)) redis.call('ZREM', seen, unpack(gone)) end
local rank = redis.call('ZRANK', q, user)
local len = redis.call('ZCARD', q)
local ahead = rank or len
local admitted = 0
if not peek and n >= ahead + 1 then
  admitted = 1
  n = n - 1
  if rank then redis.call('ZREM', q, user) redis.call('ZREM', seen, user) len = len - 1 end
elseif not peek or rank then
  if not rank then redis.call('ZADD', q, redis.call('INCR', seq), user) len = len + 1 end
  redis.call('ZADD', seen, now, user)
  redis.call('PEXPIRE', q, 600000) redis.call('PEXPIRE', seen, 600000) redis.call('PEXPIRE', seq, 600000)
end
if not peek then redis.call('HSET', b, 'n', n, 'ts', now) redis.call('PEXPIRE', b, 600000) end
if admitted == 1 then return {1, 0, 0, len} end
return {0, (rank or peek) and ahead + 1 or len, math.ceil(math.max(0, ahead + 1 - n) * 1000 / rate), len}`;

type Scripts = Redis & {
  bucket(key: string, rate: number, burst: number, now: number): Promise<number>;
  room(b: string, q: string, seen: string, seq: string, user: string, now: number, rate: number, burst: number, stale: number, peek: '0' | '1'): Promise<[number, number, number, number]>;
};

export interface Place { admitted: boolean; position: number; waitMs: number; queueLength: number }

export class Admission {
  private redis: Scripts;
  private warned = 0;
  constructor(redis: Redis) {
    redis.defineCommand('bucket', { numberOfKeys: 1, lua: BUCKET });
    redis.defineCommand('room', { numberOfKeys: 4, lua: ROOM });
    this.redis = redis as Scripts;
  }

  /** If Redis is unavailable, let traffic through: the bulkhead still caps what reaches inventory. */
  private failOpen(err: Error) {
    if (Date.now() - this.warned > 5000) {
      this.warned = Date.now();
      log.error('admission control unavailable, failing open', { error: err.message });
    }
  }

  async rateLimit(key: string, rate: number, burst: number): Promise<number> {
    return this.redis.bucket(`rl:${key}`, rate, burst, Date.now()).catch((e) => (this.failOpen(e), 0));
  }

  async enter(store: string, product: string, user: string, peek = false): Promise<Place> {
    const k = `wr:{${store}:${product}}`;
    try {
      const [ok, position, waitMs, queueLength] = await this.redis.room(`${k}:b`, `${k}:q`, `${k}:s`, `${k}:n`, user, Date.now(), config.admitRate, config.admitBurst, 15_000, peek ? '1' : '0');
      return { admitted: ok === 1, position, waitMs, queueLength };
    } catch (e) {
      this.failOpen(e as Error);
      return { admitted: true, position: 0, waitMs: 0, queueLength: 0 };
    }
  }

  reset(store: string, product: string) {
    const k = `wr:{${store}:${product}}`;
    return this.redis.del(`${k}:b`, `${k}:q`, `${k}:s`, `${k}:n`).catch(() => {});
  }
}
