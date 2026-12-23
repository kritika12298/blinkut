import { config } from '../../lib/config.ts';
import type { Db } from '../../lib/db.ts';

/** Rule-based incident analysis. Works with no LLM, and is also a tool the LLM copilot can call. */

export const fmt = (d: Date | string | number) => new Intl.DateTimeFormat('en-GB', { timeZone: config.opsTz, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(d));

/** Minutes the configured zone is ahead of UTC at an instant. */
function offsetMin(at: Date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: config.opsTz, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(at).map((x) => [x.type, x.value]));
  return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

export interface Window { from: Date; to: Date; asked: 'time' | 'range' | 'default' }

/** "at 20:03", "8:03 pm", "last 10 minutes". A clock time means its most recent occurrence in OPS_TZ. */
export function parseWindow(q: string, now = new Date()): Window {
  const rel = /(?:last|past)\s+(\d+)?\s*(min|minute|hour|hr)/i.exec(q);
  if (rel) return { from: new Date(now.getTime() - Number(rel[1] ?? 1) * (/^h/i.test(rel[2]) ? 60 : 1) * 60_000), to: now, asked: 'range' };
  const t = /\b(\d{1,2})[:.](\d{2})(?::\d{2})?\s*(am|pm)?\b/i.exec(q);
  if (t && +t[1] < 24 && +t[2] < 60) {
    let h = +t[1];
    if (t[3]) h = (h % 12) + (/pm/i.test(t[3]) ? 12 : 0);
    const off = offsetMin(now) * 60_000;
    const local = new Date(now.getTime() + off);
    let at = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), h, +t[2]) - off;
    if (at > now.getTime()) at -= 24 * 3600_000;
    return { from: new Date(at - 60_000), to: new Date(Math.min(at + 120_000, now.getTime())), asked: 'time' };
  }
  return { from: new Date(now.getTime() - 15 * 60_000), to: now, asked: 'default' };
}

const TOPICS: [RegExp, string, string][] = [
  [/checkout|order|payment|pay\b/i, 'checkout', '/api/checkout'],
  [/reserv|cart|stock|inventory|sold/i, 'reserve', '/api/cart/reserve'],
  [/catalog|catalogue|browse|product/i, 'catalogue', '/api/stores/:storeId/products'],
  [/webhook/i, 'webhook', '/api/payments/webhook'],
];

export async function redSummary(db: Db, from: Date, to: Date) {
  const { rows } = await db.query(
    `SELECT route, sum(requests)::int AS requests, sum(errors)::int AS errors, sum(shed)::int AS shed, sum(conflicts)::int AS conflicts,
       round((sum(p95_ms * requests) / nullif(sum(requests), 0))::numeric, 1)::float AS p95_ms, round(max(p95_ms)::numeric, 1)::float AS worst_p95_ms
     FROM ops.red WHERE service = 'gateway' AND ts BETWEEN $1 AND $2 GROUP BY route ORDER BY requests DESC`,
    [from, to],
  );
  return rows.map((r) => ({ ...r, error_rate_pct: Math.round((r.errors / r.requests) * 10_000) / 100 }));
}

export async function signalSummary(db: Db, from: Date, to: Date) {
  const { rows } = await db.query(
    `SELECT service, name, sum(value)::float AS sum, max(value)::float AS max, min(value)::float AS min, min(ts) FILTER (WHERE value > 0) AS first_at
     FROM ops.signals WHERE ts BETWEEN $1 AND $2 GROUP BY 1, 2 ORDER BY 1, 2`,
    [from, to],
  );
  return rows as { service: string; name: string; sum: number; max: number; min: number; first_at: Date | null }[];
}

export async function topErrors(db: Db, from: Date, to: Date) {
  const { rows } = await db.query(
    `SELECT service, level, msg, coalesce(fields->>'error_code', fields->>'reason', fields->>'error') AS detail, count(*)::int AS count, min(ts) AS first_at, (array_agg(correlation_id) FILTER (WHERE correlation_id IS NOT NULL))[1] AS example_correlation_id
     FROM ops.logs WHERE ts BETWEEN $1 AND $2 AND level IN ('warn','error') GROUP BY 1,2,3,4 ORDER BY count DESC LIMIT 15`,
    [from, to],
  );
  return rows;
}

