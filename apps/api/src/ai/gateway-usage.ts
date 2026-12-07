import type { Knex } from 'knex';
import type { UnavailableReason } from '@moonwitness/ai-routing';

/** Router failure reasons plus the three that short-circuit before any request is sent. */
type RouteOutcomeReason =
  | UnavailableReason
  | 'budget_exhausted'
  | 'breaker_open'
  | 'pricing_unavailable'
  | 'quota_exceeded'
  | 'rate_limit_exceeded'
  | 'concurrency_limit_exceeded';

/**
 * Writes one ledger row per gateway completion.
 *
 * The wrapping matters for two reasons. First, the recorder is asynchronous and swallows its own
 * insert errors: a telemetry failure must never change an HTTP status that was already decided.
 * Second, this layer is the only place where the gateway's identifiers (key id, request id, micros)
 * are mapped onto the shared usage table, so a future column rename has one place to change.
 *
 * Idempotency is enforced by the unique index on (company_id, request_id). The insert uses
 * ON CONFLICT DO NOTHING so duplicate requests (same Idempotency-Key) produce one row and one
 * charge. A provider that omits `usage` produces a row with null token counts, an estimated
 * cost based on pricing, and `usage_missing = true`.
 */

export interface GatewayUsageInput {
  readonly db: Knex;
  readonly companyId: number;
  /** Called with a description of a failed insert, never with the prompt or a credential. */
  readonly onError?: (error: unknown) => void;
  /** Called when provider usage is missing and cost is estimated. */
  readonly onUsageMissing?: (event: { requestId: string; estimatedCostMicros: number }) => void;
}

export interface GatewayUsageEvent {
  readonly apiKeyId: number;
  readonly requestId: string;
  readonly providerCode: string;
  readonly model: string | null;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly costMicros: number;
  readonly outcome:
    | 'generated'
    | RouteOutcomeReason
    | 'quota_exceeded'
    | 'rate_limit_exceeded'
    | 'concurrency_limit_exceeded';
  readonly durationMs: number;
  readonly requestDigest: string;
  /** True when provider didn't return usage and cost was estimated from pricing. */
  readonly usageMissing?: boolean;
}

export interface GatewayUsageRecorder {
  readonly record: (event: GatewayUsageEvent) => void;
  readonly flush: () => Promise<void>;
}

/**
 * Builds a recorder for one company.
 *
 * `promptDigest` is supplied by the router in `RouteEvent`; the gateway derives nothing from the
 * prompt itself, so there is no path by which prompt text could reach the ledger.
 */
export function createGatewayUsageRecorder(input: GatewayUsageInput): GatewayUsageRecorder {
  // A single serial chain preserves insertion order and lets one failed insert report through
  // `onError` without stopping the rows behind it. Awaiting the database inside the request
  // handler would either block the response on telemetry or race an unhandled rejection.
  const pending: GatewayUsageEvent[] = [];
  let chain: Promise<void> = Promise.resolve();

  const drain = (): void => {
    chain = chain.then(async () => {
      while (pending.length > 0) {
        const event = pending.shift();
        if (!event) break;
        try {
          const usageMissing = event.usageMissing === true;
          const costMicros = usageMissing
            ? event.costMicros // already estimated by caller
            : event.costMicros;

          // ON CONFLICT DO NOTHING on (company_id, request_id) ensures idempotency.
          // If the row already exists, the insert is a no-op and we log it as a duplicate.
          const result = await input.db.raw(
            `INSERT INTO ai_usage_events
               (company_id, provider_slug, model_key, outcome, duration_ms, cost_unit,
                api_key_id, request_id, prompt_tokens, completion_tokens, cost_micros,
                request_digest, usage_missing)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (company_id, request_id) DO NOTHING`,
            [
              input.companyId,
              event.providerCode,
              event.model,
              event.outcome,
              Math.max(0, Math.round(event.durationMs)),
              0,
              event.apiKeyId,
              event.requestId,
              event.promptTokens,
              event.completionTokens,
              costMicros,
              event.requestDigest,
              usageMissing ? 1 : 0,
            ]
          );

          // Check if a row was inserted (better-sqlite3 returns changes, pg returns rowCount)
          const inserted = (result.changes ?? result.rowCount ?? 0) > 0;
          if (!inserted) {
            input.onError?.(
              new Error(`Duplicate request_id ${event.requestId} for company ${input.companyId}`)
            );
          } else if (usageMissing && input.onUsageMissing) {
            input.onUsageMissing({ requestId: event.requestId, estimatedCostMicros: costMicros });
          }
        } catch (error) {
          input.onError?.(error);
        }
      }
    });
  };

  return {
    record(event) {
      pending.push(event);
      drain();
    },
    async flush() {
      drain();
      await chain;
    },
  };
}
