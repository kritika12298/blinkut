# Architecture

## Diagram

```mermaid
flowchart LR
  app[Customer app] --> gw[Gateway<br/>auth, rate limits, waiting room]
  gw --> cat[Catalog<br/>read model, cache]
  gw --> inv[Inventory<br/>source of truth, holds]
  gw --> chk[Checkout<br/>order saga]
  chk -- claim hold --> inv
  inv -- outbox --> bus[(Redis Streams)]
  chk -- outbox --> bus
  pay[Payment<br/>mock provider] -- outbox --> bus
  bus --> cat & inv & chk & pay
  bus --> note[Notification worker]
  pay -- signed webhook --> gw
  ops[Ops<br/>dashboard, copilot, MCP] -. logs and metrics .- gw
```

A purchase, step by step:

```mermaid
sequenceDiagram
  participant C as Customer
  participant G as Gateway
  participant I as Inventory
  participant K as Checkout
  participant P as Payment
  C->>G: POST /api/cart/reserve
  G->>I: hold the unit (row lock)
  I-->>C: reservation_id, or 409 sold out
  C->>G: POST /api/checkout + Idempotency-Key
  G->>K: create order
  K->>I: claim the hold
  K-->>C: order PENDING
  K-)P: checkout.payment.requested
  P->>G: signed webhook
  G->>K: verify signature, mark PAID
  K-)I: checkout.order.paid
  I-)K: inventory.reservation.confirmed
  C->>G: GET /api/orders/:id
  G-->>C: CONFIRMED
```

The arrows with open heads are events: outbox first, then Redis Streams.

## Data model

One Postgres database with one schema per service. No service reads another's tables, so ids that cross a schema are plain values, not foreign keys.

```mermaid
erDiagram
  INVENTORY_STOCK ||--o{ INVENTORY_RESERVATIONS : "store_id + product_id"
  INVENTORY_RESERVATIONS ||--o| CHECKOUT_ORDERS : "reservation_id"
  CHECKOUT_ORDERS ||--o{ CHECKOUT_WEBHOOK_EVENTS : "order_id"
  CHECKOUT_ORDERS ||--o| PAYMENT_CHARGES : "order_id"
  CHECKOUT_ORDERS ||--o{ NOTIFICATION_SENT : "order_id"
  INVENTORY_STOCK ||--o| CATALOG_STOCK_VIEW : "copied by events"
```

| Table | Holds | Rule that matters |
|---|---|---|
| `inventory.stock` | `total`, `reserved`, `sold` and `version` per store and product | `CHECK (reserved + sold <= total)` |
| `inventory.reservations` | One hold: quantity, price, `expires_at`, state | HELD → CLAIMED → CONFIRMED or RELEASED; unpaid holds become EXPIRED; VOID when stock is seeded again |
| `inventory.stores` | Store name and position | Used to find the nearest store |
| `checkout.orders` | Customer, reservation, status, saga stage, refund status | PENDING → PAID → CONFIRMED, or FAILED |
| `checkout.webhook_events` | Webhook event ids already handled | Primary key on `event_id`, so a repeat changes nothing |
| `payment.charges` | One charge and its webhook delivery state | Primary key on `order_id`, so an order is charged once |
| `catalog.stock_view` | The read model customers browse | Updated only by a newer `version` |
| `notification.sent` | Messages sent | Primary key on order and kind, so no repeats |
| `<service>.outbox` | Events of inventory, checkout and payment | Written in the same transaction as the change |
| `ops.logs`, `ops.red`, `ops.signals` | Logs and metrics for the dashboard and copilot | Not used by the shop itself |

Redis holds the event streams, rate limits, the waiting room and the catalogue cache. None of it decides whether a unit can be sold.

## Trade-offs

| Choice | Gained | Given up |
|---|---|---|
| Stock in Postgres, not in a Redis counter | A sale survives a crash or failover | Raw speed; batching wins much of it back |
| Catalogue updated by events | Browsing stays fast when inventory is slow | It can briefly show a unit that has just gone |
| Redis Streams, not Kafka | One less system to run | Weaker durability; the outbox covers it |
| One Postgres with separate schemas | Cheap and simple to deploy | Services share one failure point |
| Checkout answers PENDING, then confirms | Slow payments do not hold connections open | Clients must poll for the result |
| Rate limits let traffic through if Redis is down | Sales continue | Less protection; in-flight limits remain |

The sections below explain these in detail.

## Consistency model

- **Stock is strongly consistent.** One Postgres row per store and product decides every reservation under a row lock. A `CHECK (reserved + sold <= total)` constraint means that even buggy code cannot commit an oversell.
- **Orders are eventually consistent, with a guaranteed end.** An order moves PENDING → PAID → CONFIRMED, or to FAILED. Every step is saved together with the event that triggers the next one.
- **The catalogue is eventually consistent.** It can show a unit that has just gone. The reserve call then says "sold out", so the cost is a disappointed tap and never a cancelled order. In one measured run, 488 of 490 updates arrived within 50 ms. The in-process cache can add up to 250 ms.

## Why a hot row survives

