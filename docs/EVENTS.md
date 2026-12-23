# Events

Each event is a JSON object in field `e` of a Redis Stream entry. Streams are named `<service>.events:<partition>`, and the partition is `crc32(key) % 4`. The schemas in [contracts/events](../contracts/events) are the contract, and consumers check them.

| Envelope field | Meaning |
|---|---|
| `id` | Unique per event; a redelivery keeps it |
| `type`, `source` | What happened, and which service says so |
| `key` | `<store_id>:<product_id>`, the unit of ordering |
| `occurred_at` | When the change was made |
| `correlation_id` | The request that started it; the same id is in every log line |
| `data` | See the schema for the type |

| Event | Consumed by | Effect | Why a repeat is harmless |
|---|---|---|---|
| [inventory.stock.changed](../contracts/events/inventory.stock.changed.schema.json) | catalog | Updates the read model and invalidates the cache | Only a higher `version` is applied |
| [inventory.reservation.confirmed](../contracts/events/inventory.reservation.confirmed.schema.json) | checkout | Order becomes CONFIRMED | Only a PAID order changes |
| [inventory.reservation.rejected](../contracts/events/inventory.reservation.rejected.schema.json) | checkout | Order becomes FAILED and is refunded | Only a PAID order changes |
| [inventory.reservation.released](../contracts/events/inventory.reservation.released.schema.json) | none yet | Audit trail | |
| [checkout.payment.requested](../contracts/events/checkout.payment.requested.schema.json) | payment | Creates a charge | `order_id` is the primary key of charges |
| [checkout.order.paid](../contracts/events/checkout.order.paid.schema.json) | inventory | Hold becomes a sale | The reservation is already CONFIRMED |
| [checkout.order.confirmed](../contracts/events/checkout.order.confirmed.schema.json) | notification | Tells the customer | One message per order and kind |
| [checkout.order.failed](../contracts/events/checkout.order.failed.schema.json) | inventory, notification | Releases the hold, tells the customer | The reservation is no longer CLAIMED |
| [checkout.refund.requested](../contracts/events/checkout.refund.requested.schema.json) | payment, notification | Refunds the charge | The refund time is set once |
| [payment.refund.completed](../contracts/events/payment.refund.completed.schema.json) | checkout | Records the refund | Only a REQUESTED refund changes |

Payment results are not events: they arrive as signed webhooks, as they would from a real provider.
