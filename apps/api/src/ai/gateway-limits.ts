import type { Knex } from 'knex';
import { acquireSlot as acquireDbSlot } from '@moonwitness/orm-ai-gateway';

/**
 * Per-key concurrency slots backed by the database.
 *
 * A slot is held from authentication until the reply closes, which covers a JSON response, a
 * completed SSE stream and a client disconnect. Releasing on the reply rather than on a route
 * return matters: a streaming handler hijacks the reply and has no normal return path to hang
 * cleanup from. Because the counter is a row in `ai_concurrency_slots`, two API replicas share
 * one ceiling; a process-local counter would let each replica hold the full limit.
 *
 * A key without a configured limit returns a no-op release so callers have one code path.
 */
export async function acquireKeySlot(
  db: Knex,
  keyId: number,
  limit: number | null
): Promise<(() => Promise<void>) | null> {
  if (limit === null || !Number.isInteger(limit) || limit <= 0) return async () => {};
  const slotId = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return acquireDbSlot(db, keyId, limit, slotId, Date.now());
}
