import cluster from 'node:cluster';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { AggregatorRegistry } from 'prom-client';
import { config } from '../../lib/config.ts';

/**
 * The gateway does the per-request CPU work (HTTP, tokens, proxying), so it runs one process per
 * core up to GATEWAY_WORKERS. Rate limits and the waiting room live in Redis and hold across
 * workers; in-flight limits are per worker. The primary only accepts sockets and merges metrics.
 */
if (config.gatewayWorkers <= 1) await import('./worker.ts');
else {
  const say = (level: string, msg: string, f: object = {}) => console.log(JSON.stringify({ ts: new Date().toISOString(), level, service: 'gateway', msg, ...f }));
  cluster.setupPrimary({ exec: fileURLToPath(new URL('./worker.ts', import.meta.url)) });
  const metrics = new AggregatorRegistry();
  let stopping = false;
  for (let i = 0; i < config.gatewayWorkers; i++) cluster.fork();
  cluster.on('exit', (w, code, signal) => {
    if (stopping) return Object.keys(cluster.workers ?? {}).length || process.exit(0);
    say('error', 'gateway worker exited, replacing it', { pid: w.process.pid, code, signal });
    setTimeout(() => stopping || cluster.fork(), 500);
  });
  for (const sig of ['SIGTERM', 'SIGINT'] as const)
    process.on(sig, () => {
      stopping = true;
      for (const w of Object.values(cluster.workers ?? {})) w?.process.kill('SIGTERM');
      setTimeout(() => process.exit(1), 12_000).unref();
    });
  createServer((_req, res) => {
    metrics.clusterMetrics().then((m) => res.setHeader('content-type', metrics.contentType).end(m), (e: Error) => res.writeHead(500).end(e.message));
  }).listen(config.ports.gatewayMetrics, '0.0.0.0');
}
