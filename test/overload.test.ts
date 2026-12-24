import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startStack } from './harness.ts';

const s = await startStack({ basePort: 18300, dbName: 'blinkut_test_overload', redisDb: 5, env: { GATEWAY_WORKERS: '1', RESERVE_MAX_INFLIGHT: '20' } });
after(() => s.stop());

test('a busy gateway refuses reservations at once, frees its slots, and keeps the catalogue up', async () => {
  const users = await s.setup('S1', 'busy', 1000, 300);
  const [rs, browse] = await Promise.all([
    Promise.all(users.map((u) => s.reserve(u.token, 'S1', 'busy'))),
    Promise.all(Array.from({ length: 50 }, () => s.call('GET', '/api/stores/S1/products'))),
  ]);
  const refused = rs.filter((r) => r.status === 429);
  assert.ok(refused.length > 0, 'some are refused');
  assert.ok(refused.every((r) => r.body.error === 'overloaded' && Number(r.headers.get('retry-after')) >= 1));
  assert.ok(rs.every((r) => [201, 429].includes(r.status)));
  assert.ok(browse.every((r) => r.status === 200), 'browsing is never refused');
  // If a slot leaked, 40 reservations one after another would run out of the 20.
  for (let i = 0; i < 40; i++) assert.equal((await s.reserve(users[i].token, 'S1', 'busy')).status, 201);
});
