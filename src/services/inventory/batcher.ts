import { randomUUID } from 'node:crypto';
import { config } from '../../lib/config.ts';
import type { Db } from '../../lib/db.ts';
import { batchSize, reservations } from '../../lib/metrics.ts';

export interface ReserveInput { store: string; product: string; user: string; qty: number; key: string | null; correlationId: string }
export interface ReserveResult { outcome: 'reserved' | 'replayed' | 'sold_out' | 'unknown_product' | 'key_conflict'; reservation_id: string | null; expires: Date | null; price: number | null }

type Waiter = ReserveInput & { resolve: (r: ReserveResult) => void; reject: (e: unknown) => void };

/**
 * Micro-batching for hot rows. While one transaction for a product is running, later requests for
 * the same product queue up and go together in the next one. There is no artificial delay: a lone
 * request runs at once, and batches only grow as large as the database is slow.
 *
 * Correctness does not depend on this class. Any number of replicas can run it, because the
 * decision is made under the Postgres row lock.
 */
export class ReserveBatcher {
  private queues = new Map<string, Waiter[]>();
  private db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  reserve(input: ReserveInput): Promise<ReserveResult> {
    return new Promise((resolve, reject) => {
      const k = JSON.stringify([input.store, input.product]);
      const q = this.queues.get(k);
      if (q) q.push({ ...input, resolve, reject });
      else {
        this.queues.set(k, [{ ...input, resolve, reject }]);
        // Let requests that arrived in the same tick join the first batch.
        setImmediate(() => void this.drain(k));
      }
    });
  }

  private async drain(k: string) {
    const q = this.queues.get(k)!;
    while (q.length) {
      const batch = q.splice(0, config.reserveBatchMax);
      batchSize.observe(batch.length);
      try {
        const { rows } = await this.db.query({
          name: 'reserve_batch',
          text: 'SELECT * FROM inventory.reserve_batch($1,$2,$3::uuid[],$4::text[],$5::int[],$6::text[],$7,$8)',
          values: [batch[0].store, batch[0].product, batch.map(() => randomUUID()), batch.map((b) => b.user), batch.map((b) => b.qty), batch.map((b) => b.key), config.reservationTtlMs, batch[0].correlationId],
        });
        for (const r of rows) {
          reservations.inc({ outcome: r.outcome });
          batch[r.idx - 1].resolve({ outcome: r.outcome, reservation_id: r.reservation_id, expires: r.expires, price: r.price });
        }
      } catch (err) {
        reservations.inc({ outcome: 'error' }, batch.length);
        for (const b of batch) b.reject(err);
      }
    }
    this.queues.delete(k);
  }
}
