import type { Knex } from 'knex';

/**
 * Spend ceilings for a billing period.
 *
 * The counter is a row, not a SUM over `ai_usage_events`: summing the ledger on every request
 * would make the cheapest operation in the gateway the most expensive one, and the sum would
 * change while concurrent requests were in flight.
 *
 * The reserve/correct pair exists because a provider call happens outside the database
 * transaction. Holding a transaction open across a network call would exhaust the connection
 * pool under a few dozen concurrent users. Instead the estimated cost is reserved first — a
 * short transaction — and the difference is applied once the response is known. A process that
 * dies in between leaves the reserve charged. That asymmetry is deliberate: losing a fraction
 * of a cent is better than letting a customer exceed a cap because a process died.
 *
 * Both mutations are single conditional statements. A read-then-write pair would let two
 * concurrent requests each observe the same remaining budget and both reserve against it, which
 * is exactly the failure the ceiling exists to prevent. The `WHERE` guard is re-evaluated against
 * the committed row by PostgreSQL under READ COMMITTED and by SQLite's serialized writer, so the
 * arithmetic stays correct without `SELECT ... FOR UPDATE` (which SQLite does not implement).
 */

export interface QuotaInput {
  readonly companyId: number;
  /** ISO-8601 UTC period start. Defaults to the current calendar month. */
  readonly periodStart?: string;
  readonly periodEnd?: string;
}

export interface Reservation {
  readonly periodId: number;
  readonly reservedMicros: number;
  readonly remainingMicros: number;
  readonly limitMicros: number;
}

function monthBounds(at: Date): { start: string; end: string } {
  const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  const end = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
  return { start: start.toISOString(), end: end.toISOString() };
}

/**
 * Reads or creates the open period row.
 *
 * The insert is `ON CONFLICT DO NOTHING` against the `(company_id, period_start)` unique index,
 * so two replicas racing to create the first period of a month both succeed and read the same
 * row instead of one failing on a constraint violation.
 */
async function ensurePeriod(db: Knex, input: QuotaInput, now: Date): Promise<AiQuotaPeriodRow> {
  const bounds = monthBounds(now);
  const periodStart = input.periodStart ?? bounds.start;
  const periodEnd = input.periodEnd ?? bounds.end;
  const existing = await db('ai_quota_periods')
    .where({ company_id: input.companyId, period_start: periodStart })
    .first('*');
  if (existing) return existing as AiQuotaPeriodRow;
  await db('ai_quota_periods')
    .insert({
      company_id: input.companyId,
      period_start: periodStart,
      period_end: periodEnd,
      limit_micros: 0,
      reserved_micros: 0,
      used_micros: 0,
      state: 'open',
    })
    .onConflict(['company_id', 'period_start'])
    .ignore();
  const created = await db('ai_quota_periods')
    .where({ company_id: input.companyId, period_start: periodStart })
    .first('*');
  if (!created) throw new Error('Failed to create or read the quota period');
  return created as AiQuotaPeriodRow;
}

interface AiQuotaPeriodRow {
  readonly id: number;
  readonly company_id: number;
  readonly period_start: string;
  readonly period_end: string;
  readonly limit_micros: number;
  readonly reserved_micros: number;
  readonly used_micros: number;
  readonly state: 'open' | 'exhausted';
}

/**
 * Raises `reserved_micros` by `amountMicros` with one guarded `UPDATE`.
 *
 * Returns `null` when the requested amount exceeds what is left. A row with `limit_micros = 0`
 * therefore reserves nothing until an operator funds the period, which is the safe default for a
 * newly installed gateway.
 */
export async function reserve(
  db: Knex,
  input: QuotaInput,
  amountMicros: number,
  now: Date = new Date()
): Promise<Reservation | null> {
  if (!Number.isInteger(amountMicros) || amountMicros < 0) {
    throw new TypeError('amountMicros must be a non-negative integer');
  }
  return db.transaction(async (trx) => {
    const row = await ensurePeriod(trx, input, now);
    // The guard and the increment are one statement: the row cannot change between the check
    // and the write, so two concurrent requests can never both reserve the same last micros.
    const affected = await trx('ai_quota_periods')
      .where({ id: row.id })
      .where('state', 'open')
      .whereRaw('limit_micros - used_micros - reserved_micros >= ?', [amountMicros])
      .update({ reserved_micros: trx.raw('reserved_micros + ?', [amountMicros]) });
    if (!affected) return null;
    const settled = await trx('ai_quota_periods').where({ id: row.id }).first('*');
    if (!settled) throw new Error('Quota period disappeared after reserve');
    const after = settled as AiQuotaPeriodRow;
    return {
      periodId: after.id,
      reservedMicros: Number(after.reserved_micros),
      remainingMicros:
        Number(after.limit_micros) - Number(after.used_micros) - Number(after.reserved_micros),
      limitMicros: Number(after.limit_micros),
    } satisfies Reservation;
  });
}

/**
 * Moves `reserved - actual` out of the reserve and into `used`.
 *
 * If the actual cost is higher than the reserve, the overage comes out of what is left, so a
 * corrected price can still consume more than first estimated without exceeding the cap. An
 * exhausted period is never reopened by a correction. The period is addressed by the id returned
 * from `reserve`, not re-derived from the wall clock, so a request that started at 23:59:59 and
 * settled at 00:00:01 charges the period it reserved against.
 */
export async function correct(
  db: Knex,
  input: QuotaInput & { readonly periodId: number },
  reservedMicros: number,
  actualMicros: number,
  _now: Date = new Date()
): Promise<void> {
  if (!Number.isInteger(reservedMicros) || reservedMicros < 0) {
    throw new TypeError('reservedMicros must be a non-negative integer');
  }
  if (!Number.isInteger(actualMicros) || actualMicros < 0) {
    throw new TypeError('actualMicros must be a non-negative integer');
  }
  // One statement: PostgreSQL and SQLite both evaluate every SET expression against the row as
  // it stood before the update, so `used_micros + ?` in the state branch is the pre-update value.
  const affected = await db('ai_quota_periods')
    .where({ id: input.periodId, company_id: input.companyId })
    .update({
      reserved_micros: db.raw(
        'CASE WHEN reserved_micros - ? < 0 THEN 0 ELSE reserved_micros - ? END',
        [reservedMicros, reservedMicros]
      ),
      used_micros: db.raw('used_micros + ?', [actualMicros]),
      state: db.raw(
        "CASE WHEN state = 'exhausted' OR (limit_micros > 0 AND used_micros + ? >= limit_micros) THEN 'exhausted' ELSE 'open' END",
        [actualMicros]
      ),
    });
  if (!affected) {
    throw new Error(`Quota period ${input.periodId} does not belong to company ${input.companyId}`);
  }
}

/** Funds a period. An operator action, never called from the request path. */
export async function setLimit(
  db: Knex,
  input: QuotaInput,
  limitMicros: number,
  now: Date = new Date()
): Promise<void> {
  if (!Number.isInteger(limitMicros) || limitMicros < 0) {
    throw new TypeError('limitMicros must be a non-negative integer');
  }
  await db.transaction(async (trx) => {
    const row = await ensurePeriod(trx, input, now);
    await trx('ai_quota_periods')
      .where({ id: row.id })
      .update({ limit_micros: limitMicros, state: 'open' });
  });
}
