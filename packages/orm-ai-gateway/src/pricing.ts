import type { Knex } from 'knex';
import { AiModelPrice } from './models.js';

/**
 * Price resolution and cost arithmetic for the public gateway.
 *
 * All money is an integer count of micros. A float would round differently on two machines, and
 * an invoice that cannot be reproduced from the same inputs is not an invoice. Every division
 * rounds up: rounding down would let a high-volume customer underpay by one micro per request,
 * and the error would grow with exactly the traffic we want to encourage.
 */

export interface Price {
  readonly inputMicrosPer1k: number;
  readonly outputMicrosPer1k: number;
  readonly markupBps: number;
}

export interface PriceLookup {
  readonly providerCode: string;
  readonly model: string;
  /** ISO-8601 instant at which the request happened. */
  readonly at: string;
}

/**
 * Picks the newest price row in force at `at`.
 *
 * The comparison is a string compare because every `effective_from` is stored as ISO-8601 UTC,
 * where lexicographic order is chronological order. That keeps the query identical on SQLite and
 * PostgreSQL and avoids a timezone database in the request path.
 *
 * Returns `null` when nothing is in force. A missing price is an operator error, not a free
 * request: the caller must decide whether to reject the request or fall back to a default.
 */
export async function resolvePrice(db: Knex, lookup: PriceLookup): Promise<Price | null> {
  const rows = await AiModelPrice.query(db)
    .where({ provider_code: lookup.providerCode, model: lookup.model })
    .where('effective_from', '<=', lookup.at)
    .orderBy('effective_from', 'desc')
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    inputMicrosPer1k: Number(row.input_micros_per_1k),
    outputMicrosPer1k: Number(row.output_micros_per_1k),
    markupBps: Number(row.markup_bps),
  };
}

/** Integer ceil of `tokens * microsPer1k / 1000`, without an intermediate float. */
function componentMicros(tokens: number, microsPer1k: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  if (!Number.isFinite(microsPer1k) || microsPer1k <= 0) return 0;
  return Math.ceil((tokens * microsPer1k) / 1000);
}

/**
 * Cost of one completion, in micros.
 *
 * `markupBps` is basis points (100 bps = 1%) applied to the provider cost after both components
 * have been rounded, so the markup is charged on a number an operator can recompute by hand.
 */
export function costMicros(
  price: Price,
  promptTokens: number | null | undefined,
  completionTokens: number | null | undefined
): number {
  const base =
    componentMicros(promptTokens ?? 0, price.inputMicrosPer1k) +
    componentMicros(completionTokens ?? 0, price.outputMicrosPer1k);
  if (price.markupBps === 0) return base;
  return base + Math.ceil((base * price.markupBps) / 10_000);
}
