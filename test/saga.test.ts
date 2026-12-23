import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { signWebhook } from '../src/lib/auth.ts';
import { type Stack, startStack, tally, until } from './harness.ts';

let s: Stack;
before(async () => {
  s = await startStack({ basePort: 18180, dbName: 'blinkut_test_saga', redisDb: 2, env: { PAYMENT_TIMEOUT_MS: '3000' } });
});
after(() => s?.stop());

const webhook = (body: object, headers?: Record<string, string>) => {
  const raw = JSON.stringify(body);
  return s.call('POST', '/api/payments/webhook', { raw, headers: headers ?? { 'x-signature': signWebhook(raw) } });
};

test('20 parallel checkouts with one key make one order, one charge, one sale', async () => {
  const [u] = await s.setup('S1', 'once', 5);
  const r = await s.reserve(u.token, 'S1', 'once', 2);
  const rs = await Promise.all(Array.from({ length: 20 }, () => s.checkout(u.token, r.body.reservation_id, 'k1')));
  assert.equal(new Set(rs.map((x) => x.body.id)).size, 1);
  assert.deepEqual(tally(rs), { 200: 19, 201: 1 });
  const id = rs[0].body.id;
  await s.waitOrder(u.token, id, 'CONFIRMED');
  const again = await s.checkout(u.token, r.body.reservation_id, 'k1');
  assert.equal(again.body.id, id);
  assert.equal(again.headers.get('idempotent-replayed'), 'true');
  assert.equal((await s.db.query('SELECT count(*)::int n FROM payment.charges WHERE order_id = $1', [id])).rows[0].n, 1);
  assert.equal((await s.audit('S1', 'once')).inventory.sold, 2);
});

test('one reservation cannot become two orders', async () => {
  const [u] = await s.setup('S1', 'two', 5);
  const r = await s.reserve(u.token, 'S1', 'two');
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => s.checkout(u.token, r.body.reservation_id, `k${i}`)));
  assert.deepEqual(tally(rs), { 201: 1, 409: 9 });
  const loser = rs.findIndex((x) => x.status === 409);
  assert.equal((await s.checkout(u.token, r.body.reservation_id, `k${loser}`)).status, 409, 'a retried key gets the same answer');
});

test('auth, ownership and validation', async () => {
  const [a, b] = await s.setup('S1', 'auth', 5, 2);
  assert.equal((await s.call('POST', '/api/cart/reserve', { body: { store_id: 'S1', product_id: 'auth', qty: 1 } })).status, 401);
  for (const qty of [0, -1, 1.5, 'x', 1e9]) assert.equal((await s.reserve(a.token, 'S1', 'auth', qty as number)).status, 400, `qty ${qty}`);
  assert.equal((await s.reserve(a.token, 'S1', 'missing')).status, 404);
  const r = await s.reserve(a.token, 'S1', 'auth');
  assert.equal((await s.checkout(b.token, r.body.reservation_id, 'steal')).status, 404);
  assert.equal((await s.call('POST', '/api/checkout', { token: a.token, body: { reservation_id: r.body.reservation_id } })).status, 400);
  const o = await s.checkout(a.token, r.body.reservation_id, 'mine');
  assert.equal(o.status, 201);
  assert.equal((await s.call('GET', `/api/orders/${o.body.id}`, { token: b.token })).status, 404);
  assert.equal((await s.checkout(a.token, randomUUID(), 'mine')).status, 422);
  assert.equal((await s.call('POST', '/api/eval/chaos', { body: { service: 'inventory' } })).status, 403);
  assert.equal((await fetch('http://127.0.0.1:18182/internal/admin/audit?store_id=S1&product_id=auth')).status, 401);
});

test('declined payment fails the order and releases the stock', async () => {
  const [u] = await s.setup('S1', 'decline', 3);
  const r = await s.reserve(u.token, 'S1', 'decline', 3);
  const o = await s.checkout(u.token, r.body.reservation_id, 'k', 'pm_fail');
  const f = await s.waitOrder(u.token, o.body.id, 'FAILED');
  assert.equal(f.failure_reason, 'payment_declined');
  await until(async () => (await s.audit('S1', 'decline')).inventory.available === 3, 5000, 'stock to come back');
});

test('payment timeout releases stock, and a late success is refunded instead of confirmed', async () => {
  const [u] = await s.setup('S1', 'late', 1);
  const r = await s.reserve(u.token, 'S1', 'late');
  const o = await s.checkout(u.token, r.body.reservation_id, 'k', 'pm_timeout');
  assert.equal((await s.waitOrder(u.token, o.body.id, 'FAILED')).failure_reason, 'payment_timeout');
  await until(async () => (await s.audit('S1', 'late')).inventory.available === 1, 5000, 'stock to come back');
  const done = await until(async () => { const x = (await s.call('GET', `/api/orders/${o.body.id}`, { token: u.token })).body; return x.refund_status === 'COMPLETED' && x; }, 20_000, 'the refund');
  assert.equal(done.status, 'FAILED');
  assert.equal((await s.audit('S1', 'late')).inventory.sold, 0);
});

test('webhooks: signature enforced, duplicates and contradictions ignored', async () => {
  const [u] = await s.setup('S1', 'hook', 2);
  const r = await s.reserve(u.token, 'S1', 'hook');
  const o = (await s.checkout(u.token, r.body.reservation_id, 'k', 'pm_timeout')).body;
  const ok = { id: 'evt-1', type: 'payment.succeeded', data: { order_id: o.id } };
  assert.equal((await webhook(ok, {})).status, 401);
  assert.equal((await webhook(ok, { 'x-signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` })).status, 401);
  assert.equal((await webhook({ hello: 1 })).status, 422);
  const rs = await Promise.all(Array.from({ length: 10 }, () => webhook(ok)));
  assert.deepEqual(tally(rs), { 200: 10 });
  assert.equal(rs.filter((x) => x.body.result === 'paid').length, 1);
  await s.waitOrder(u.token, o.id, 'CONFIRMED');
  assert.equal((await webhook({ id: 'evt-2', type: 'payment.failed', data: { order_id: o.id } })).body.result, 'ignored');
  assert.equal((await webhook({ id: 'evt-3', type: 'payment.succeeded', data: { order_id: o.id } })).body.result, 'ignored');
  assert.equal((await s.audit('S1', 'hook')).inventory.sold, 1);
});

test('restock suggestions follow sales velocity', async () => {
  const r = await s.call('GET', '/api/restock-suggestions?window_min=5&store_id=S1');
  const x = r.body.suggestions.find((y: any) => y.product_id === 'once');
  assert.equal(x.sold_units, 2);
  assert.ok(x.suggested_restock > 0);
});

