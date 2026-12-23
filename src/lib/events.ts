import { readFileSync, readdirSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

/** Envelope shared by every event. The JSON Schemas in contracts/events are the contract. */
export interface Event<T = any> {
  id: string;
  type: string;
  source: string;
  /** Ordering key: events with the same key are delivered in order. Always "<store_id>:<product_id>". */
  key: string;
  occurred_at: string;
  correlation_id: string | null;
  data: T;
}

const dir = new URL('../../contracts/events/', import.meta.url);
const ajv = new Ajv2020({ allErrors: true, strict: false });
(addFormats as unknown as (a: Ajv2020) => void)(ajv);

const envelope = ajv.compile(JSON.parse(readFileSync(new URL('_envelope.schema.json', dir), 'utf8')));
const byType = new Map(
  readdirSync(dir)
    .filter((f) => f.endsWith('.schema.json') && !f.startsWith('_'))
    .map((f) => [f.replace('.schema.json', ''), ajv.compile(JSON.parse(readFileSync(new URL(f, dir), 'utf8')))]),
);
export const eventTypes = [...byType.keys()];

/** Returns a reason when the event breaks its contract, or null when it is valid. */
export function validateEvent(e: unknown): string | null {
  if (!envelope(e)) return `envelope: ${ajv.errorsText(envelope.errors)}`;
  const ev = e as Event;
  const v = byType.get(ev.type);
  if (!v) return `unknown event type ${ev.type}`;
  return v(ev.data) ? null : `${ev.type}: ${ajv.errorsText(v.errors)}`;
}
