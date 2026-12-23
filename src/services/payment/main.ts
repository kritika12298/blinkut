import { randomUUID } from 'node:crypto';
import { Pool } from 'undici';
import { signWebhook } from '../../lib/auth.ts';
import { config } from '../../lib/config.ts';
import { startConsumer } from '../../lib/consumer.ts';
import { tx } from '../../lib/db.ts';
import type { Event } from '../../lib/events.ts';
import { run } from '../../lib/http.ts';
import { errInfo, log } from '../../lib/log.ts';
import { webhooks } from '../../lib/metrics.ts';
import { emit, outboxDdl, startRelay } from '../../lib/outbox.ts';
import { boot } from '../../lib/service.ts';

/**
 * Mock payment provider. It behaves like a real one on a bad day: answers arrive by webhook after a
 * delay, some cards are declined, some deliveries are lost and retried, and some arrive twice.
 * Test methods: pm_fail always declines, pm_ok always succeeds, pm_timeout answers after the
 * checkout has given up.
 */
const { db, redis, app } = await boot(
  'payment',
  `CREATE TABLE IF NOT EXISTS payment.charges (
     order_id uuid PRIMARY KEY,           -- one charge per order, whatever is redelivered
     charge_id uuid NOT NULL, webhook_event_id uuid NOT NULL,
     amount_paise int NOT NULL, outcome text NOT NULL CHECK (outcome IN ('succeeded','failed')),
     correlation_id text, event_key text NOT NULL,
     next_attempt_at timestamptz NOT NULL, attempts int NOT NULL DEFAULT 0, delivered_at timestamptz, refunded_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now()
   );
   CREATE INDEX IF NOT EXISTS charges_due ON payment.charges (next_attempt_at) WHERE delivered_at IS NULL;
   ${outboxDdl('payment')}`,
  5,
);

interface Charge { order_id: string; charge_id: string; webhook_event_id: string; amount_paise: number; outcome: string; correlation_id: string | null; event_key: string; attempts: number; created_at: Date }

async function onEvents(events: Event[]) {
  const reqs = events.filter((e) => e.type === 'checkout.payment.requested');
  if (reqs.length) {
    const rows = reqs.map((e) => {
      const m = e.data.payment_method;
      const delay = m === 'pm_timeout' ? config.paymentTimeoutMs + 5000 : config.payDelayMin + Math.random() * (config.payDelayMax - config.payDelayMin);
      const ok = m === 'pm_ok' || m === 'pm_timeout' || (m !== 'pm_fail' && Math.random() >= config.declineRate);
      return { order_id: e.data.order_id, charge_id: randomUUID(), webhook_event_id: randomUUID(), amount_paise: e.data.amount_paise, outcome: ok ? 'succeeded' : 'failed', correlation_id: e.correlation_id, event_key: e.key, next_attempt_at: new Date(Date.now() + delay).toISOString() };
    });
    await db.query(
      `INSERT INTO payment.charges (order_id, charge_id, webhook_event_id, amount_paise, outcome, correlation_id, event_key, next_attempt_at)
       SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(order_id uuid, charge_id uuid, webhook_event_id uuid, amount_paise int, outcome text, correlation_id text, event_key text, next_attempt_at timestamptz)
       ON CONFLICT (order_id) DO NOTHING`,
      [JSON.stringify(rows)],
    );
    for (const r of rows) log.info('charge accepted by provider', { correlation_id: r.correlation_id, order_id: r.order_id });
  }
  for (const e of events.filter((x) => x.type === 'checkout.refund.requested')) {
    await tx(db, async (c) => {
      const { rows } = await c.query<Charge>(`UPDATE payment.charges SET refunded_at = coalesce(refunded_at, now()) WHERE order_id = $1 AND outcome = 'succeeded' RETURNING *`, [e.data.order_id]);
      if (!rows[0]) return log.warn('refund requested but nothing was captured', { correlation_id: e.correlation_id, order_id: e.data.order_id });
      await emit(c, 'payment', 'payment.refund.completed', rows[0].event_key, { order_id: rows[0].order_id, charge_id: rows[0].charge_id, amount_paise: rows[0].amount_paise }, e.correlation_id);
      log.info('charge refunded', { correlation_id: e.correlation_id, order_id: rows[0].order_id });
    });
  }
}

const target = new URL(config.webhookUrl);
const http = new Pool(target.origin, { connections: 64, headersTimeout: 5000, bodyTimeout: 5000 });

async function deliver(c: Charge) {
  const lost = Math.random() < config.webhookFailRate;
  if (lost) {
    webhooks.inc({ result: 'lost_in_transit' });
    return; // next_attempt_at is already set, so it will be retried
  }
  const raw = JSON.stringify({
    id: c.webhook_event_id, type: `payment.${c.outcome}`, created: c.created_at,
    data: { order_id: c.order_id, charge_id: c.charge_id, amount_paise: c.amount_paise, currency: 'INR' },
  });
  const post = async () => {
    const res = await http.request({ method: 'POST', path: target.pathname, body: raw, headers: { 'content-type': 'application/json', 'x-signature': signWebhook(raw), ...(c.correlation_id && { 'x-correlation-id': c.correlation_id }) } });
    await res.body.dump();
    return res.statusCode;
  };
  try {
    const copies = Math.random() < config.webhookDupRate ? 2 : 1;
    const codes = await Promise.all(Array.from({ length: copies }, post));
    if (codes.some((s) => s < 300)) {
      await db.query('UPDATE payment.charges SET delivered_at = now() WHERE order_id = $1', [c.order_id]);
      webhooks.inc({ result: 'delivered' }, copies);
    } else {
      webhooks.inc({ result: 'refused' });
      log.warn('webhook refused, will retry', { correlation_id: c.correlation_id, order_id: c.order_id, status: codes[0], attempt: c.attempts });
    }
  } catch (err) {
    webhooks.inc({ result: 'unreachable' });
    log.warn('webhook delivery failed, will retry', { correlation_id: c.correlation_id, order_id: c.order_id, attempt: c.attempts, ...errInfo(err) });
  }
}

let inflight = 0;
const dispatcher = setInterval(async () => {
  if (inflight >= 300) return;
  inflight++;
  try {
    // Reschedule before sending: if this process dies mid-delivery, the retry is already booked.
    const { rows } = await db.query<Charge>(
      `UPDATE payment.charges SET attempts = attempts + 1, next_attempt_at = now() + least(power(2, attempts), 60) * interval '1 second'
       WHERE order_id IN (SELECT order_id FROM payment.charges WHERE delivered_at IS NULL AND next_attempt_at <= now() AND attempts < 15 ORDER BY next_attempt_at LIMIT 100 FOR UPDATE SKIP LOCKED) RETURNING *`,
    );
    for (const c of rows) {
      inflight++;
      void deliver(c).finally(() => inflight--);
    }
  } catch (err) {
    log.error('webhook dispatcher failed', errInfo(err));
  } finally {
    inflight--;
  }
}, 50);

const stopRelay = startRelay(db, redis, 'payment');
const stopConsumer = startConsumer({ group: 'payment', topics: ['checkout.events'], redis, handler: onEvents });
await run('payment', app, config.ports.payment, [async () => clearInterval(dispatcher), stopConsumer, stopRelay]);
