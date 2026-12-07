import type { Knex } from 'knex';
import { cleanupLimitState } from '@moonwitness/orm-ai-gateway';
import { registerJobHandler } from '../runtime.js';

export const CLEANUP_RATE_LIMITS_JOB = 'ai.gateway.cleanup_rate_limits';

export interface CleanupRateLimitsPayload {
  /** Optional override for old window retention. Defaults to the gateway's ten-minute TTL. */
  readonly olderThanMs?: number;
}

/**
 * Removes request windows and abandoned concurrency slots from the shared limiter tables.
 *
 * A killed pod cannot delete its own slot. Without a sweeper it would hold one unit of a key's
 * capacity forever, and every restart would leak another. Window rows are also bounded: a
 * tenant that stops calling the gateway should not leave one row per minute behind.
 *
 * The cleanup is idempotent: a second run within the retention window deletes nothing.
 */
export function createCleanupRateLimitsHandler(db: Knex) {
  return async (
    payload: CleanupRateLimitsPayload
  ): Promise<{ deletedWindows: number; deletedSlots: number }> => {
    const olderThanMs = payload.olderThanMs;
    if (olderThanMs !== undefined && (!Number.isFinite(olderThanMs) || olderThanMs < 60_000)) {
      throw new Error('olderThanMs must be at least 60000');
    }
    return cleanupLimitState(db, olderThanMs, Date.now());
  };
}

export function registerCleanupRateLimitsJob(db: Knex): () => void {
  return registerJobHandler({
    name: CLEANUP_RATE_LIMITS_JOB,
    version: 1,
    parse: (payload: unknown): CleanupRateLimitsPayload => {
      if (payload === null || payload === undefined) return {};
      if (typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Cleanup rate limits payload must be an object');
      }
      const raw = (payload as Record<string, unknown>).olderThanMs;
      if (raw === undefined) return {};
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        throw new Error('olderThanMs must be a finite number');
      }
      return { olderThanMs: raw };
    },
    run: createCleanupRateLimitsHandler(db),
  });
}
