import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { type Stack, startStack, until, wait } from './harness.ts';

let s: Stack;
before(async () => {
  s = await startStack({ basePort: 18280, dbName: 'blinkut_test_events', redisDb: 3, env: { RESERVATION_TTL_MS: '30000', PAYMENT_TIMEOUT_MS: '8000', UPSTREAM_TIMEOUT_MS: '2000' } });
});
after(() => s?.stop());

test('replaying every event changes nothing', async () => {
  const [u] = await s.setup('S1', 'replay', 5);
  const r = await s.reserve(u.token, 'S1', 'replay', 2);
  const o = (await s.checkout(u.token, r.body.reservation_id, 'k')).body;
  await s.waitOrder(u.token, o.id, 'CONFIRMED');
  const snap = async () => JSON.stringify([
    (await s.db.query('SELECT store_id, product_id, reserved, sold FROM inventory.stock ORDER BY 1, 2')).rows,
    (await s.db.query('SELECT id, status, refund_status FROM checkout.orders ORDER BY 1')).rows,
    (await s.db.query('SELECT order_id, charge_id, refunded_at FROM payment.charges ORDER BY 1')).rows,
    (await s.db.query('SELECT order_id, kind FROM notification.sent ORDER BY 1, 2')).rows,
    (await s.db.query('SELECT store_id, product_id, available, version FROM catalog.stock_view ORDER BY 1, 2')).rows,
  ]);
  await wait(1000);
  const before = await snap();
  for (const topic of ['checkout.events', 'inventory.events', 'payment.events'])
    for (let p = 0; p < 4; p++) for (const [, f] of await s.redis.xrange(`${topic}:${p}`, '-', '+', 'COUNT', 500)) await s.redis.xadd(`${topic}:${p}`, '*', 'e', f[1]);
  await wait(3000);
  assert.equal(await snap(), before);
});

test('the read model follows within seconds and can be rebuilt from events', async () => {
  const [u] = await s.setup('S1', 'view', 9);
  await s.reserve(u.token, 'S1', 'view', 4);
  const seen = async () => (await s.call('GET', '/api/stores/S1/products')).body.products.find((p: any) => p.product_id === 'view')?.available;
  await until(async () => (await seen()) === 5, 2000, 'the catalogue to show 5');
  await s.db.query(`UPDATE catalog.stock_view SET available = 777, version = 999999`);
  const r = await s.call('POST', '/api/eval/rebuild-read-model', { headers: { 'x-admin-token': 'dev-admin-token-change-me' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const diff = await s.db.query(`SELECT count(*)::int n FROM inventory.stock i FULL JOIN catalog.stock_view c USING (store_id, product_id) WHERE c.available IS DISTINCT FROM i.total - i.reserved - i.sold`);
  assert.equal(diff.rows[0].n, 0);
  await until(async () => (await seen()) !== 777, 2000, 'the cache to be invalidated');
});

test('a poison event goes to the dead-letter queue and does not block the ones behind it', async () => {
  const [u] = await s.setup('S1', 'poison', 1);
  for (let p = 0; p < 4; p++) await s.redis.xadd(`checkout.events:${p}`, '*', 'e', '{"id":"broken"}');
  const r = await s.reserve(u.token, 'S1', 'poison');
  const o = (await s.checkout(u.token, r.body.reservation_id, 'k')).body;
  await s.waitOrder(u.token, o.id, 'CONFIRMED');
  assert.equal(await s.redis.xlen('dlq.inventory'), 4);
});

test('broken events in the stream do not stop a rebuild', async () => {
  await s.setup('S1', 'rebuild', 3);
  await s.redis.xadd('inventory.events:0', '*', 'e', '{"id":"broken","type":"inventory.stock.changed"}');
  await s.redis.xadd('inventory.events:0', '*', 'e', 'not json');
  const r = await s.call('POST', '/api/eval/rebuild-read-model', { headers: { 'x-admin-token': 'dev-admin-token-change-me' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.events_skipped, 2);
  const diff = await s.db.query(`SELECT count(*)::int n FROM inventory.stock i FULL JOIN catalog.stock_view c USING (store_id, product_id) WHERE c.available IS DISTINCT FROM i.total - i.reserved - i.sold`);
  assert.equal(diff.rows[0].n, 0);
});

test('slow inventory: the catalogue stays fast, checkout degrades, the copilot finds the cause', async () => {
  const [u] = await s.setup('S1', 'slow', 50);
  const r = await s.reserve(u.token, 'S1', 'slow');
  const chaos = (latency_ms: number) => s.call('POST', '/api/eval/chaos', { body: { service: 'inventory', latency_ms }, headers: { 'x-admin-token': 'dev-admin-token-change-me' } });
  await chaos(4000);
  await wait(1200);
  const [slow, order] = await Promise.all([s.reserve(u.token, 'S1', 'slow'), s.checkout(u.token, r.body.reservation_id, 'k')]);
  assert.equal(slow.status, 503);
  assert.ok(slow.headers.get('retry-after'));
  assert.equal(order.status, 201, 'the order is accepted and finishes later');
  assert.equal(order.body.status, 'PENDING');
  const t = Date.now();
  for (let i = 0; i < 20; i++) assert.equal((await s.call('GET', '/api/stores/S1/products')).status, 200);
  assert.ok(Date.now() - t < 1000);
  await wait(6000); // let the ops service scrape it
  await chaos(0);
  await s.waitOrder(u.token, order.body.id, 'CONFIRMED', 20_000);
  const a = await s.call('POST', '/ops/api/ask', { body: { question: 'why did reserve errors spike in the last 2 minutes?' } });
  assert.match(a.body.answer, /inventory/);
  assert.ok(a.body.findings.some((f: any) => /too slow|fault drill/.test(f.cause)));
  await until(async () => {
    const steps = (await s.call('GET', `/ops/api/trace/${order.body.id}`)).body.steps;
    return new Set(steps.map((x: any) => x.service)).size >= 4;
  }, 5000, 'one id to link the logs of at least four services');
});

test('MCP server lists and runs tools', async () => {
  const rpc = (method: string, params?: object) => s.call('POST', '/ops/mcp', { body: { jsonrpc: '2.0', id: 1, method, params } });
  assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).body.result.serverInfo.name, 'blinkut-ops');
  assert.equal((await rpc('tools/list')).body.result.tools.length, 5);
  assert.match((await rpc('tools/call', { name: 'investigate', arguments: { question: 'last 5 minutes checkout' } })).body.result.content[0].text, /checkout handled/);
  assert.equal((await s.call('POST', '/ops/mcp', { body: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status, 202);
});
