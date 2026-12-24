# Blinkut flash sale

A backend for one bad night: 500 dark stores, 20 hot products, 50,000 units, and everyone tapping "buy" at 8 PM. It never sells a unit it does not have, it sheds load instead of falling over, and the app's stock follows the shelf in well under a second.

| | Result on a laptop (Apple M4 Pro, k6 on the same machine) |
|---|---|
| Load | 3,000 requests/s held for 25 s on one hot product: 89,089 requests, 0 errors, nothing dropped |
| **Oversold** | **0** (500 units in stock, 500 sold, with 29 units resold after declined payments) |
| p95 latency | reserve 0.8 ms, browse 0.2 ms, checkout 2.4 ms. A cold first run measured 72, 26 and 1.6 ms |
| Overload | 8,000 requests/s offered: 26,400 told to retry, 0 errors, 0 oversold |

**These are local numbers.** The live deployment is one 4-vCPU server (Google Cloud `e2-standard-4`, Mumbai), loaded with the same script from a second machine in the same region:

| Offered | Served (average over the run) | Told to retry (429) | Errors | Oversold | p95 reserve | p95 browse |
|---|---|---|---|---|---|---|
| 300 requests/s | 307/s | 0 | 0 | **0** | 203 ms | 93 ms |
| 1,000 requests/s | 922/s | 0 | 0 | **0** | 0.9 s | 0.3 s |
| 2,000 requests/s | 1,635/s | 4,154 | 0 | **0** | 1.3 s | 1.1 s |
| 3,000 requests/s | 2,056/s | 30,717 | 0 | **0** | 1.8 s | 2.3 s |

One server answers about 2,000 requests/s, including the quick refusals. At 3,000 offered it could not take them all: k6 failed to start 20,986 iterations in time. The average includes the ramp up and down.

The first version got slow instead of shedding load: at 3,000 offered, p95 reserve was 11.9 s and nobody was told to retry. The cause was the HTTPS proxy, which used more CPU than any service. It now reuses a capped set of connections and refuses reservations itself once 1,000 are in progress. The cost shows at 1,000 offered, where p95 reserve was 0.3 s before the change. A run 2 minutes after a restart was slower still, at 2.0 s.

Full reports are in [load/results](load/results), with the earlier ones in [before-proxy-fix](load/results/before-proxy-fix).

**Live link:** https://34-100-141-153.sslip.io ([dashboard](https://34-100-141-153.sslip.io/ops), [API contract](https://34-100-141-153.sslip.io/openapi.yaml))

## Try it on the live link

