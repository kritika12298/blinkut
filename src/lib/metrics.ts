import { Counter, Gauge, Histogram, collectDefaultMetrics, register } from 'prom-client';

collectDefaultMetrics();
export { register };

const buckets = [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 0.75, 1, 2, 5];

export const httpRequests = new Counter({ name: 'http_requests_total', help: 'Requests by route and status', labelNames: ['route', 'method', 'status'] });
export const httpDuration = new Histogram({ name: 'http_request_duration_seconds', help: 'Request latency', labelNames: ['route'], buckets });
export const upstreamErrors = new Counter({ name: 'upstream_errors_total', help: 'Failed calls to other services', labelNames: ['upstream', 'reason'] });
export const shed = new Counter({ name: 'shed_requests_total', help: 'Requests refused to protect the system', labelNames: ['reason'] });
export const reservations = new Counter({ name: 'reservations_total', help: 'Reservation outcomes', labelNames: ['outcome'] });
export const batchSize = new Histogram({ name: 'reserve_batch_size', help: 'Reservations decided per transaction', buckets: [1, 2, 5, 10, 25, 50, 100, 200, 400] });
export const orders = new Counter({ name: 'orders_total', help: 'Order transitions', labelNames: ['status', 'reason'] });
export const webhooks = new Counter({ name: 'webhooks_total', help: 'Webhook deliveries', labelNames: ['result'] });
export const eventsConsumed = new Counter({ name: 'events_consumed_total', help: 'Events handled', labelNames: ['group', 'result'] });
export const consumerLag = new Gauge({ name: 'consumer_lag_events', help: 'Events published but not yet acknowledged', labelNames: ['group', 'stream'] });
export const outboxPending = new Gauge({ name: 'outbox_pending', help: 'Outbox rows not yet published' });
export const cacheHits = new Counter({ name: 'cache_requests_total', help: 'Catalog cache lookups', labelNames: ['result'] });
export const readModelDelay = new Histogram({ name: 'read_model_delay_seconds', help: 'Inventory commit to read model update', buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30] });
