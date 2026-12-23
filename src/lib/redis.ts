import { Redis } from 'ioredis';
import { config } from './config.ts';

/** Shared client. Commands fail fast when Redis is down so request paths can degrade, not hang. */
export function createRedis(): Redis {
  const r = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 1,
    enableAutoPipelining: true,
    commandTimeout: 2000,
    retryStrategy: (n) => Math.min(n * 100, 1000),
  });
  r.on('error', () => {}); // surfaced by the commands themselves and by /health
  return r;
}

/** Dedicated client for blocking reads. */
export function createBlockingRedis(): Redis {
  const r = new Redis(config.redisUrl, { maxRetriesPerRequest: null, retryStrategy: (n) => Math.min(n * 100, 1000) });
  r.on('error', () => {});
  return r;
}
