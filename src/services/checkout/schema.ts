import { outboxDdl } from '../../lib/outbox.ts';

export const ddl = `
CREATE TABLE IF NOT EXISTS checkout.orders (
  id uuid PRIMARY KEY,
  user_id text NOT NULL, idem_key text NOT NULL, reservation_id uuid NOT NULL, payment_method text,
  -- PENDING -> PAID -> CONFIRMED, or PENDING/PAID -> FAILED. CONFIRMED and FAILED are terminal.
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PAID','CONFIRMED','FAILED')),
  stage text NOT NULL DEFAULT 'CLAIMING' CHECK (stage IN ('CLAIMING','PAYING','CONFIRMING','DONE')),
  failure_reason text, reject jsonb,
  refund_status text CHECK (refund_status IN ('REQUESTED','COMPLETED')),
  store_id text, product_id text, qty int, amount_paise int,
  correlation_id text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), confirmed_at timestamptz,
  UNIQUE (user_id, idem_key)
);
CREATE INDEX IF NOT EXISTS orders_open ON checkout.orders (updated_at) WHERE stage <> 'DONE';
CREATE INDEX IF NOT EXISTS orders_product ON checkout.orders (store_id, product_id, status);
CREATE TABLE IF NOT EXISTS checkout.webhook_events (
  event_id text PRIMARY KEY, order_id uuid NOT NULL, outcome text NOT NULL, received_at timestamptz NOT NULL DEFAULT now()
);
${outboxDdl('checkout')}

-- Saga transitions. Each is one statement for the caller, so a row lock is never held across a network
-- round trip, and the state change always commits together with the event that announces it.
CREATE OR REPLACE FUNCTION checkout.emit_order(o checkout.orders, p_type text, p_extra jsonb DEFAULT '{}') RETURNS void LANGUAGE sql AS $$
  INSERT INTO checkout.outbox (type, key, data, correlation_id) VALUES (p_type, o.store_id || ':' || o.product_id,
    jsonb_build_object('order_id', o.id, 'reservation_id', o.reservation_id, 'user_id', o.user_id, 'store_id', o.store_id,
      'product_id', o.product_id, 'qty', o.qty, 'amount_paise', o.amount_paise) || p_extra, o.correlation_id);
$$;

-- The reservation now belongs to this order: price it and ask for payment. No row if another attempt already did.
CREATE OR REPLACE FUNCTION checkout.begin_payment(p_id uuid, p_store text, p_product text, p_qty int, p_amount int) RETURNS SETOF checkout.orders LANGUAGE plpgsql AS $$
DECLARE o checkout.orders;
BEGIN
  UPDATE checkout.orders SET stage = 'PAYING', store_id = p_store, product_id = p_product, qty = p_qty, amount_paise = p_amount, updated_at = now()
    WHERE id = p_id AND stage = 'CLAIMING' RETURNING * INTO o;
  IF FOUND THEN
    PERFORM checkout.emit_order(o, 'checkout.payment.requested', jsonb_build_object('payment_method', o.payment_method));
    RETURN NEXT o;
  END IF;
END $$;

-- Ends an order that is not finished yet. The event releases its stock; p_refund also returns captured money.
CREATE OR REPLACE FUNCTION checkout.fail_order(p_id uuid, p_from text, p_reason text, p_refund boolean) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE o checkout.orders;
BEGIN
  UPDATE checkout.orders SET status = 'FAILED', stage = 'DONE', failure_reason = p_reason, refund_status = CASE WHEN p_refund THEN 'REQUESTED' END, updated_at = now()
    WHERE id = p_id AND stage = p_from RETURNING * INTO o;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM checkout.emit_order(o, 'checkout.order.failed', jsonb_build_object('reason', p_reason));
  IF p_refund THEN PERFORM checkout.emit_order(o, 'checkout.refund.requested', jsonb_build_object('reason', p_reason)); END IF;
  RETURN true;
END $$;

-- Applies one payment notification exactly once, whatever order notifications arrive in.
CREATE OR REPLACE FUNCTION checkout.apply_payment(p_event text, p_order uuid, p_outcome text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE o checkout.orders;
BEGIN
  SELECT * INTO o FROM checkout.orders WHERE id = p_order FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF o.stage = 'CLAIMING' THEN RETURN 'not_ready'; END IF;
  INSERT INTO checkout.webhook_events (event_id, order_id, outcome) VALUES (p_event, p_order, p_outcome) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN 'duplicate'; END IF;
  IF p_outcome = 'succeeded' AND o.status = 'PENDING' THEN
    UPDATE checkout.orders SET status = 'PAID', stage = 'CONFIRMING', updated_at = now() WHERE id = p_order;
    PERFORM checkout.emit_order(o, 'checkout.order.paid');
    RETURN 'paid';
  ELSIF p_outcome = 'succeeded' AND o.status = 'FAILED' AND o.refund_status IS NULL AND o.store_id IS NOT NULL THEN
    UPDATE checkout.orders SET refund_status = 'REQUESTED', updated_at = now() WHERE id = p_order;
    PERFORM checkout.emit_order(o, 'checkout.refund.requested', jsonb_build_object('reason', 'paid after ' || o.failure_reason));
    RETURN 'late_payment_refunded';
  ELSIF p_outcome = 'failed' AND o.status = 'PENDING' THEN
    PERFORM checkout.fail_order(p_order, 'PAYING', 'payment_declined', false);
    RETURN 'declined';
  END IF;
  RETURN 'ignored';
END $$;
`;