Locking one row per customer limits a product to one commit at a time. Instead, while one transaction runs, the next requests for that product queue in memory and are decided together in the following transaction, in arrival order ([batcher.ts](src/services/inventory/batcher.ts)). A lone request is not delayed. Batching is only a speed-up: with several inventory replicas the row lock still decides.

I did not put the counter in Redis. That is faster, but Redis can lose its last writes in a failover, and a lost decrement is an oversell.

## The saga

1. **Claim.** Checkout saves the order, then takes ownership of the hold. One reservation can belong to one order, and inventory enforces it.
2. **Pay.** `checkout.payment.requested` asks for a charge, with the order id as idempotency key.
3. **Confirm.** The signed webhook marks the order PAID, and `checkout.order.paid` tells inventory to turn the hold into a sale.

| What goes wrong | What happens |
|---|---|
| Card declined | Order FAILED, stock released |
| No webhook in 45 s | Order FAILED, stock released. If the money arrives later, it is refunded |
| Webhook sent twice, or contradicting an earlier one | Event id recorded in the same transaction; finished orders do not change |
| Client retries checkout | Same `Idempotency-Key`, same order. A different reservation with that key gets 422 |
| Inventory slow during checkout | Order accepted as PENDING; a recovery loop finishes the claim |
| Checkout dies | State and outgoing events are in Postgres; the loop resumes from there |

## The hardest races

**Payment succeeds as the order times out.** The webhook and the timeout loop both want to finish the order. Both must lock the order row and check its stage, so exactly one wins. If the timeout wins, the stock may already be resold, so the payment is refunded rather than confirmed.

**Payment succeeds after the hold expired.** A claimed hold outlives the payment timeout by 60 s, so this needs a long outage. Confirming then takes the units back if they are still free, and otherwise rejects and refunds.

**A slow reader refills the cache with old data.** It reads the database, the stock changes and the cache is invalidated, and then it writes its old copy back. Cached values are therefore tagged with a generation read *before* the database read, and ignored unless that generation is still current.

**A timeout inside a timeout.** Gateway and checkout first gave up after the same interval, so a slow inventory produced a gateway error although checkout was about to answer "PENDING". Inner calls now give up first.

## Events

Services write events to an outbox table in the same transaction as the change; a relay copies them to Redis Streams. A crash in between publishes twice, never zero times, and every consumer is idempotent.

Order per product comes from the key `<store>:<product>`: it picks one of 4 partitions, and one consumer reads a partition at a time under a short lease. Whoever takes over a lease first re-reads what was delivered but not acknowledged. Stock events carry the full state and a version, so late or repeated ones are ignored.

An event that breaks its contract, or fails five times, goes to a dead-letter stream so that it cannot block the ones behind it. Infrastructure errors are retried forever instead, because the event is not at fault.

## Why Redis Streams

It has what this needs (consumer groups, acknowledgement, replay), and Redis was already required for rate limits and the waiting room. That keeps a small deployment to two stateful systems.

The price is weaker durability: with `appendfsync everysec`, a crash can lose a second of events. The outbox keeps the full history in Postgres, stuck orders are re-driven, and `npm run replay -- --from-outbox` republishes stock history. Partitions, groups and leases here follow Kafka's model on purpose. I would move to Kafka or Redpanda for multi-day retention, many more consumers, or more traffic than one Redis can take.

## Protection, from the outside in

1. **Per user:** 20 requests/s with a burst of 100.
2. **Waiting room per product:** 2,000 admissions/s with a burst of 3,000. Beyond that, customers get a place in a first-come queue and keep it when they retry. Those who stop polling for 15 s are dropped.
3. **In-flight limits per downstream service,** so one slow service cannot use up the gateway. Webhooks have their own connections, because they finish work already started.
4. **Timeouts and a circuit breaker.** Refusals are quick and carry `Retry-After`.
5. **A cap on reservations in progress per gateway worker** (`RESERVE_MAX_INFLIGHT`). It answers 429 before parsing the body, checking the token or asking Redis, because when CPU is the limit even a refusal has to be cheap.
6. **The HTTPS proxy refuses first** ([Caddyfile](Caddyfile)). With 1,000 reservations in progress it answers 429 itself, so the gateway never sees the request. It also keeps at most 256 connections to the gateway per route; other requests wait for a free one.

If Redis is down, limits 1 and 2 let traffic through, and limits 3, 5 and 6 still hold.

## What breaks first at 10x (30,000 requests/s)

1. **Gateway and HTTPS proxy CPU.** On the live server the proxy used the most. Both are stateless, so give the proxy its own machine and add gateway replicas.
2. **Redis.** One thread handles two scripts per reserve plus the event streams. Split rate limits, waiting room and events into separate instances first, then shard by product.
3. **Postgres commits.** Each hot product needs its own sequence of commits, and they share one log. Split inventory by store; no transaction spans two stores.
4. **One extremely hot product** stays limited to one row. Split its stock into several buckets, and accept some extra work to find the last units.

## Known limits

- Payment and notification delivery are simulated.
- Guest sign-in stands in for real login.
- The dashboard and copilot are readable without signing in. Logs hold order, reservation and store ids, but no names or contact details. Put them behind your own access control in production.
- The outbox is never pruned. Partition it by day and archive.
- A consumer group has one active reader per partition; replicas are standbys until a lease lapses.
