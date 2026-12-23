import { readFileSync } from 'node:fs';
import { config } from '../../lib/config.ts';
import { HttpError, run } from '../../lib/http.ts';
import { boot } from '../../lib/service.ts';
import { redSummary, searchLogs, trace } from './analyse.ts';
import { ddl, ingestLogs, scrape } from './collect.ts';
import { ask, mcp } from './copilot.ts';

const { db, redis, app } = await boot('ops', ddl, 4);
ingestLogs(db, redis);
scrape(db);

const page = readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8');
app.get('/ops/', async (_req, reply) => reply.type('text/html; charset=utf-8').send(page));

app.get<{ Querystring: { minutes?: string } }>('/ops/api/overview', async (req) => {
  const minutes = Math.min(Math.max(Number(req.query.minutes) || 15, 1), 1440);
  const to = new Date(), from = new Date(to.getTime() - minutes * 60_000);
  const step = Math.max(5, Math.round((minutes * 60) / 180));
  const bucket = `to_timestamp(floor(extract(epoch FROM ts) / ${step}) * ${step})`;
  const [routes, traffic, latency, backlog, orders, services] = await Promise.all([
    redSummary(db, from, to),
    db.query(`SELECT ${bucket} AS t, sum(requests - errors - shed - conflicts)::float / ${step} AS ok, sum(conflicts)::float / ${step} AS sold_out, sum(shed)::float / ${step} AS shed, sum(errors)::float / ${step} AS errors FROM ops.red WHERE service = 'gateway' AND ts > $1 GROUP BY 1 ORDER BY 1`, [from]),
    db.query(`SELECT ${bucket} AS t, max(p95_ms) FILTER (WHERE route = '/api/cart/reserve') AS reserve, max(p95_ms) FILTER (WHERE route = '/api/checkout') AS checkout, max(p95_ms) FILTER (WHERE route = '/api/stores/:storeId/products') AS catalogue FROM ops.red WHERE service = 'gateway' AND ts > $1 GROUP BY 1 ORDER BY 1`, [from]),
    db.query(`SELECT t, sum(v) FILTER (WHERE name = 'consumer_lag') AS consumer_lag, sum(v) FILTER (WHERE name = 'outbox_pending') AS outbox FROM (SELECT ${bucket} AS t, service, name, max(value) AS v FROM ops.signals WHERE ts > $1 AND name IN ('consumer_lag', 'outbox_pending') GROUP BY 1, 2, 3) x GROUP BY 1 ORDER BY 1`, [from]),
    db.query(`SELECT ${bucket} AS t, coalesce(sum(value) FILTER (WHERE name = 'order:CONFIRMED'), 0) * 60.0 / ${step} AS confirmed, coalesce(sum(value) FILTER (WHERE name LIKE 'order:FAILED%'), 0) * 60.0 / ${step} AS failed FROM ops.signals WHERE ts > $1 AND service = 'checkout' GROUP BY 1 ORDER BY 1`, [from]),
    db.query(`SELECT DISTINCT ON (service) service, value AS up, ts FROM ops.signals WHERE name = 'up' AND ts > now() - interval '1 minute' ORDER BY service, ts DESC`),
  ]);
  return { minutes, step, tz: config.opsTz, routes, traffic: traffic.rows, latency: latency.rows, backlog: backlog.rows, orders: orders.rows, services: services.rows };
});

app.get<{ Params: { id: string } }>('/ops/api/trace/:id', async (req) => ({ id: req.params.id, steps: await trace(db, req.params.id) }));
app.get<{ Querystring: { service?: string; level?: string; contains?: string; limit?: string } }>('/ops/api/logs', async (req) => ({ logs: await searchLogs(db, { ...req.query, limit: Number(req.query.limit) || 50 }) }));

let recent: number[] = [];
app.post<{ Body: { question: string } }>('/ops/api/ask', { schema: { body: { type: 'object', required: ['question'], properties: { question: { type: 'string', minLength: 3, maxLength: 500 } } } } }, async (req) => {
  recent = recent.filter((t) => t > Date.now() - 60_000);
  if (recent.length >= 20) throw new HttpError(429, 'rate_limited', 'The copilot answers 20 questions a minute', { 'retry-after': '30' });
  recent.push(Date.now());
  return ask(db, req.body.question);
});

app.post('/ops/mcp', async (req, reply) => {
  const res = await mcp(db, req.body as any);
  return res ? res : reply.code(202).send();
});
app.get('/ops/mcp', async (_req, reply) => reply.code(405).header('allow', 'POST').send());

await run('ops', app, config.ports.ops);
