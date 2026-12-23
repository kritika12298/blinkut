import type { Redis } from 'ioredis';
import { assertSafeSecrets } from './config.ts';
import { type Db, createPool, migrate } from './db.ts';
import { createServer, watchFaults } from './http.ts';
import { initLog } from './log.ts';
import { sleep } from './outbox.ts';
import { createRedis } from './redis.ts';

/** Common start-up: logging, Postgres schema, Redis, HTTP server with health and metrics. */
export async function boot(name: string, ddl: string, poolMax?: number) {
  assertSafeSecrets();
  const redis: Redis = createRedis();
  initLog(name, redis);
  const db: Db = createPool(name, poolMax);
  for (let i = 0; ; i++) {
    try {
      await migrate(db, name, ddl);
      break;
    } catch (err) {
      if (i >= 30) throw err; // about a minute: let the platform restart us
      console.error(JSON.stringify({ level: 'warn', service: name, msg: 'waiting for database', error: (err as Error).message }));
      await sleep(2000);
    }
  }
  watchFaults(name, redis);
  const app = createServer(name, async () => {
    await db.query('SELECT 1');
    await redis.ping();
  });
  return { redis, db, app };
}