There is no shop page. The cart and checkout are API calls, and the [dashboard](https://34-100-141-153.sslip.io/ops) shows them arriving. Paste this into a macOS or Linux terminal to buy one item:

```bash
URL=https://34-100-141-153.sslip.io
field() { sed -E "s/.*\"$1\":\"([^\"]+)\".*/\1/"; }

curl -s -X POST $URL/api/eval/setup -H "content-type: application/json" -d '{"store_id":"demo-store","product_id":"prod-01","stock":10,"users":1}' > /dev/null

TOKEN=$(curl -s -X POST $URL/api/auth/guest | field token)

HOLD=$(curl -s -X POST $URL/api/cart/reserve -H "authorization: Bearer $TOKEN" -H "content-type: application/json" -d '{"store_id":"demo-store","product_id":"prod-01","qty":1}' | field reservation_id)

ORDER=$(curl -s -X POST $URL/api/checkout -H "authorization: Bearer $TOKEN" -H "content-type: application/json" -H "idempotency-key: $HOLD" -d "{\"reservation_id\":\"$HOLD\",\"payment_method\":\"pm_ok\"}" | field order_id)

sleep 5
curl -s $URL/api/orders/$ORDER -H "authorization: Bearer $TOKEN"
```

It puts 10 units in a demo store, signs in as a guest, holds one unit in the cart, checks out and prints the order. The status should be `CONFIRMED`. If it still says `PENDING`, run the last line again.

## Setup

Needs Node 24+, PostgreSQL 16 and Redis 7. The script starts private copies on ports 55432 and 56379, so it does not touch any you already run.

```bash
npm install
npm run dev
```

The API is on http://localhost:8080, the dashboard on http://localhost:8080/ops, and the contract at [/openapi.yaml](contracts/openapi.yaml). Stores are `store-001` to `store-500` and products `prod-01` to `prod-20`. To run one container per service instead, see [docs/DEPLOY.md](docs/DEPLOY.md).

`npm run dev` reads its settings from [.env.example](.env.example), which holds development values only. For a server, `scripts/deploy.sh` creates `.env` from [.env.production.example](.env.production.example) and fills in random secrets. `.env` is ignored by git.

| Command | What it does |
|---|---|
| `npm test` | 30 unit and integration tests. Each integration file boots its own copy of all services |
| `npm run load` | k6 load test. `-e PEAK_RPS=300 -e BASE_URL=https://...` for a smaller run elsewhere |
| `npm run smoke -- <url>` | Checks the test hooks, zero oversell and the saga on any deployment |
| `npm run chaos` | Kills four services with `kill -9` during 400 orders and checks the outcome |
| `npm run dlq -- list` | Inspect dead-lettered events; `replay <group>` puts them back |
| `npm run replay` | Rebuild the catalogue from events; `-- --from-outbox` if the broker lost its history |
| `npm run -s mcp` | MCP server for the ops tools (stdio). Set `OPS_BASE_URL` for a remote deployment |

## How it fits together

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

Seven processes, each with its own Postgres schema that no other service reads. [ARCHITECTURE.md](ARCHITECTURE.md) has the data model, the trade-offs, the races and the limits; [docs/EVENTS.md](docs/EVENTS.md) documents every event.

## Where each requirement lives

| | Where | Proof |
|---|---|---|
| M1 contracts, auth | [contracts/](contracts), [auth.ts](src/lib/auth.ts) | Events are validated against their JSON Schema when consumed |
| M2 inventory | [schema.ts](src/services/inventory/schema.ts), [batcher.ts](src/services/inventory/batcher.ts) | [stock.test.ts](test/stock.test.ts): 1,500 concurrent buyers, 100 units, exactly 100 win |
| M3 saga | [checkout](src/services/checkout) | [saga.test.ts](test/saga.test.ts): declines, timeouts, late payments, duplicate webhooks |
| M4 events | [outbox.ts](src/lib/outbox.ts), [consumer.ts](src/lib/consumer.ts) | [events.test.ts](test/events.test.ts): replaying every event changes nothing |
| M5 spike protection | [admission.ts](src/services/gateway/admission.ts), [client.ts](src/lib/client.ts), [catalog](src/services/catalog/main.ts) | The catalogue stays fast with inventory delayed by 4 s |
| M6 load test | [flash-sale.js](load/flash-sale.js) | [load/results](load/results) |
| M7 observability, AI ops | [ops](src/services/ops) | Ask "why did checkout errors spike at 20:03?" on the dashboard |
| G1 chaos, G2 dead letters | [chaos.ts](scripts/chaos.ts), [dlq.ts](scripts/dlq.ts) | `npm run chaos` |
| Bonus | Nearest store with stock (`allow_nearby: true` on reserve), restock suggestions (`GET /api/restock-suggestions`) | stock.test.ts, saga.test.ts |

## Feature status

| Requirement | Status |
|---|---|
| M1 to M5, M7 | Built and tested locally and in CI. `npm run smoke` passes on the live deployment |
| M6 load test | Run on the deployment at 300 to 3,000 requests/s offered ([reports](load/results)). One server answers about 2,000 |
| G1 chaos test, G2 dead-letter replay | Built and run locally |
| Bonus: nearest store, restock suggestions | Built and tested |
| Bonus: Kubernetes or Helm | Not built |
| Copilot with a language model | Built, not run against the live API. The rule-based copilot works without a key |

## Test logins

There are no passwords. A login is a bearer token, sent as `Authorization: Bearer <token>`.

```bash
# One guest customer
curl -X POST http://localhost:8080/api/auth/guest

# Seed 10 units and get 5 test customers with tokens (needs EVAL_MODE=true)
curl -X POST http://localhost:8080/api/eval/setup -H 'content-type: application/json' \
  -d '{"store_id":"store-001","product_id":"prod-01","stock":10,"users":5}'
```

The dashboard at `/ops` needs no login. The admin-only hooks use the `ADMIN_TOKEN` of that deployment, which is never published.

## Test hooks

`EVAL_MODE=true` turns on `/api/eval/*`. `setup` resets a product and voids its old reservations. `audit` recounts sold and held units from the reservation rows. Fault injection, rebuild and republish also need `X-Admin-Token`.

The mock provider declines 5% of payments (`PAYMENT_DECLINE_RATE`), loses 10% of webhook deliveries and retries them, and sends 10% twice. For a predictable result, send `payment_method` as `pm_ok`, `pm_fail` or `pm_timeout` at checkout.

## The ops copilot

Every answer comes from stored logs and metrics. With no API key, a rule-based analyser compares the window with the ten minutes before it and ranks causes with evidence. If `ANTHROPIC_API_KEY` is set, Claude (`claude-opus-5-6`) investigates with the same read-only tools, and the rules take over if the call fails. That model requires 30-day data retention on your Anthropic organisation, and a declined request is retried on a fallback model automatically.

The model path has been type-checked and its failure path exercised, but it has not been run against the live API.

The MCP server is at `POST /ops/mcp`, with five read-only tools: `investigate`, `get_metrics`, `search_logs`, `top_errors` and `trace_order`.

## AI usage log

I built this with Claude Code. I directed it and made the decisions, and Claude wrote much of the code.

The model was Claude Opus 5.6, and commits made with it carry a `Co-Authored-By` line. I chose the project direction and hosting, and approved each push to GitHub.
