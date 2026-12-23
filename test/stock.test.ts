import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { type Stack, startStack, tally, until, wait } from './harness.ts';

let s: Stack;
before(async () => {
  s = await startStack({ basePort: 18080, dbName: 'blinkut_test_stock', redisDb: 1, env: { RESERVATION_TTL_MS: '6000' } });
});
after(() => s?.stop());

test('1,500 concurrent buyers for 100 units: exactly 100 win', async () => {
  const users = await s.setup('S1', 'hot', 100, 1500);
  const rs = await Promise.all(users.map((u) => s.reserve(u.token, 'S1', 'hot')));
  assert.deepEqual(tally(rs), { 201: 100, 409: 1400 });
  assert.equal(new Set(rs.filter((r) => r.status === 201).map((r) => r.body.reservation_id)).size, 100);
  const a = await s.audit('S1', 'hot');
  assert.equal(a.oversold_units, 0);
  assert.equal(a.inventory.available, 0);
  assert.ok(a.inventory.counters_match);
});

test('mixed quantities never exceed stock', async () => {
  const users = await s.setup('S1', 'mixed', 97, 300);
  const rs = await Promise.all(users.map((u, i) => s.reserve(u.token, 'S1', 'mixed', 1 + (i % 5))));
  const units = rs.filter((r) => r.status === 201).reduce((n, r) => n + r.body.qty, 0);
  assert.equal(units, 97);
  assert.equal((await s.audit('S1', 'mixed')).inventory.reserved, 97);
});

test('reserve with an Idempotency-Key holds stock once', async () => {
  const [u] = await s.setup('S1', 'idem', 10);
  const rs = await Promise.all(Array.from({ length: 20 }, () => s.reserve(u.token, 'S1', 'idem', 2, {}, { 'idempotency-key': 'k' })));
  assert.equal(new Set(rs.map((r) => r.body.reservation_id)).size, 1);
  assert.equal((await s.audit('S1', 'idem')).inventory.reserved, 2);
  assert.equal((await s.reserve(u.token, 'S1', 'idem', 3, {}, { 'idempotency-key': 'k' })).status, 422);
});

test('an unpaid hold expires, returns to stock, and cannot be checked out', async () => {
  const [a, b] = await s.setup('S1', 'ttl', 1, 2);
  const r = await s.reserve(a.token, 'S1', 'ttl');
  assert.equal((await s.reserve(b.token, 'S1', 'ttl')).status, 409);
  const again = await until(async () => { const x = await s.reserve(b.token, 'S1', 'ttl'); return x.status === 201 && x; }, 10_000, 'the hold to expire');
  assert.equal(again.status, 201);
  assert.equal((await s.checkout(a.token, r.body.reservation_id, 'late')).status, 410);
});

test('a customer can drop a hold, once', async () => {
  const [u] = await s.setup('S1', 'drop', 1);
  const r = await s.reserve(u.token, 'S1', 'drop');
  const path = `/api/cart/reservations/${r.body.reservation_id}`;
  assert.equal((await s.call('DELETE', path, { token: u.token })).status, 204);
  assert.equal((await s.call('DELETE', path, { token: u.token })).status, 409);
  assert.equal((await s.audit('S1', 'drop')).inventory.available, 1);
});

test('confirming after the hold lapsed: resold stock means refund, free stock is taken back', async () => {
  const [u] = await s.setup('S1', 'lapsed', 2);
  const settle = async (stockLeft: boolean) => {
    const id = randomUUID(), order = randomUUID();
    await s.db.query(`INSERT INTO inventory.reservations (id, store_id, product_id, user_id, qty, price_paise, state, order_id, expires_at) VALUES ($1,'S1','lapsed','x',1,1,'EXPIRED',$2,now())`, [id, order]);
    if (!stockLeft) assert.equal((await s.reserve(u.token, 'S1', 'lapsed', 1)).status, 201);
    return (await s.db.query(`SELECT outcome FROM inventory.settle_batch('S1','lapsed',ARRAY[$1::uuid],ARRAY[$2::uuid],ARRAY['confirm'],ARRAY['t'])`, [id, order])).rows[0].outcome;
  };
  assert.equal(await settle(true), 'confirmed_late');
  assert.equal(await settle(false), 'rejected');
  assert.equal((await s.audit('S1', 'lapsed')).oversold_units, 0);
});

test('the database itself refuses an oversell', async () => {
  await s.setup('S1', 'check', 1);
  await assert.rejects(s.db.query(`UPDATE inventory.stock SET sold = 2 WHERE store_id = 'S1' AND product_id = 'check'`), /no_oversell/);
});

test('sold out here, fulfilled by the nearest store that has it', async () => {
  const [u] = await s.setup('store-001', 'prod-01', 0);
  assert.equal((await s.reserve(u.token, 'store-001', 'prod-01')).status, 409);
  const r = await s.reserve(u.token, 'store-001', 'prod-01', 1, { allow_nearby: true });
  assert.equal(r.status, 201);
  assert.equal(r.body.fulfilled_from_nearby, true);
  assert.ok(r.body.distance_km < 25);
});

test('waiting room: FIFO, places are kept, people who leave do not block it', async () => {
  process.env.ADMIT_RATE_PER_S = '10';
  process.env.ADMIT_BURST = '2';
  const { Admission } = await import('../src/services/gateway/admission.ts');
  const r = new Redis(`${process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379'}/1`);
  after(() => r.disconnect());
  const a = new Admission(r);
  const places = [];
  for (const u of ['a', 'b', 'c', 'd', 'e']) places.push(await a.enter('W', 'x', u));
  assert.deepEqual(places.map((p) => p.admitted), [true, true, false, false, false]);
  assert.deepEqual(places.slice(2).map((p) => p.position), [1, 2, 3]);
  assert.equal((await a.enter('W', 'x', 'e')).position, 3, 'polling again does not lose the place');
  await wait(130); // about one admission of capacity: only the head may use it
  assert.equal((await a.enter('W', 'x', 'd')).admitted, false);
  assert.equal((await a.enter('W', 'x', 'c')).admitted, true);
  await wait(250); // d never returns, yet e gets in once there is room for both
  assert.equal((await a.enter('W', 'x', 'e')).admitted, true);
});

test('one account cannot flood: 429 with Retry-After', async () => {
  const [u] = await s.setup('S1', 'flood', 1000);
  const rs = await Promise.all(Array.from({ length: 200 }, () => s.reserve(u.token, 'S1', 'flood')));
  const limited = rs.filter((r) => r.status === 429);
  assert.ok(limited.length >= 50);
  assert.ok(limited.every((r) => Number(r.headers.get('retry-after')) >= 1));
});

