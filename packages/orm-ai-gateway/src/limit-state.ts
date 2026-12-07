import type { Knex } from 'knex';

/**
 * Shared counters for the public gateway's per-key RPM and concurrency ceilings.
 *
 * Both counters live in the database rather than in a process-local `Map`. A process-local
 * counter multiplied by the number of API replicas: two pods would each allow a full minute's
 * budget and a restart would erase the window. The rows below are small, but their location is
 * what makes a limit enforceable across replicas.
 *
 * SQLite is used by the unit suites and PostgreSQL by deployment, so the mutations use portable
 * statements: `INSERT ... ON CONFLICT DO NOTHING` to create a row, then a guarded conditional
 * `UPDATE` to consume it. A guarded update re-evaluates its predicate against the committed row,
 * so no read-then-write race exists on either dialect.
 */

export const DEFAULT_SLOT_TTL_MS = 10 * 60 * 1000;

/** One already-expired window, used only to build a query that matches nothing on fresh installs. */
const EPOCH = '1970-01-01T00:00:00.000Z';

export interface RateWindow {
  readonly allowed: boolean;
  readonly reset: number;
  readonly remaining: number;
}

export function rateWindowStart(now: number): string {
  return new Date(Math.floor(now / 60_000) * 60_000).toISOString();
}

function windowEnd(windowStart: string): number {
  return Math.ceil((Date.parse(windowStart) + 60_000) / 1000);
}

/**
 * Consumes one request from a fixed 60-second window keyed by key id and window start.
 *
 * A fixed window can allow two requests either side of a boundary within a few milliseconds,
 * which is the same trade-off a bucket-based limiter makes; it never allows more than `limit`
 * requests in a single window. The seed insert starts at zero so a request always sees its own
 * row, then the conditional increment either succeeds or reports exhaustion.
 */
export async function takeRateWindow(
  db: Knex,
  keyId: number,
  limit: number,
  now: number = Date.now()
): Promise<RateWindow> {
  const windowStart = rateWindowStart(now);
  const key = await db('ai_api_keys').where({ id: keyId }).first('company_id');
  if (!key) throw new Error(`Unknown gateway key ${keyId}`);
  await db('ai_rate_limit_windows')
    .insert({
      key_id: keyId,
      window_start: windowStart,
      company_id: Number(key.company_id),
      request_count: 0,
    })
    .onConflict(['key_id', 'window_start'])
    .ignore();

  const affected = await db('ai_rate_limit_windows')
    .where({ key_id: keyId, window_start: windowStart })
    .whereRaw('request_count < ?', [limit])
    .update({ request_count: db.raw('request_count + 1') });
  const row = await db('ai_rate_limit_windows')
    .where({ key_id: keyId, window_start: windowStart })
    .first('request_count');
  const count = Number(row?.request_count ?? limit);
  if (!affected) return { allowed: false, reset: windowEnd(windowStart), remaining: 0 };
  return {
    allowed: true,
    reset: windowEnd(windowStart),
    remaining: Math.max(0, limit - count),
  };
}

/**
 * Acquires one concurrency slot. A slot row is deleted on release, so the table holds only
 * in-flight requests; `ttl` also gives a cleanup job a deterministic cutoff for a crashed pod
 * that could never release its slot.
 *
 * Returns a one-shot release function or `null` when the ceiling is reached.
 */
export async function acquireSlot(
  db: Knex,
  keyId: number,
  limit: number,
  slotId: string,
  now: number = Date.now()
): Promise<(() => Promise<void>) | null> {
  const acquiredAt = new Date(now).toISOString();
  const key = await db('ai_api_keys').where({ id: keyId }).first('company_id');
  if (!key) throw new Error(`Unknown gateway key ${keyId}`);
  await db('ai_concurrency_slots')
    .insert({
      key_id: keyId,
      slot_id: slotId,
      company_id: Number(key.company_id),
      acquired_at: acquiredAt,
    })
    .onConflict(['key_id', 'slot_id'])
    .ignore();
  const count = Number(
    (
      await db('ai_concurrency_slots')
        .where({ key_id: keyId })
        .count<{ count: number }[]>('id as count')
    )[0]?.count ?? 0
  );
  if (count > limit) {
    await db('ai_concurrency_slots').where({ key_id: keyId, slot_id: slotId }).delete();
    return null;
  }

  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await db('ai_concurrency_slots').where({ key_id: keyId, slot_id: slotId }).delete();
  };
}

/** Removes windows older than `olderThanMs` and abandoned slots older than `slotTtlMs`. */
export async function cleanupLimitState(
  db: Knex,
  olderThanMs: number = DEFAULT_SLOT_TTL_MS,
  now: number = Date.now()
): Promise<{ deletedWindows: number; deletedSlots: number }> {
  const cutoff = new Date(now - olderThanMs).toISOString();
  const slotCutoff = new Date(now - DEFAULT_SLOT_TTL_MS).toISOString();
  // The EPOCH predicate is always false for real rows and keeps the query shape identical on
  // installations where no window exists yet.
  const deletedWindows = await db('ai_rate_limit_windows')
    .where('window_start', '<', cutoff)
    .orWhere('window_start', '=', EPOCH)
    .delete();
  const deletedSlots = await db('ai_concurrency_slots')
    .where('acquired_at', '<', slotCutoff)
    .delete();
  return { deletedWindows, deletedSlots };
}
