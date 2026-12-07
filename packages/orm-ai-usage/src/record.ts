import type { Knex } from 'knex';
import type { RouteEvent } from '@moonwitness/ai-routing';
import { AiUsageEvent } from './models.js';

export interface UsageRecorderOptions {
  readonly companyId: number;
  /** Provider id → model sent on the wire. Missing entries record a null model. */
  readonly modelFor?: (providerId: string) => string | undefined;
  /** Provider id → integer cost unit. Missing entries record zero. */
  readonly costFor?: (providerId: string) => number | undefined;
  /** Called with a description of a failed insert, never with the prompt or a credential. */
  readonly onError?: (error: unknown) => void;
}

export interface UsageRecorder {
  /** Safe to call from the synchronous `onRoute` hook; the write happens asynchronously. */
  readonly record: (event: RouteEvent) => void;
  /** Waits for queued writes. Used by tests and by graceful shutdown. */
  readonly flush: () => Promise<void>;
  readonly pending: () => number;
}

/**
 * Turns route events into append-only usage rows without putting I/O in the request path.
 *
 * The routing runtime calls `onRoute` synchronously and deliberately swallows reporter errors.
 * A writer that awaited the database there would either have to block the response on telemetry
 * or race an unhandled rejection. This recorder queues rows and drains them serially: one chain
 * preserves insertion order, and a failed insert cannot stop later rows from being attempted.
 *
 * Errors are reported through `onError` and never thrown. Losing a telemetry row is preferable to
 * failing a request that already reached a provider.
 */
export function createUsageRecorder(db: Knex, options: UsageRecorderOptions): UsageRecorder {
  const queue: RouteEvent[] = [];
  let chain: Promise<void> = Promise.resolve();

  function drain(): void {
    chain = chain.then(async () => {
      while (queue.length > 0) {
        const event = queue.shift();
        if (!event) return;
        try {
          await AiUsageEvent.query(db).insert({
            company_id: options.companyId,
            provider_slug: event.providerId,
            model_key: options.modelFor?.(event.providerId) ?? null,
            outcome:
              event.outcome === 'generated'
                ? 'generated'
                : (event.reason ?? 'provider_unreachable'),
            duration_ms: Math.max(0, Math.round(event.durationMs)),
            cost_unit: options.costFor?.(event.providerId) ?? 0,
            request_digest: event.requestDigest,
          });
        } catch (error) {
          options.onError?.(error);
        }
      }
    });
  }

  return {
    record(event) {
      queue.push(event);
      drain();
    },
    async flush() {
      drain();
      await chain;
    },
    pending() {
      return queue.length;
    },
  };
}
