import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Runs every service as its own process, for laptops and single-container hosts. A crashed service is restarted. */
const services = (process.env.SERVICES ?? 'inventory,checkout,payment,catalog,notification,ops,gateway').split(',');
const children = new Map<string, ChildProcess>();
let stopping = false;

function start(name: string, delay = 250) {
  const began = Date.now();
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(new URL(`./services/${name}/main.ts`, import.meta.url))], { stdio: 'inherit' });
  children.set(name, child);
  child.on('exit', (code, signal) => {
    if (stopping) return;
    const next = Date.now() - began > 30_000 ? 250 : Math.min(delay * 2, 10_000);
    console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', service: 'supervisor', msg: 'service exited, restarting', name, code, signal, restart_ms: next }));
    setTimeout(() => !stopping && start(name, next), next);
  });
}
services.forEach((s) => start(s));

for (const sig of ['SIGTERM', 'SIGINT'] as const)
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    let left = children.size;
    for (const c of children.values()) {
      if (c.exitCode !== null || c.signalCode !== null) left--;
      else c.on('exit', () => --left === 0 && process.exit(0)) && c.kill('SIGTERM');
    }
    if (!left) process.exit(0);
    setTimeout(() => process.exit(1), 12_000);
  });
