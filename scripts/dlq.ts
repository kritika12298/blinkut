/**
 * Dead-letter tool.
 *   npm run dlq -- list [group]          show dead events and why they failed
 *   npm run dlq -- replay <group> [id]   put them back on their stream, then remove them from the queue
 *   npm run dlq -- drop <group> <id>     discard one for good
 */
import { createRedis } from '../src/lib/redis.ts';

const [cmd = 'list', group, only] = process.argv.slice(2);
const redis = createRedis();
const groups = group ? [group] : ['inventory', 'checkout', 'payment', 'catalog', 'notification'];
let n = 0;
for (const g of groups) {
  for (const [id, f] of await redis.xrange(`dlq.${g}`, '-', '+')) {
    if (only && id !== only) continue;
    const d = Object.fromEntries(Array.from({ length: f.length / 2 }, (_, i) => [f[2 * i], f[2 * i + 1]]));
    if (cmd === 'list') console.log(`${g}  ${id}  attempts=${d.attempts}  at=${d.at}\n  reason: ${d.reason}\n  event:  ${d.e.slice(0, 300)}`);
    else if (cmd === 'replay' && group) {
      // Every group on the stream sees the event again, which is safe because all consumers are idempotent.
      await redis.multi().xadd(d.stream, '*', 'e', d.e).xdel(`dlq.${g}`, id).exec();
      console.log(`replayed ${id} to ${d.stream}`);
    } else if (cmd === 'drop' && group && only) {
      await redis.xdel(`dlq.${g}`, id);
      console.log(`dropped ${id}`);
    } else {
      console.error('usage: dlq list [group] | replay <group> [id] | drop <group> <id>');
      process.exit(2);
    }
    n++;
  }
}
console.log(`${n} event(s)`);
redis.disconnect();
