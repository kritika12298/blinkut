import { outboxDdl } from '../../lib/outbox.ts';

/**
 * Inventory is the only writer of stock. Every change to a product's stock takes the row lock on
 * inventory.stock first and the reservation rows second, so there is one global lock order and no
 * deadlocks. The CHECK constraint is the last line of defence: even a buggy function cannot commit
 * an oversell.
 */
export const ddl = `
CREATE TABLE IF NOT EXISTS inventory.stores (
  id text PRIMARY KEY, name text NOT NULL, lat float8 NOT NULL, lng float8 NOT NULL
);
CREATE TABLE IF NOT EXISTS inventory.stock (
  store_id text NOT NULL, product_id text NOT NULL,
  name text, price_paise int NOT NULL DEFAULT 9900,
  total int NOT NULL, reserved int NOT NULL DEFAULT 0, sold int NOT NULL DEFAULT 0,
  version bigint NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, product_id),
  CONSTRAINT no_oversell CHECK (total >= 0 AND reserved >= 0 AND sold >= 0 AND reserved + sold <= total)
) WITH (fillfactor = 50);
CREATE INDEX IF NOT EXISTS stock_by_product ON inventory.stock (product_id);

CREATE TABLE IF NOT EXISTS inventory.reservations (
  id uuid PRIMARY KEY,
  store_id text NOT NULL, product_id text NOT NULL, user_id text NOT NULL,
  qty int NOT NULL CHECK (qty > 0), price_paise int NOT NULL,
  -- HELD -> CLAIMED (an order owns it) -> CONFIRMED | RELEASED;  HELD/CLAIMED -> EXPIRED;  VOID = stock was re-seeded
  state text NOT NULL DEFAULT 'HELD' CHECK (state IN ('HELD','CLAIMED','CONFIRMED','RELEASED','EXPIRED','VOID')),
  order_id uuid, idem_key text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), confirmed_at timestamptz
);
CREATE INDEX IF NOT EXISTS reservations_expiry ON inventory.reservations (expires_at) WHERE state IN ('HELD','CLAIMED');
CREATE INDEX IF NOT EXISTS reservations_product ON inventory.reservations (store_id, product_id, state);
CREATE INDEX IF NOT EXISTS reservations_sales ON inventory.reservations (confirmed_at) WHERE state = 'CONFIRMED';
CREATE UNIQUE INDEX IF NOT EXISTS reservations_idem ON inventory.reservations (store_id, product_id, user_id, idem_key) WHERE idem_key IS NOT NULL;
${outboxDdl('inventory')}

CREATE OR REPLACE FUNCTION inventory.emit_stock(s inventory.stock, p_reason text, p_corr text) RETURNS void LANGUAGE sql AS $$
  INSERT INTO inventory.outbox (type, key, data, correlation_id) VALUES ('inventory.stock.changed', s.store_id || ':' || s.product_id,
    jsonb_build_object('store_id', s.store_id, 'product_id', s.product_id, 'name', s.name, 'total', s.total, 'reserved', s.reserved,
      'sold', s.sold, 'available', s.total - s.reserved - s.sold, 'price_paise', s.price_paise, 'version', s.version, 'reason', p_reason), p_corr);
$$;

-- Decides many reservations for ONE product in ONE transaction, in arrival order. The row lock is
-- taken once per batch instead of once per customer, which is what lets a single hot row keep up.
CREATE OR REPLACE FUNCTION inventory.reserve_batch(p_store text, p_product text, p_ids uuid[], p_users text[], p_qtys int[], p_keys text[], p_ttl_ms int, p_corr text)
RETURNS TABLE (idx int, outcome text, reservation_id uuid, expires timestamptz, price int) LANGUAGE plpgsql AS $$
DECLARE
  s inventory.stock; old inventory.reservations; avail int; taken int := 0; i int;
  exp timestamptz := clock_timestamp() + p_ttl_ms * interval '1 millisecond';
BEGIN
  SELECT * INTO s FROM inventory.stock st WHERE st.store_id = p_store AND st.product_id = p_product FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT g, 'unknown_product'::text, NULL::uuid, NULL::timestamptz, NULL::int FROM generate_subscripts(p_ids, 1) g;
    RETURN;
  END IF;
  avail := s.total - s.reserved - s.sold;
  price := s.price_paise;
  FOR i IN 1 .. array_length(p_ids, 1) LOOP
    idx := i;
    IF p_keys[i] IS NOT NULL THEN
      SELECT * INTO old FROM inventory.reservations r
        WHERE r.store_id = p_store AND r.product_id = p_product AND r.user_id = p_users[i] AND r.idem_key = p_keys[i];
      IF FOUND THEN
        outcome := CASE WHEN old.qty = p_qtys[i] THEN 'replayed' ELSE 'key_conflict' END;
        reservation_id := old.id; expires := old.expires_at;
        RETURN NEXT; CONTINUE;
      END IF;
    END IF;
    IF p_qtys[i] > avail THEN
      outcome := 'sold_out'; reservation_id := NULL; expires := NULL;
    ELSE
      INSERT INTO inventory.reservations (id, store_id, product_id, user_id, qty, price_paise, idem_key, expires_at)
        VALUES (p_ids[i], p_store, p_product, p_users[i], p_qtys[i], s.price_paise, p_keys[i], exp);
      avail := avail - p_qtys[i]; taken := taken + p_qtys[i];
      outcome := 'reserved'; reservation_id := p_ids[i]; expires := exp;
    END IF;
    RETURN NEXT;
  END LOOP;
  IF taken > 0 THEN
    UPDATE inventory.stock st SET reserved = st.reserved + taken, version = st.version + 1
      WHERE st.store_id = p_store AND st.product_id = p_product RETURNING * INTO s;
    PERFORM inventory.emit_stock(s, 'reserved', p_corr);
  END IF;
END $$;

-- Applies order outcomes for ONE product. Safe to call any number of times with the same input.
CREATE OR REPLACE FUNCTION inventory.settle_batch(p_store text, p_product text, p_ids uuid[], p_orders uuid[], p_actions text[], p_corr text[])
RETURNS TABLE (idx int, outcome text) LANGUAGE plpgsql AS $$
DECLARE
  s inventory.stock; r inventory.reservations; have_stock boolean; changed boolean := false; i int; reply text; why text;
BEGIN
  SELECT * INTO s FROM inventory.stock st WHERE st.store_id = p_store AND st.product_id = p_product FOR UPDATE;
  have_stock := FOUND;
  FOR i IN 1 .. array_length(p_ids, 1) LOOP
    idx := i; reply := NULL; why := NULL;
    SELECT * INTO r FROM inventory.reservations x WHERE x.id = p_ids[i] AND x.store_id = p_store AND x.product_id = p_product FOR UPDATE;
    IF NOT FOUND OR NOT have_stock THEN
      outcome := 'missing';
      IF p_actions[i] = 'confirm' THEN reply := 'rejected'; why := 'reservation not found'; END IF;
    ELSIF p_actions[i] = 'confirm' THEN
      IF r.order_id IS DISTINCT FROM p_orders[i] THEN
        outcome := 'rejected'; reply := 'rejected'; why := 'reservation belongs to another order';
      ELSIF r.state = 'CONFIRMED' THEN
        outcome := 'already_confirmed'; reply := 'confirmed';
      ELSIF r.state = 'CLAIMED' THEN
        s.reserved := s.reserved - r.qty; s.sold := s.sold + r.qty; changed := true;
        outcome := 'confirmed'; reply := 'confirmed';
      ELSIF r.state = 'EXPIRED' AND s.total - s.reserved - s.sold >= r.qty THEN
        -- Paid just after the hold lapsed, but units are still free: take them back.
        s.sold := s.sold + r.qty; changed := true;
        outcome := 'confirmed_late'; reply := 'confirmed';
      ELSE
        outcome := 'rejected'; reply := 'rejected'; why := 'reservation ' || lower(r.state);
      END IF;
      IF outcome IN ('confirmed', 'confirmed_late') THEN
        UPDATE inventory.reservations SET state = 'CONFIRMED', confirmed_at = clock_timestamp() WHERE id = r.id;
      END IF;
    ELSE -- release (order failed) or cancel (customer dropped the hold)
      IF (p_actions[i] = 'release' AND r.state = 'CLAIMED' AND r.order_id = p_orders[i]) OR (p_actions[i] = 'cancel' AND r.state = 'HELD') THEN
        s.reserved := s.reserved - r.qty; changed := true;
        UPDATE inventory.reservations SET state = 'RELEASED' WHERE id = r.id;
        outcome := 'released';
        IF p_actions[i] = 'release' THEN reply := 'released'; END IF;
      ELSE
        outcome := 'noop';
      END IF;
    END IF;
    IF reply IS NOT NULL THEN
      INSERT INTO inventory.outbox (type, key, data, correlation_id) VALUES ('inventory.reservation.' || reply, p_store || ':' || p_product,
        jsonb_strip_nulls(jsonb_build_object('order_id', p_orders[i], 'reservation_id', p_ids[i], 'store_id', p_store, 'product_id', p_product, 'reason', why)), p_corr[i]);
    END IF;
    RETURN NEXT;
  END LOOP;
  IF changed THEN
    UPDATE inventory.stock st SET reserved = s.reserved, sold = s.sold, version = st.version + 1
      WHERE st.store_id = p_store AND st.product_id = p_product RETURNING * INTO s;
    PERFORM inventory.emit_stock(s, 'settled', p_corr[1]);
  END IF;
END $$;

-- Returns lapsed holds of ONE product to stock.
CREATE OR REPLACE FUNCTION inventory.expire(p_store text, p_product text) RETURNS int LANGUAGE plpgsql AS $$
DECLARE s inventory.stock; units int; n int;
BEGIN
  PERFORM 1 FROM inventory.stock st WHERE st.store_id = p_store AND st.product_id = p_product FOR UPDATE;
  WITH e AS (
    UPDATE inventory.reservations SET state = 'EXPIRED'
    WHERE store_id = p_store AND product_id = p_product AND state IN ('HELD','CLAIMED') AND expires_at < clock_timestamp() RETURNING qty
  ) SELECT coalesce(sum(qty), 0), count(*) INTO units, n FROM e;
  IF n > 0 THEN
    UPDATE inventory.stock st SET reserved = st.reserved - units, version = st.version + 1
      WHERE st.store_id = p_store AND st.product_id = p_product RETURNING * INTO s;
    PERFORM inventory.emit_stock(s, 'expired', NULL);
  END IF;
  RETURN n;
END $$;

-- Sets stock from scratch. Open reservations from before are voided so they can never settle against the new stock.
CREATE OR REPLACE FUNCTION inventory.set_stock(p_store text, p_product text, p_total int, p_price int, p_name text, p_corr text) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE s inventory.stock;
BEGIN
  INSERT INTO inventory.stock AS st (store_id, product_id, name, price_paise, total) VALUES (p_store, p_product, p_name, coalesce(p_price, 9900), p_total)
    ON CONFLICT (store_id, product_id) DO UPDATE SET total = p_total, reserved = 0, sold = 0, version = st.version + 1,
      name = coalesce(p_name, st.name), price_paise = coalesce(p_price, st.price_paise)
    RETURNING * INTO s;
  UPDATE inventory.reservations SET state = 'VOID' WHERE store_id = p_store AND product_id = p_product AND state <> 'VOID';
  PERFORM inventory.emit_stock(s, 'seeded', p_corr);
  RETURN s.version;
END $$;
`;

