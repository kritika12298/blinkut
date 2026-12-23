/**
 * Checks a running deployment through its public API, the way an evaluator would.
 *   node scripts/smoke.ts https://your-app
 * Needs EVAL_MODE=true there. It only touches its own product. WEBHOOK_SECRET defaults to the brief's test secret.
 */
import { createHmac, randomUUID } from 'node:crypto';

const base = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const secret = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const store = 'smoke-store', product = `smoke-${Date.now()}`;
let failures = 0;
const check = (ok: unknown, what: string, detail?: unknown) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${ok ? '' : `  ${JSON.stringify(detail)}`}`);
  if (!ok) failures++;
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(method: string, path: string, o: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) {
  const body = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
  const res = await fetch(base + path, {
    method, body, signal: AbortSignal.timeout(20_000),
    headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...(o.token && { authorization: `Bearer ${o.token}` }), ...o.headers },
  });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* keep the text for the failure message */ }
  return { status: res.status, body: parsed, headers: res.headers };
}
const setup = async (p: string, stock: number, users: number) => {
  const r = await call('POST', '/api/eval/setup', { body: { store_id: store, product_id: p, stock, users } });
  if (r.status !== 200) throw new Error(`setup failed (is EVAL_MODE on?): ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.users as { id: string; token: string }[];
};
const reserve = (token: string, p: string) => call('POST', '/api/cart/reserve', { token, body: { store_id: store, product_id: p, qty: 1 } });
const checkout = (token: string, reservation_id: string, key: string, payment_method?: string) =>
  call('POST', '/api/checkout', { token, body: { reservation_id, payment_method }, headers: { 'idempotency-key': key } });
async function settled(token: string, id: string) {
  for (const end = Date.now() + 30_000; ; await wait(500)) {
    const status = (await call('GET', `/api/orders/${id}`, { token })).body.status;
    if (status === 'CONFIRMED' || status === 'FAILED' || Date.now() > end) return status;
  }
}

const users = await setup(product, 50, 300);
check(users.length === 300 && users.every((u) => u.id && u.token), 'setup returns 300 users with id and token');
check((await call('POST', '/api/cart/reserve', { body: { store_id: store, product_id: product, qty: 1 } })).status === 401, 'no token is refused');

const tries = await Promise.all(users.map(async (u) => {
  for (;;) {
    const r = await reserve(u.token, product);
    if (r.status !== 429) return { u, r };
    await wait(Number(r.headers.get('retry-after') ?? 1) * 1000);
  }
}));
const won = tries.filter((t) => t.r.body.reservation_id);
check(won.length === 50 && tries.every((t) => [201, 409].includes(t.r.status)), '300 buyers for 50 units: exactly 50 win, the rest get 409', { won: won.length });

const [first, ...rest] = won.slice(0, 11);
const key = randomUUID();
const twice = await Promise.all([0, 1].map(() => checkout(first.u.token, first.r.body.reservation_id, key, 'pm_ok')));
check(twice[0].body.id && twice[0].body.id === twice[1].body.id, 'the same Idempotency-Key gives the same order', twice.map((t) => t.body));
check((await settled(first.u.token, twice[0].body.id)) === 'CONFIRMED', 'the paid order becomes CONFIRMED');
const ends = await Promise.all(rest.map(async ({ u, r }) => settled(u.token, (await checkout(u.token, r.body.reservation_id, randomUUID())).body.id)));
check(ends.every((s) => s === 'CONFIRMED' || s === 'FAILED'), `10 ordinary orders all finish (${ends.filter((s) => s === 'CONFIRMED').length} confirmed)`, ends);

const [hook] = await setup(`${product}-hook`, 1, 1);
const held = await reserve(hook.token, `${product}-hook`);
const order = await checkout(hook.token, held.body.reservation_id, randomUUID(), 'pm_timeout'); // the provider stays silent, so only our webhook can pay it
const raw = JSON.stringify({ order_id: order.body.id, status: 'succeeded' });
const t = Math.floor(Date.now() / 1000);
const sign = (s: string) => `t=${t},v1=${createHmac('sha256', s).update(`${t}.${raw}`).digest('hex')}`;
check((await call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sign('wrong') } })).status === 401, 'a webhook with a bad signature is refused');
check((await call('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': sign(secret) } })).status === 200, 'a correctly signed webhook is accepted');
check((await settled(hook.token, order.body.id)) === 'CONFIRMED', 'that webhook confirms the order');

const listed = async () => (await call('GET', `/api/stores/${store}/products`)).body.products?.some((p: any) => p.product_id === product);
let seen = false;
for (let i = 0; i < 20 && !(seen = await listed()); i++) await wait(250);
check(seen, 'the catalogue shows the product');
const audit = (await call('GET', `/api/eval/audit?store_id=${store}&product_id=${product}`)).body;
check(audit.oversold_units === 0, 'the audit counts 0 oversold units', audit);
const ask = await call('POST', '/ops/api/ask', { body: { question: 'why did checkout errors spike at 20:03?' } });
check(ask.status === 200, 'the ops copilot answers', ask);

console.log(failures ? `\n${failures} checks failed on ${base}` : `\nAll checks passed on ${base}`);
process.exit(failures ? 1 : 0);
