/**
 * Chaos test: kill -9 consumers in the middle of 400 orders, bring them back, and prove that every
 * order still ends correctly. Runs on its own stack: npm run chaos
 */
import { startStack, until, wait } from '../test/harness.ts';

const ORDERS = 400, STOCK = 300;
const s = await startStack({ basePort: 18480, dbName: 'blinkut_chaos', redisDb: 5, env: { PAYMENT_DECLINE_RATE: '0.1', PAYMENT_TIMEOUT_MS: '20000' } });
let bad = 0;
const check = (ok: boolean, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) bad++; };
const stamp = (t0: number) => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
try {
  const users = await s.setup('C1', 'chaos', STOCK, ORDERS);
  const t0 = Date.now();
  /** Clients retry with the same Idempotency-Key, as a real app would. */
  const buy = async (u: { token: string }, i: number) => {
    await wait(i * 15);
    const key = { 'idempotency-key': `c${i}` };
    const r = await until(async () => { const x = await s.reserve(u.token, 'C1', 'chaos', 1, {}, key).catch(() => null); return x && [200, 201, 409].includes(x.status) && x; }, 40_000, 'reserve');
    if (r.status === 409) return null;
    const o = await until(async () => { const x = await s.call('POST', '/api/checkout', { token: u.token, body: { reservation_id: r.body.reservation_id }, headers: key }).catch(() => null); return x && x.status < 500 && x.status !== 429 && x; }, 40_000, 'checkout');
    return { token: u.token, id: o.body.id as string };
  };
  const buying = Promise.all(users.map(buy));

  for (const [at, name] of [[1500, 'inventory'], [3000, 'checkout'], [4500, 'payment'], [5000, 'notification']] as const) {
    await wait(Math.max(0, t0 + at - Date.now()));
    await s.kill(name);
    const open = (await s.db.query(`SELECT count(*)::int n FROM checkout.orders WHERE stage <> 'DONE'`)).rows[0].n;
    console.log(`${stamp(t0)}  kill -9 ${name} with ${open} orders in flight`);
    setTimeout(() => { s.start(name); console.log(`${stamp(t0)}  restarted ${name}`); }, 2000);
  }
  const orders = (await buying).filter((o) => o !== null);
  console.log(`${stamp(t0)}  ${orders.length} orders placed, waiting for all of them to finish`);
  await until(async () => (await s.db.query(`SELECT 1 FROM checkout.orders WHERE stage <> 'DONE' LIMIT 1`)).rowCount === 0, 60_000, 'all orders to finish');
  console.log(`${stamp(t0)}  every order reached a final state`);
  await until(async () => (await s.db.query(`SELECT (SELECT count(*) FROM checkout.orders WHERE refund_status = 'REQUESTED') = 0 AND NOT EXISTS (SELECT 1 FROM inventory.reservations WHERE state = 'CLAIMED') AS ok`)).rows[0].ok, 30_000, 'refunds and releases');
  await until(async () => (await s.db.query(`SELECT NOT EXISTS (SELECT 1 FROM checkout.orders o LEFT JOIN notification.sent n ON n.order_id = o.id AND n.kind IN ('checkout.order.confirmed','checkout.order.failed') WHERE n.order_id IS NULL) AS ok`)).rows[0].ok, 30_000, 'notifications');

  const one = async (q: string) => Number((await s.db.query(q)).rows[0].n);
  const a = await s.audit('C1', 'chaos');
  const confirmed = await one(`SELECT count(*) n FROM checkout.orders WHERE status = 'CONFIRMED'`);
  const held = a.inventory.held_units;
  console.log(`     ${confirmed} confirmed, ${await one(`SELECT count(*) n FROM checkout.orders WHERE status = 'FAILED'`)} failed, ${await one(`SELECT count(*) n FROM checkout.orders WHERE refund_status = 'COMPLETED'`)} refunded, ${a.inventory.available} units left, ${held} still held`);
  check(a.oversold_units === 0, 'no unit was oversold');
  check(a.inventory.sold === confirmed, `units sold (${a.inventory.sold}) equal confirmed orders (${confirmed})`);
  check(a.inventory.counters_match, 'stock counters equal the reservation rows');
  check((await one(`SELECT count(*) n FROM (SELECT order_id FROM payment.charges GROUP BY 1 HAVING count(*) > 1) x`)) === 0, 'no order was charged twice');
  check((await one(`SELECT count(*) n FROM checkout.orders o JOIN payment.charges c ON c.order_id = o.id WHERE o.status = 'FAILED' AND c.outcome = 'succeeded' AND c.delivered_at IS NOT NULL AND c.refunded_at IS NULL`)) === 0, 'every captured payment without an order was refunded');
  check((await one(`SELECT count(*) n FROM checkout.orders o WHERE status = 'CONFIRMED' AND NOT EXISTS (SELECT 1 FROM payment.charges c WHERE c.order_id = o.id AND c.outcome = 'succeeded')`)) === 0, 'no order was confirmed without a payment');
  const view = async () => (await s.db.query(`SELECT c.available = i.total - i.reserved - i.sold AS ok FROM catalog.stock_view c JOIN inventory.stock i USING (store_id, product_id) WHERE product_id = 'chaos'`)).rows[0].ok;
  check(await until(view, 5000, 'the read model').catch(() => false), 'the read model matches inventory');
  check((await Promise.all(['inventory', 'checkout', 'payment', 'notification'].map((g) => s.redis.xlen(`dlq.${g}`)))).every((n) => n === 0), 'nothing was dead-lettered');
} catch (err) {
  console.error(err);
  bad++;
} finally {
  await s.stop();
}
console.log(bad ? `${bad} check(s) failed, logs in ${s.logFile}` : 'chaos test passed');
process.exit(bad ? 1 : 0);