const CITIES: [string, number, number][] = [
  ['Delhi', 28.61, 77.21], ['Gurugram', 28.46, 77.03], ['Mumbai', 19.08, 72.88], ['Bengaluru', 12.97, 77.59], ['Hyderabad', 17.39, 78.49],
  ['Pune', 18.52, 73.86], ['Chennai', 13.08, 80.27], ['Kolkata', 22.57, 88.36], ['Jaipur', 26.91, 75.79], ['Ahmedabad', 23.02, 72.57],
];
const PRODUCTS: [string, number][] = [
  ['Kaju Katli 500g', 54900], ['Assorted Dry Fruits Box', 79900], ['LED String Lights 10m', 19900], ['Brass Diya Set of 6', 34900], ['Rangoli Colour Kit', 14900],
  ['Motichoor Ladoo 1kg', 49900], ['Scented Candle Trio', 29900], ['Silver Plated Pooja Thali', 89900], ['Chocolate Gift Hamper', 69900], ['Cow Ghee 1L', 64900],
  ['Basmati Rice 5kg', 59900], ['Paneer 200g', 8900], ['Marigold Garland', 9900], ['Incense Sticks Pack', 5900], ['Namkeen Party Pack', 24900],
  ['Cold Drink 2L Twin Pack', 17900], ['Steel Dinner Set', 149900], ['Wireless Earbuds', 129900], ['Gift Wrap Bundle', 12900], ['Disposable Plates 50', 15900],
];

/** 500 stores x 20 products x 5 units = the 50,000 units of the brief. Goes through the outbox like any other change. */
export function seedRows() {
  const stores = Array.from({ length: 500 }, (_, i) => {
    const [city, lat, lng] = CITIES[i % CITIES.length];
    const ring = Math.floor(i / CITIES.length);
    const angle = ring * 2.4, r = 0.012 * Math.sqrt(ring);
    return { id: `store-${String(i + 1).padStart(3, '0')}`, name: `${city} dark store ${ring + 1}`, lat: lat + r * Math.sin(angle), lng: lng + r * Math.cos(angle) };
  });
  const products = PRODUCTS.map(([name, price], i) => ({ id: `prod-${String(i + 1).padStart(2, '0')}`, name, price }));
  return { stores, products };
}
