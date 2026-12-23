// k6 load test: one hot product at one store while other customers browse.
//   k6 run load/flash-sale.js                                             local, 3,000 rps peak
//   k6 run -e BASE_URL=https://<deployment> -e PEAK_RPS=300 load/flash-sale.js     smaller re-run
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Gauge, Rate, Trend } from 'k6/metrics';
import exec from 'k6/execution';

const BASE = __ENV.BASE_URL || 'http://127.0.0.1:8080';
const PEAK = Number(__ENV.PEAK_RPS || 3000);
const HOLD = Number(__ENV.HOLD_S || 25);
const STOCK = Number(__ENV.STOCK || 500);
// k6 hands every virtual user its own copy of the setup data. Thousands of tokens would cost gigabytes and
// slow the generator (and so the measured latency), so a few hundred accounts share the load.
const USERS = Number(__ENV.USERS || 400);
const STORE = __ENV.STORE_ID || 'store-001';
const RESERVE = Math.ceil(PEAK * 0.6), BROWSE = Math.ceil(PEAK * 0.4);

// 409 is sold out and 429 is load shedding. Both are correct answers in a flash sale, so only other failures count as errors.
http.setResponseCallback(http.expectedStatuses(200, 201, 409, 429));

const errors = new Rate('unexpected_responses');
const reserved = new Counter('reservations_won'), soldOut = new Counter('sold_out'), shed = new Counter('asked_to_retry');
const confirmed = new Counter('orders_confirmed'), failedOrders = new Counter('orders_failed'), unfinished = new Counter('orders_unfinished');
const tReserve = new Trend('reserve_ms', true), tBrowse = new Trend('browse_ms', true), tCheckout = new Trend('checkout_ms', true), tConfirm = new Trend('checkout_to_confirmed_ms', true);
const oversold = new Gauge('oversold_units'), sold = new Gauge('sold_units');

// A winner keeps its virtual user busy until the order is final, so buyers need one spare user per unit of stock.
const ramp = (rate, extra = 0) => ({
  executor: 'ramping-arrival-rate', startRate: Math.ceil(rate / 10), timeUnit: '1s',
  preAllocatedVUs: Math.ceil(rate / 3) + 50 + extra, maxVUs: rate + 100 + extra,
  stages: [{ duration: '5s', target: rate }, { duration: `${HOLD}s`, target: rate }, { duration: '3s', target: 0 }], gracefulStop: '20s',
});
export const options = {
  scenarios: { buyers: { ...ramp(RESERVE, Math.min(STOCK * 1.1, RESERVE * 10)), exec: 'buy' }, browsers: { ...ramp(BROWSE), exec: 'browse' } },
  thresholds: { oversold_units: ['value==0'], unexpected_responses: ['rate<0.01'], sold_units: ['value>0'], reserve_ms: ['p(95)<500'], browse_ms: ['p(95)<300'] },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'], setupTimeout: '60s', teardownTimeout: '90s',
};

const json = { 'content-type': 'application/json' };

export function setup() {
  const PRODUCT = `flash-${Date.now()}`; // made here because k6 runs the top of the file once per virtual user
  const r = http.post(`${BASE}/api/eval/setup`, JSON.stringify({ store_id: STORE, product_id: PRODUCT, stock: STOCK, users: USERS }), { headers: json, timeout: '60s' });
  if (r.status !== 200) throw new Error(`setup failed: ${r.status} ${r.body}`);
  return { product: PRODUCT, tokens: r.json('users').map((u) => u.token) };
}

export function browse() {
  const r = http.get(`${BASE}/api/stores/${STORE}/products`, { tags: { name: 'browse' } });
  tBrowse.add(r.timings.duration);
  errors.add(![200, 201, 409, 429].includes(r.status));
  check(r, { 'catalogue is up': (x) => x.status === 200 });
}

