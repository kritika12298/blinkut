import { createHash } from 'node:crypto';

export interface PaymentResult { eventId: string; orderId: string; outcome: 'succeeded' | 'failed' }

const OK = /^(payment[._])?(succeeded|success|successful|paid|captured|completed|confirmed)$/i;
const BAD = /^(payment[._])?(failed|failure|declined|cancelled|canceled|error)$/i;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Our provider sends {id, type: "payment.succeeded" | "payment.failed", data: {order_id, ...}}.
 * Other providers put the same facts in flat fields, so those are accepted as well. Anything whose
 * meaning is unclear is refused rather than guessed.
 */
export function parsePayment(raw: Buffer): PaymentResult | null {
  let b: any;
  try {
    b = JSON.parse(raw.toString());
  } catch {
    return null;
  }
  if (!b || typeof b !== 'object') return null;
  const d = b.data && typeof b.data === 'object' ? b.data : {};
  const orderId = b.order_id ?? b.orderId ?? d.order_id ?? d.orderId;
  const verdicts = [b.type, b.event, b.status, d.status].filter((v) => typeof v === 'string');
  const outcome = verdicts.some((v) => BAD.test(v)) ? 'failed' : verdicts.some((v) => OK.test(v)) ? 'succeeded' : null;
  if (typeof orderId !== 'string' || !UUID.test(orderId) || !outcome) return null;
  const id = b.id ?? b.event_id ?? b.eventId;
  // Without an event id, the order and its outcome identify the notification.
  const eventId = typeof id === 'string' && id ? id.slice(0, 200) : createHash('sha256').update(`${orderId}:${outcome}`).digest('hex');
  return { eventId, orderId: orderId.toLowerCase(), outcome };
}
