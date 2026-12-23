import { createInterface } from 'node:readline';

/** MCP over stdio for desktop clients. Forwards each message to the ops service: OPS_BASE_URL=https://<deployment> npm run -s mcp */
const url = `${process.env.OPS_BASE_URL ?? 'http://127.0.0.1:8080'}/ops/mcp`;
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  let id: unknown = null;
  try {
    id = JSON.parse(line).id ?? null;
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: line });
    const text = await res.text();
    if (res.status === 200) process.stdout.write(text + '\n');
    else if (res.status !== 202 && id !== null) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: `Ops service unreachable: ${(err as Error).message}` } }) + '\n');
  }
}
