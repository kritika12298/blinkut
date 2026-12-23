import { config } from '../../lib/config.ts';
import { startConsumer } from '../../lib/consumer.ts';
import type { Event } from '../../lib/events.ts';
import { run } from '../../lib/http.ts';
import { log } from '../../lib/log.ts';
import { boot } from '../../lib/service.ts';

/** Tells customers how their order ended. Delivery is a log line here; swap `send` for SMS or push. */
const { db, redis, app } = await boot(
  'notification',
  `CREATE TABLE IF NOT EXISTS notification.sent (
     order_id uuid NOT NULL, kind text NOT NULL, event_id uuid NOT NULL, user_id text NOT NULL, message text NOT NULL,
     correlation_id text, created_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (order_id, kind)  -- a customer hears each outcome once, even if an event is redelivered or replayed
   );
   CREATE INDEX IF NOT EXISTS sent_user ON notification.sent (user_id, created_at DESC);`,
  3,
);

const REASONS: Record<string, string> = {
  payment_declined: 'your payment was declined', payment_timeout: 'the payment did not complete in time', stock_lost: 'the item sold out; you will be refunded',
};
const COMPOSE: Record<string, (e: Event) => string> = {
  'checkout.order.confirmed': (e) => `Order ${e.data.order_id.slice(0, 8)} is confirmed: ${e.data.qty} x ${e.data.product_id}.`,
  'checkout.order.failed': (e) => `Order ${e.data.order_id.slice(0, 8)} could not be completed: ${REASONS[e.data.reason] ?? e.data.reason}.`,
  'checkout.refund.requested': (e) => `A refund of Rs ${(e.data.amount_paise / 100).toFixed(2)} is on its way.`,
};

async function onEvents(events: Event[]) {
  const mine = events.filter((e) => COMPOSE[e.type]);
  if (!mine.length) return;
  const rows = mine.map((e) => ({ order_id: e.data.order_id, kind: e.type, event_id: e.id, user_id: e.data.user_id, message: COMPOSE[e.type](e), correlation_id: e.correlation_id }));
  const res = await db.query(
    `INSERT INTO notification.sent (order_id, kind, event_id, user_id, message, correlation_id)
     SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(order_id uuid, kind text, event_id uuid, user_id text, message text, correlation_id text)
     ON CONFLICT DO NOTHING RETURNING order_id, kind, correlation_id`,
    [JSON.stringify(rows)],
  );
  for (const r of res.rows) log.info('customer notified', r);
}

app.get<{ Querystring: { user_id: string } }>('/internal/notifications', async (req) => ({
  notifications: (await db.query('SELECT order_id, kind, message, created_at FROM notification.sent WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50', [req.query.user_id])).rows,
}));

const stopConsumer = startConsumer({ group: 'notification', topics: ['checkout.events'], redis, handler: onEvents });
await run('notification', app, config.ports.notification, [stopConsumer]);
