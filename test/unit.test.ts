import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signToken, signWebhook, verifyToken, verifyWebhook } from '../src/lib/auth.ts';
import { eventTypes, validateEvent } from '../src/lib/events.ts';
import { parsePayment } from '../src/services/checkout/webhook.ts';
import { parseWindow } from '../src/services/ops/analyse.ts';
import { parseMetrics, quantile } from '../src/services/ops/collect.ts';

test('webhook signature follows t=<unix>,v1=<hex hmac of "<t>.<body>">', () => {
  const raw = Buffer.from('{"a": 1}');
  assert.equal(verifyWebhook(raw, signWebhook(raw)), 'ok');
  assert.equal(verifyWebhook(Buffer.from('{"a":1}'), signWebhook(raw)), 'mismatch', 'the signature covers exact bytes');
  assert.equal(verifyWebhook(raw, signWebhook(raw, undefined, 'other')), 'mismatch');
  assert.equal(verifyWebhook(raw, signWebhook(raw, Math.floor(Date.now() / 1000) - 3600)), 'expired');
  assert.equal(verifyWebhook(raw, undefined), 'missing');
  assert.equal(verifyWebhook(raw, 'v1=zz'), 'malformed');
});

test('tokens: round trip, tampering, expiry, alg none', () => {
  const t = signToken('u1');
  assert.equal(verifyToken(t), 'u1');
  assert.equal(verifyToken(t.slice(0, -3) + 'abc'), null);
  assert.equal(verifyToken(signToken('u1', -1)), null);
  const none = Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url');
  assert.equal(verifyToken(`${none}.${t.split('.')[1]}.`), null);
});

test('payment payloads: ours, flat ones, and ambiguous ones', () => {
  const id = '469816f4-ad2e-446b-88fd-84ecac9dc08c';
  const p = (o: unknown) => parsePayment(Buffer.from(JSON.stringify(o)));
  assert.deepEqual(p({ id: 'e1', type: 'payment.succeeded', data: { order_id: id } }), { eventId: 'e1', orderId: id, outcome: 'succeeded' });
  assert.equal(p({ order_id: id, status: 'success' })?.outcome, 'succeeded');
  assert.equal(p({ order_id: id, status: 'failed' })?.outcome, 'failed');
  assert.equal(p({ order_id: id, status: 'unsuccessful' }), null);
  assert.equal(p({ order_id: id, status: 'pending' }), null);
  assert.equal(p({ order_id: 'nope', status: 'paid' }), null);
  assert.equal(p(null), null);
});

test('events are checked against their contract', () => {
  assert.equal(eventTypes.length, 10);
  const e = { id: crypto.randomUUID(), type: 'payment.refund.completed', source: 'payment', key: 's:p', occurred_at: new Date().toISOString(), correlation_id: null, data: { order_id: crypto.randomUUID(), charge_id: crypto.randomUUID(), amount_paise: 5 } };
  assert.equal(validateEvent(e), null);
  assert.match(validateEvent({ ...e, data: { order_id: 'x' } })!, /charge_id/);
  assert.match(validateEvent({ ...e, type: 'nope' })!, /unknown event type/);
});

test('copilot reads times in the configured zone', () => {
  const now = new Date('2026-12-23T16:00:00Z'); // 21:30 IST
  assert.equal(parseWindow('why did checkout errors spike at 20:03?', now).from.toISOString(), '2026-12-23T14:32:00.000Z');
  assert.equal(parseWindow('errors at 8:03 pm', now).from.toISOString(), '2026-12-23T14:32:00.000Z');
  assert.equal(parseWindow('errors at 23:00', now).from.toISOString(), '2026-12-22T17:29:00.000Z', 'a future time means yesterday');
  assert.equal(parseWindow('last 10 minutes', now).from.toISOString(), '2026-12-23T15:50:00.000Z');
});

test('metrics parsing and quantiles', () => {
  assert.deepEqual(parseMetrics('# HELP x\nx{a="1",b="q\\"z"} 3\ny 4.5'), [{ name: 'x', labels: { a: '1', b: 'q\\"z' }, value: 3 }, { name: 'y', labels: {}, value: 4.5 }]);
  assert.equal(quantile(0.5, [[0.1, 50], [0.2, 100], [Infinity, 100]]), 0.1);
  assert.equal(quantile(0.75, [[0.1, 50], [0.2, 100], [Infinity, 100]])!.toFixed(3), '0.150');
  assert.equal(quantile(0.95, []), null);
});