export async function worstMinutes(db: Db, route?: string) {
  const { rows } = await db.query(
    `SELECT date_trunc('minute', ts) AS minute, route, sum(errors)::int AS errors, sum(requests)::int AS requests FROM ops.red
     WHERE service = 'gateway' AND ts > now() - interval '24 hours' AND ($1::text IS NULL OR route = $1) GROUP BY 1, 2 HAVING sum(errors) > 0 ORDER BY errors DESC LIMIT 5`,
    [route ?? null],
  );
  return rows.map((r) => ({ ...r, at: fmt(r.minute).slice(0, 5) }));
}

interface Finding { cause: string; weight: number; evidence: string; action: string; first_at: Date | null }

export async function investigate(db: Db, question: string) {
  const w = parseWindow(question);
  const topic = TOPICS.find(([re]) => re.test(question)) ?? TOPICS[0];
  const [, label, route] = topic;

  // With no time given, look at the worst minute of the default window instead of diluting it.
  if (w.asked === 'default') {
    const { rows } = await db.query(
      `SELECT date_trunc('minute', ts) AS m FROM ops.red WHERE service = 'gateway' AND ts BETWEEN $1 AND $2 AND route = $3 GROUP BY 1 HAVING sum(errors) > 0 ORDER BY sum(errors) DESC LIMIT 1`,
      [w.from, w.to, route],
    );
    if (rows[0]) [w.from, w.to] = [new Date(rows[0].m.getTime() - 60_000), new Date(rows[0].m.getTime() + 120_000)];
  }
  const baseFrom = new Date(w.from.getTime() - 10 * 60_000);
  const [red, base, sig, sigBase, errors] = await Promise.all([redSummary(db, w.from, w.to), redSummary(db, baseFrom, w.from), signalSummary(db, w.from, w.to), signalSummary(db, baseFrom, w.from), topErrors(db, w.from, w.to)]);

  const span = `${fmt(w.from)} to ${fmt(w.to)} (${config.opsTz})`;
  if (!red.length && !sig.length) {
    const worst = await worstMinutes(db);
    return {
      answer: `I have no metrics for ${span}, so I cannot say what happened then.` + (worst.length ? ` The worst minutes on record in the last 24 hours are ${worst.map((x) => `${x.at} (${x.errors} errors on ${x.route})`).join(', ')}.` : ' No route has recorded a server error in the last 24 hours.'),
      window: span, findings: [], red: [], top_errors: [],
    };
  }

  const minutes = (w.to.getTime() - w.from.getTime()) / 60_000;
  const get = (re: RegExp, set = sig) => set.filter((s) => re.test(`${s.service}|${s.name}`));
  const sum = (re: RegExp, set = sig) => get(re, set).reduce((a, s) => a + s.sum, 0);
  /** How many times the usual per-minute rate. */
  const lift = (re: RegExp) => sum(re) / minutes / Math.max(0.2, sum(re, sigBase) / 10);
  const first = (re: RegExp) => get(re).reduce<Date | null>((a, s) => (s.first_at && (!a || s.first_at < a) ? s.first_at : a), null);
  const findings: Finding[] = [];
  const add = (cond: boolean, weight: number, cause: string, evidence: string, action: string, first_at: Date | null) => cond && findings.push({ cause, weight, evidence, action, first_at });

  for (const s of sig.filter((x) => x.name === 'up' && x.min === 0)) {
    const down = (await db.query(`SELECT min(ts) AS t, count(*)::int AS n FROM ops.signals WHERE service = $1 AND name = 'up' AND value = 0 AND ts BETWEEN $2 AND $3`, [s.service, w.from, w.to])).rows[0];
    add(true, 100, `The ${s.service} service was down`, `${s.service} failed ${down.n} health scrape(s), the first at ${fmt(down.t)}`, `Check why ${s.service} stopped (deploy, crash or out of memory) and run a second replica`, down.t);
  }
  for (const s of sig.filter((x) => x.name === 'restarted')) add(true, 60, `The ${s.service} service restarted`, `its process start time changed at ${fmt(s.first_at!)}`, `Read the ${s.service} logs just before the restart`, s.first_at);
  const faults = errors.filter((e) => e.msg === 'fault injected');
  for (const f of faults) add(true, 95, `A fault drill was running on ${f.service}`, `fault injection was switched on at ${fmt(f.first_at)}`, `Clear it with POST /api/eval/chaos {"service":"${f.service}"}`, f.first_at);
  for (const up of ['inventory', 'checkout', 'catalog', 'payment']) {
    const re = new RegExp(`upstream_error:${up}:`), n = sum(re), timeouts = sum(new RegExp(`upstream_error:${up}:timeout`));
    const slow = (await db.query(`SELECT round(max(p95_ms)::numeric)::int AS p95 FROM ops.red WHERE service = $1 AND ts BETWEEN $2 AND $3`, [up, w.from, w.to])).rows[0].p95;
    add(n > 0 && lift(re) > 1.5, 80 + Math.min(10, Math.log2(1 + n)), `${up} was ${timeouts > n / 2 ? 'too slow to answer' : 'refusing or failing calls'}`, `${n} failed calls to ${up} (${timeouts} timeouts${slow > 1000 ? `, its own p95 peaked at ${slow} ms` : ''})`, `Look at ${up}: database locks, CPU, and whether the circuit breaker opened`, first(re));
    const internal = (await db.query(`SELECT coalesce(sum(errors), 0)::int AS e, coalesce(sum(requests), 0)::int AS r, min(ts) FILTER (WHERE errors > 0) AS t FROM ops.red WHERE service = $1 AND ts BETWEEN $2 AND $3`, [up, w.from, w.to])).rows[0];
    add(internal.e > 0 && internal.e / internal.r > 0.01, 78, `${up} was returning server errors`, `${internal.e} of ${internal.r} requests handled by ${up} ended in 5xx`, `See the ${up} error logs below`, internal.t);
  }
  const declines = sum(/order:FAILED:payment_declined/), created = sum(/checkout\|order:PENDING/);
  add(declines > 2 && declines / Math.max(1, created) > 0.15, 70, 'The payment provider was declining more payments than usual', `${declines} of ${created} orders were declined (${Math.round((100 * declines) / Math.max(1, created))}%)`, 'Contact the provider or route payments to a second one', first(/order:FAILED:payment_declined/));
  const timeouts = sum(/order:FAILED:payment_timeout/);
  add(timeouts > 0, 72, 'Payment confirmations were not arriving in time', `${timeouts} orders timed out waiting for the payment webhook`, 'Check webhook delivery, and the payment consumer lag', first(/order:FAILED:payment_timeout/));
  const lost = sum(/order:FAILED:stock_lost/);
  add(lost > 0, 50, 'Some payments landed after their stock hold had lapsed', `${lost} orders were refunded because the stock was gone`, 'Raise the hold window or shorten the payment timeout', first(/order:FAILED:stock_lost/));
  const badSig = sum(/webhook:signature_/);
  add(badSig > 3 && lift(/webhook:signature_/) > 2, 55, 'Webhooks arrived with invalid signatures', `${badSig} deliveries were rejected`, 'Check that both sides use the same webhook secret and that clocks agree', first(/webhook:signature_/));
  const lag = Math.max(0, ...get(/consumer_lag$/).map((s) => s.max));
  add(lag > 2000, 45, 'Event consumers fell behind', `backlog peaked at ${lag} events (${get(/consumer_lag$/).sort((a, b) => b.max - a.max)[0]?.service})`, 'Confirmations and the catalogue will be late until it drains', first(/consumer_lag$/));
  const dead = sum(/events:.*:dead_lettered/);
  add(dead > 0, 65, 'Events could not be processed', `${dead} events went to a dead-letter queue`, 'Run npm run dlq -- list, fix the cause, then replay', first(/events:.*:dead_lettered/));
  for (const s of get(/event_loop_lag_ms$/)) add(s.max > 200, 40, `${s.service} was short of CPU`, `its event loop was blocked for up to ${Math.round(s.max)} ms`, `Give ${s.service} more CPU or replicas`, s.first_at);
  const shedN = sum(/shed:/);
  add(shedN > 0, 20, 'Traffic exceeded the admission limits, so some requests were asked to retry', get(/shed:/).map((s) => `${s.sum} by ${s.name.slice(5).replaceAll('_', ' ')}`).join(', '), 'This is spike protection working as designed, not an error', first(/shed:/));

  findings.sort((a, b) => b.weight - a.weight);
  const r = red.find((x) => x.route === route), b = base.find((x) => x.route === route);
  const failed = sum(/order:FAILED/);
  const head = r
    ? `From ${span}, ${label} handled ${r.requests} requests with ${r.errors} server errors (${r.error_rate_pct}%${b ? `, against ${b.error_rate_pct}% in the 10 minutes before` : ''}); p95 was ${r.p95_ms} ms${b?.p95_ms ? ` against ${b.p95_ms} ms` : ''}.`
    : `From ${span}, ${label} received no requests.`;
  const orders = label === 'checkout' && failed ? ` ${failed} orders failed.` : '';
  const real = findings.filter((f) => f.weight > 20);
  const cause = real.length
    ? ` Most likely cause: ${real[0].cause}. Evidence: ${real[0].evidence}.` + (real[1] ? ` Also seen: ${real.slice(1, 4).map((f) => `${f.cause.toLowerCase()} (${f.evidence})`).join('; ')}.` : '') + ` Next step: ${real[0].action}.`
    : r && r.errors === 0 && !failed
      ? ' There was no error spike in this window.' + (shedN ? ` ${shedN} requests were told to retry by spike protection, which is expected under load.` : '')
      : ' No single cause stands out in the metrics; the top log errors are listed.';
  return {
    answer: head + orders + cause, window: span,
    findings: findings.map(({ weight: _w, first_at, ...f }) => ({ ...f, first_seen: first_at ? fmt(first_at) : null })),
    red, top_errors: errors.map((e) => ({ ...e, first_at: fmt(e.first_at) })),
  };
}

