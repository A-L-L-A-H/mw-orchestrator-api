import type { Knex } from 'knex';
import type { RouteEvent } from '@moonwitness/ai-routing';
import {
  recordAiGatewayRequest,
  recordAiGatewayRequestDuration,
  recordAiGatewayTokens,
  recordAiGatewayQuotaUtilization,
  recordAiGatewayBreakerState,
} from '../observability/metrics.js';

/**
 * Opt-in routing telemetry.
 *
 * The router emits one event per attempt, including attempts it short-circuited before a network
 * call. A tenant that has not asked for request logs gets no logger at all, so there is no table
 * write and no retained metadata. A tenant that has opted in gets one metadata row per attempt.
 *
 * `RouteEvent` contains a SHA-256 prompt digest and no prompt text. That is the whole reason this
 * recorder can be installed in the hot path without creating a second copy of customer content.
 */
export interface RouteEventLogger {
  readonly record: (event: RouteEvent) => void;
  readonly flush: () => Promise<void>;
}

export async function createRouteEventLogger(
  db: Knex,
  companyId: number
): Promise<RouteEventLogger | null> {
  const setting = await db('ai_gateway_settings').where({ company_id: companyId }).first();
  if (!setting || (setting.request_logs_enabled !== 1 && setting.request_logs_enabled !== true)) {
    return null;
  }

  const pending: RouteEvent[] = [];
  let chain: Promise<void> = Promise.resolve();
  const drain = (): void => {
    chain = chain.then(async () => {
      while (pending.length > 0) {
        const event = pending.shift();
        if (!event) break;
        try {
          await db('ai_request_logs').insert({
            company_id: companyId,
            request_id: event.requestId ?? null,
            request_digest: event.requestDigest,
            provider_code: event.providerId,
            attempt: event.attempt,
            outcome: event.outcome,
            ...(event.reason === undefined ? {} : { error_class: event.reason }),
            status:
              event.outcome === 'generated'
                ? 200
                : event.reason === 'budget_exhausted'
                  ? 402
                  : event.reason === 'breaker_open'
                    ? 503
                    : event.reason === 'timeout'
                      ? 504
                      : 502,
            latency_ms: Math.max(0, Math.round(event.durationMs)),
          });
        } catch {
          // Telemetry is observational. An insert failure must never change a routed response.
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

/**
 * GenAI Semantic Convention metrics recording.
 *
 * These functions record metrics that follow OpenTelemetry GenAI semantic conventions:
 * - gen_ai.server.time_to_first_token
 * - gen_ai.server.time_per_output_token
 * - gen_ai.client.token.usage
 *
 * They also record the custom gateway_* metrics defined in metrics.ts.
 */

interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

export function createAiGatewayMetricsRecorder(companyId: number, provider: string, model: string) {
  const startTime = Date.now();
  let firstTokenRecorded = false;
  let firstTokenTimeMs: number | null = null;
  let tokenCount = 0;

  return {
    recordFirstToken() {
      if (!firstTokenRecorded) {
        firstTokenRecorded = true;
        firstTokenTimeMs = Date.now() - startTime;
        // GenAI semconv: time_to_first_token in milliseconds
        recordAiGatewayRequestDuration(companyId, provider, model, firstTokenTimeMs / 1000);
      }
    },
    recordToken() {
      tokenCount += 1;
      // GenAI semconv: time_per_output_token - record duration per token
      if (firstTokenTimeMs !== null) {
        const now = Date.now();
        const perTokenMs = (now - startTime - firstTokenTimeMs) / Math.max(1, tokenCount);
        recordAiGatewayRequestDuration(companyId, provider, model, perTokenMs / 1000);
      }
    },
    recordCompletion(outcome: string, usage?: TokenUsage) {
      const totalDurationSec = (Date.now() - startTime) / 1000;
      recordAiGatewayRequest(companyId, provider, model, outcome);
      recordAiGatewayRequestDuration(companyId, provider, model, totalDurationSec);

      if (usage) {
        if (usage.promptTokens > 0) {
          recordAiGatewayTokens(companyId, provider, model, 'input', usage.promptTokens);
        }
        if (usage.completionTokens > 0) {
          recordAiGatewayTokens(companyId, provider, model, 'output', usage.completionTokens);
        }
      }
    },
    recordQuotaUtilization(ratio: number) {
      recordAiGatewayQuotaUtilization(companyId, ratio);
    },
    recordBreakerState(state: 'closed' | 'open' | 'half_open') {
      recordAiGatewayBreakerState(provider, state);
    },
  };
}
