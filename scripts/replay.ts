/**
 * Rebuild the catalogue read model from events.
 *   npm run replay                    from the broker's stream (atomic, readers never see a gap)
 *   npm run replay -- --from-outbox   the stream is trimmed or lost: republish history from inventory's outbox
 */
import { config } from '../src/lib/config.ts';

const base = process.env.BASE_URL ?? config.publicUrl;
const path = process.argv.includes('--from-outbox') ? 'republish' : 'rebuild-read-model';
const res = await fetch(`${base}/api/eval/${path}`, { method: 'POST', headers: { 'x-admin-token': config.adminToken } });
console.log(res.status, await res.text());
process.exit(res.ok ? 0 : 1);