export async function trace(db: Db, id: string) {
  const { rows } = await db.query(
    `SELECT ts, service, level, msg, correlation_id, order_id, fields FROM ops.logs
     WHERE correlation_id = $1 OR order_id = $1 OR correlation_id IN (SELECT correlation_id FROM ops.logs WHERE order_id = $1 AND correlation_id IS NOT NULL) ORDER BY ts, id LIMIT 200`,
    [id],
  );
  return rows.map((r) => ({ ...r, at: fmt(r.ts) }));
}

export async function searchLogs(db: Db, o: { from?: Date; to?: Date; service?: string; level?: string; contains?: string; limit?: number }) {
  const { rows } = await db.query(
    `SELECT ts, service, level, msg, correlation_id, order_id, fields FROM ops.logs
     WHERE ts BETWEEN $1 AND $2 AND ($3::text IS NULL OR service = $3) AND ($4::text IS NULL OR level = $4)
       AND ($5::text IS NULL OR strpos(lower(msg || ' ' || fields::text), lower($5)) > 0) ORDER BY ts DESC LIMIT $6`,
    [o.from ?? new Date(Date.now() - 3600_000), o.to ?? new Date(), o.service ?? null, o.level ?? null, o.contains ?? null, Math.min(Math.max(o.limit ?? 50, 1), 200)],
  );
  return rows.map((r) => ({ ...r, at: fmt(r.ts) }));
}