export function buy(data) {
  const token = data.tokens[exec.scenario.iterationInTest % data.tokens.length];
  const headers = { ...json, authorization: `Bearer ${token}` };
  const r = http.post(`${BASE}/api/cart/reserve`, JSON.stringify({ store_id: STORE, product_id: data.product, qty: 1 }), { headers, tags: { name: 'reserve' } });
  tReserve.add(r.timings.duration);
  errors.add(![200, 201, 409, 429].includes(r.status));
  if (r.status === 409) return soldOut.add(1);
  if (r.status === 429) return shed.add(1);
  if (r.status !== 201) return;
  reserved.add(1);

  const id = r.json('reservation_id'), t0 = Date.now();
  let o;
  for (let i = 0; i < 4; i++) { // same key on every retry, so a retry can never buy twice
    o = http.post(`${BASE}/api/checkout`, JSON.stringify({ reservation_id: id }), { headers: { ...headers, 'idempotency-key': id }, tags: { name: 'checkout' } });
    tCheckout.add(o.timings.duration);
    errors.add(![200, 201, 409, 429].includes(o.status));
    if (o.status === 200 || o.status === 201) break;
    sleep(Number(o.headers['Retry-After'] || 1));
  }
  if (o.status >= 300 || o.status === 0) return unfinished.add(1);
  for (let i = 0; i < 15; i++) {
    sleep(1);
    const s = http.get(`${BASE}/api/orders/${o.json('id')}`, { headers, tags: { name: 'order status' } });
    errors.add(![200, 201, 409, 429].includes(s.status));
    const status = s.status === 200 && s.json('status');
    if (status === 'CONFIRMED') { tConfirm.add(Date.now() - t0); return confirmed.add(1); }
    if (status === 'FAILED') return failedOrders.add(1);
  }
  unfinished.add(1);
}

export function teardown(data) {
  let a;
  for (let i = 0; i < 20; i++) { // let the last payments settle
    a = http.get(`${BASE}/api/eval/audit?store_id=${STORE}&product_id=${data.product}`).json();
    if ((a.orders.find((o) => o.status === 'PENDING' || o.status === 'PAID') || { orders: 0 }).orders === 0) break;
    sleep(1);
  }
  oversold.add(a.oversold_units);
  sold.add(a.inventory.confirmed_units);
  console.log(`audit: ${JSON.stringify(a)}`);
}

export function handleSummary(d) {
  const m = d.metrics, v = (n, k) => (m[n] ? m[n].values[k] : 0), ms = (n) => `${v(n, 'med').toFixed(1)} | ${v(n, 'p(95)').toFixed(1)} | ${v(n, 'p(99)').toFixed(1)}`;
  const active = HOLD + 8;
  const text = `# Load test result

Target: ${BASE}, ${new Date().toISOString()}
Shape: ${RESERVE} reserve/s and ${BROWSE} browse/s held for ${HOLD} s, ${USERS} users, ${STOCK} units of one product at one store

| Measure | Value |
|---|---|
| Requests | ${v('http_reqs', 'count')} |
| Average requests per second over the ${active} s run | ${Math.round(v('http_reqs', 'count') / active)} |
| Error rate (anything but 200, 201, 409, 429) | ${(v('unexpected_responses', 'rate') * 100).toFixed(3)}% |
| **Oversold units** | **${v('oversold_units', 'value')}** |
| Units in stock / won / confirmed sold | ${STOCK} / ${v('reservations_won', 'count')} / ${v('sold_units', 'value')} |
| Sold out (409) | ${v('sold_out', 'count')} |
| Asked to retry (429) | ${v('asked_to_retry', 'count')} |
| Orders confirmed / failed payment / unfinished | ${v('orders_confirmed', 'count')} / ${v('orders_failed', 'count')} / ${v('orders_unfinished', 'count')} |
| Iterations k6 could not start in time | ${v('dropped_iterations', 'count')} |

| Latency (ms) | median | p95 | p99 |
|---|---|---|---|
| Reserve | ${ms('reserve_ms')} |
| Browse | ${ms('browse_ms')} |
| Checkout | ${ms('checkout_ms')} |
| Checkout to confirmed | ${ms('checkout_to_confirmed_ms')} |
`;
  return { stdout: text, [__ENV.OUT || 'load/results/latest.md']: text };
}
