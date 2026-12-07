import { randomUUID } from 'node:crypto';
import { encodeSseDone, encodeSseFrame } from '@moonwitness/ai-routing';
import type {
  RoutedRequest,
  RoutedResult,
  RoutedStreamResult,
  StreamUsage,
  UnavailableReason,
} from '@moonwitness/ai-routing';
import { costMicros, correct, reserve, resolvePrice } from '@moonwitness/orm-ai-gateway';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { AiProviderRow } from '@moonwitness/orm-ai-routing';
import { createCatalogProviderQuery } from '../ai/catalog.js';
import type { AiProviderQuery } from '../plugins/ai-routing.plugin.js';
import type { AiRoutingEnvConfig } from '../config/ai-routing.js';
import { requireGatewayKey } from '../plugins/gateway-auth.plugin.js';
import { noStore } from '../http/headers.js';
import { clientError, errorBody, reasonToHttpError } from '../ai/gateway-errors.js';
import { createGatewayUsageRecorder, type GatewayUsageEvent } from '../ai/gateway-usage.js';
import { createAiGatewayMetricsRecorder } from '../ai/gateway-observability.js';
import { recordAiGatewayQuotaUtilization } from '../observability/metrics.js';
import { acquireKeySlot } from '../ai/gateway-limits.js';

/**
 * `POST /v1/chat/completions` — the customer-facing inference endpoint.
 *
 * This is the only prompt ingress in the gateway, and it always goes through the reviewed router.
 * No route here calls an upstream directly: the catalog decides which host may receive a prompt,
 * and the router applies the breaker, the budget, and the egress policy. A "small shortcut" that
 * fetched a URL from the request body would undo ADR 0005.
 *
 * A `model` value is a catalog `code`, not an upstream model name. Accepting arbitrary strings
 * would let a caller select an unreviewed destination.
 */

const MAX_MESSAGES = 100;
const MAX_CONTENT_LENGTH = 20_000;

interface ChatBody {
  [key: string]: unknown;
}

export interface GatewayChatRoutesOptions {
  readonly config: AiRoutingEnvConfig;
  /** Overrides the catalog query in isolated tests. */
  readonly providers?: AiProviderQuery;
}

interface ParsedRequest {
  readonly model: string;
  readonly prompt: string;
  readonly stream: boolean;
  readonly error?: string;
}

function parse(body: unknown): ParsedRequest {
  const stream = false;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { model: '', prompt: '', stream, error: 'body must be an object' };
  }
  const record = body as ChatBody;
  const wantsStream = record.stream === true;
  if (typeof record.model !== 'string' || !/^[a-z][a-z0-9_]{1,39}$/u.test(record.model)) {
    return { model: '', prompt: '', stream, error: 'model must be a provider code' };
  }
  if (record.stream !== undefined && typeof record.stream !== 'boolean') {
    return { model: '', prompt: '', stream, error: 'stream must be a boolean' };
  }
  if (!Array.isArray(record.messages) || record.messages.length === 0) {
    return {
      model: record.model,
      prompt: '',
      stream: wantsStream,
      error: 'messages must be a non-empty array',
    };
  }
  if (record.messages.length > MAX_MESSAGES) {
    return {
      model: record.model,
      prompt: '',
      stream: wantsStream,
      error: `at most ${MAX_MESSAGES} messages are allowed`,
    };
  }

  // The router takes one prompt. Only the final user message is forwarded; earlier messages are
  // deliberately not concatenated, because a concatenation would let a caller smuggle a system
  // prompt past the catalog's review. Multi-turn context is a later, separately reviewed feature.
  const messages: string[] = [];
  for (const entry of record.messages) {
    if (typeof entry !== 'object' || entry === null) continue;
    const message = entry as Record<string, unknown>;
    if (message.role !== 'user' || typeof message.content !== 'string') continue;
    if (message.content.length > MAX_CONTENT_LENGTH) {
      return {
        model: record.model,
        prompt: '',
        stream: wantsStream,
        error: 'message content is too long',
      };
    }
    messages.push(message.content);
  }
  if (messages.length === 0) {
    return {
      model: record.model,
      prompt: '',
      stream: wantsStream,
      error: 'at least one user message is required',
    };
  }

  return {
    model: record.model,
    prompt: messages[messages.length - 1] as string,
    stream: wantsStream,
  };
}

export const gatewayChatRoutes: FastifyPluginAsync<GatewayChatRoutesOptions> = async (
  fastify,
  options
) => {
  const catalog = options.providers ?? createCatalogProviderQuery(fastify.db);

  // Only the ai-routing Fastify plugin creates the runtime. Tests that register this route
  // directly must decorate `fastify.ai` themselves (see gateway-* test setup).

  fastify.post(
    '/v1/chat/completions',
    { handlerTimeout: 300_000 }, // non-streaming inference may take up to five minutes; SSE path calls reply.hijack()
    async (request: FastifyRequest, reply: FastifyReply) => {
      noStore(reply);
      const key = await requireGatewayKey(request, reply);
      if (!key) return reply;

      const releaseSlot = await acquireKeySlot(fastify.db, key.keyId, key.concurrencyLimit);
      if (!releaseSlot) {
        return reply
          .code(429)
          .header('Retry-After', '1')
          .send({
            error: {
              code: 'concurrency_limit_exceeded',
              message: 'This key has reached its concurrent request limit.',
            },
          });
      }
      // Ensure the slot is released when the HTTP response finishes (JSON) or the client disconnects.
      // The release is one-shot and async: a raw Node event cannot await a rejected promise, so a
      // failed DELETE is logged rather than silently discarded.
      const release = () => {
        void releaseSlot().catch((error: unknown) => {
          fastify.log.error({ error }, 'Failed to release gateway concurrency slot');
        });
      };
      reply.raw.once('finish', release);
      reply.raw.once('close', release);

      // A client-supplied Idempotency-Key makes retries safe: two requests with the same key
      // produce one usage row and one charge. The value is bounded and checked before use.
      const headerKey = request.headers['idempotency-key'];
      const suppliedKey = Array.isArray(headerKey) ? headerKey[0] : headerKey;
      const idempotencyKey =
        suppliedKey !== undefined && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u.test(suppliedKey)
          ? suppliedKey
          : undefined;
      const requestId = idempotencyKey ?? `chatcmpl-${randomUUID()}`;
      const startedAt = Date.now();
      const recorder = createGatewayUsageRecorder({
        db: fastify.db,
        companyId: key.companyId,
        onError: (error) =>
          fastify.log.warn(
            {
              requestId,
              companyId: key.companyId,
              error: error instanceof Error ? error.message : 'unknown',
            },
            'Gateway usage insert failed or was a duplicate'
          ),
        onUsageMissing: ({ requestId: id, estimatedCostMicros }) =>
          fastify.log.warn(
            { requestId: id, companyId: key.companyId, estimatedCostMicros },
            'Provider omitted usage; cost was estimated and flagged'
          ),
      });

      const parsed = parse(request.body);
      if (parsed.error !== undefined) {
        return reply.code(400).send(errorBody(clientError(parsed.error)));
      }
      if (key.scopes.length > 0 && !key.scopes.includes(parsed.model)) {
        return reply.code(400).send(errorBody(clientError('model is not allowed for this key')));
      }

      // Resolve the model against the same merged catalog the router uses. A global row and a
      // company override with the same code collapse to one entry before this check.
      const rows: readonly AiProviderRow[] = await catalog.rows(key.companyId);
      const selected = rows.find((row) => row.code === parsed.model && row.enabled);
      if (!selected) {
        return reply.code(400).send(errorBody(clientError('unknown or disabled model')));
      }

      type UsageOutcome = GatewayUsageEvent['outcome'];
      const recordUsage = async (input: {
        readonly outcome: UsageOutcome;
        readonly costMicros: number;
        readonly promptTokens?: number | null;
        readonly completionTokens?: number | null;
        readonly providerCode?: string;
        readonly requestDigest?: string;
        readonly usageMissing?: boolean;
      }): Promise<void> => {
        recorder.record({
          apiKeyId: key.keyId,
          requestId,
          providerCode: input.providerCode ?? selected.code,
          model: selected.model ?? null,
          promptTokens: input.promptTokens ?? null,
          completionTokens: input.completionTokens ?? null,
          costMicros: input.costMicros,
          outcome: input.outcome,
          durationMs: Math.max(0, Date.now() - startedAt),
          requestDigest: input.requestDigest ?? '',
          usageMissing: input.usageMissing ?? false,
        });
        await recorder.flush();
      };

      // Price and reserve before touching the provider. Fail closed when no price is configured:
      // a missing price is an operator error, not a free request. The caller must have a valid
      // price row in force before the gateway will route the prompt.
      const nowIso = new Date().toISOString();
      const price = await resolvePrice(fastify.db, {
        providerCode: selected.code,
        model: selected.model ?? parsed.model,
        at: nowIso,
      });
      if (price === null) {
        await recordUsage({ outcome: 'pricing_unavailable', costMicros: 0 });
        return reply
          .code(400)
          .send(
            errorBody(
              clientError('The requested model has no configured price.', 'pricing_unavailable')
            )
          );
      }
      // The estimate deliberately over-books: prompt length divided by four plus the provider's
      // response cap (or 1024 tokens when none is set). A reservation that is too high is corrected
      // down after the response; one that is too low would let a request exceed the cap.
      const estimateTokens =
        Math.ceil(parsed.prompt.length / 4) + (selected.response_limit ?? 1024);
      const estimate = costMicros(price, estimateTokens, 0);
      const held = await reserve(fastify.db, { companyId: key.companyId }, estimate);
      if (!held) {
        await recordUsage({ outcome: 'quota_exceeded', costMicros: 0 });
        const mapped = reasonToHttpError('quota_exceeded');
        return reply
          .code(mapped.status)
          .header('Retry-After', String(mapped.retryAfterSeconds ?? 3600))
          .send(errorBody(mapped));
      }

      // Record quota utilization (reserved / limit)
      const quotaRatio = held.remainingMicros / (held.limitMicros || 1);
      recordAiGatewayQuotaUtilization(key.companyId, 1 - quotaRatio);

      // GenAI semconv metrics recorder
      const metricsRecorder = createAiGatewayMetricsRecorder(
        key.companyId,
        selected.code,
        selected.model ?? parsed.model
      );

      const settleQuota = async (actual: number): Promise<void> => {
        await correct(
          fastify.db,
          { companyId: key.companyId, periodId: held.periodId },
          estimate,
          actual
        );
      };

      const runtime = fastify.ai;

      if (parsed.stream) {
        // Headers go out before the first token. From this point on an upstream failure can only be
        // reported as a frame, not as an HTTP status — that is inherent to streaming and is why the
        // router settles the breaker exactly once inside the generator.
        // Hijack hands the raw socket to this handler. Without it Fastify would try to serialise
        // the return value after `raw.end()` and could overwrite the headers already on the wire.
        reply.hijack();
        reply.raw.statusCode = 200;
        reply.raw.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        reply.raw.setHeader('Cache-Control', 'no-store');
        reply.raw.setHeader('Connection', 'keep-alive');
        // Nginx and Coolify's proxy both buffer by default, which turns a token stream into one
        // large response at the end. This header opts out on the proxy side.
        reply.raw.setHeader('X-Accel-Buffering', 'no');
        // Headers are flushed only after the router picks a provider. A fallback can change the
        // serving provider before the first token, and an already-flushed header cannot be fixed.

        const abort = new AbortController();
        // IncomingMessage 'close' can fire after its body is consumed, so only its 'aborted'
        // event indicates an interrupted request. Also watch the outgoing socket for a client that
        // disconnects while the response stream is active.
        request.raw.on('aborted', () => abort.abort());
        reply.raw.on('close', () => {
          if (!reply.raw.writableEnded) abort.abort();
        });

        let streamed: RoutedStreamResult;
        try {
          streamed = await runtime.generateStreamForCompany(
            key.companyId,
            { prompt: parsed.prompt, requestId, providerCode: selected.code },
            { signal: abort.signal }
          );
        } catch {
          // A validation failure is a client error, but the headers are already committed as a
          // stream, so it can only be reported as a frame.
          await settleQuota(0);
          await recordUsage({ outcome: 'invalid_response', costMicros: 0 });
          reply.raw.setHeader('X-MW-Provider', 'none');
          reply.raw.flushHeaders?.();
          reply.raw.write(
            encodeSseFrame({
              error: { code: 'invalid_request', message: 'The request could not be sent.' },
            })
          );
          reply.raw.end(encodeSseDone());
          return reply;
        }

        if (streamed.status !== 'stream') {
          await settleQuota(0);
          const failureReason =
            streamed.status === 'unavailable' ? streamed.reason : 'provider_unreachable';
          await recordUsage({ outcome: failureReason, costMicros: 0 });
          const mapped = reasonToHttpError(failureReason);
          if (mapped.retryAfterSeconds !== undefined) {
            reply.raw.setHeader('Retry-After', String(mapped.retryAfterSeconds));
          }
          reply.raw.setHeader('X-MW-Provider', 'none');
          reply.raw.flushHeaders?.();
          reply.raw.write(
            encodeSseFrame({ error: { code: mapped.code, message: mapped.message } })
          );
          reply.raw.end(encodeSseDone());
          return reply;
        }

        reply.raw.setHeader('X-MW-Provider', streamed.providerId ?? selected.code);
        reply.raw.flushHeaders?.();

        const completionId = requestId;
        const created = Math.floor(Date.now() / 1000);
        let usage: StreamUsage | undefined;
        let streamFailure: UnavailableReason | undefined;
        let writeError: Error | undefined;
        let firstTokenSent = false;

        // Listen for write errors (client disconnect during stream)
        reply.raw.on('error', (err) => {
          writeError = err;
        });

        try {
          for await (const event of streamed.events) {
            if (event.type === 'delta') {
              if (!firstTokenSent) {
                firstTokenSent = true;
                metricsRecorder.recordFirstToken();
              }
              metricsRecorder.recordToken();
              reply.raw.write(
                encodeSseFrame({
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: selected.model ?? parsed.model,
                  choices: [{ index: 0, delta: { content: event.text }, finish_reason: null }],
                })
              );
            } else if (event.type === 'usage') {
              usage = event.usage;
              reply.raw.write(encodeSseFrame({ object: 'usage', usage: event.usage }));
            } else if (event.type === 'error') {
              streamFailure = event.reason;
              const mapped = reasonToHttpError(event.reason);
              reply.raw.write(
                encodeSseFrame({ error: { code: mapped.code, message: mapped.message } })
              );
            } else {
              reply.raw.write(encodeSseDone());
            }
          }
        } catch {
          // A broken wire is a provider failure; the router has already settled the breaker.
          streamFailure = 'provider_unreachable';
          const mapped = reasonToHttpError('provider_unreachable');
          reply.raw.write(
            encodeSseFrame({ error: { code: mapped.code, message: mapped.message } })
          );
          reply.raw.write(encodeSseDone());
          // Don't return here - let finally handle settleQuota and recordUsage
        } finally {
          // Always settle quota and record usage, even on mid-stream error or client disconnect
          const streamCost =
            price === null || usage === undefined
              ? 0
              : costMicros(price, usage.prompt_tokens ?? null, usage.completion_tokens ?? null);
          await settleQuota(streamCost);

          // Use streamFailure if set, otherwise 'generated'
          const outcome = streamFailure ?? (writeError ? 'provider_unreachable' : 'generated');
          await recordUsage({
            outcome,
            costMicros: streamCost,
            promptTokens: usage?.prompt_tokens ?? null,
            completionTokens: usage?.completion_tokens ?? null,
            providerCode: streamed.providerId ?? selected.code,
            requestDigest: streamed.requestDigest ?? '',
            usageMissing: usage === undefined && outcome === 'generated',
          });
          if (!reply.raw.writableEnded) {
            reply.raw.end();
          }
        }
        return;
      }

      let result;
      const nonStreamMetrics = createAiGatewayMetricsRecorder(
        key.companyId,
        selected.code,
        selected.model ?? parsed.model
      );
      try {
        result = await runtime.generateForCompany(key.companyId, {
          prompt: parsed.prompt,
          requestId,
          providerCode: selected.code,
        });
        if (result.status === 'generated' && result.usage) {
          nonStreamMetrics.recordCompletion('generated', {
            promptTokens: result.usage.prompt_tokens ?? 0,
            completionTokens: result.usage.completion_tokens ?? 0,
          });
        } else {
          nonStreamMetrics.recordCompletion('generated');
        }
      } catch (error) {
        // Validation errors from the router are client errors (for example an over-long prompt);
        // everything else is an upstream failure. The message never includes the prompt.
        nonStreamMetrics.recordCompletion('provider_unreachable');
        if (error instanceof TypeError) {
          await settleQuota(0);
          await recordUsage({ outcome: 'invalid_response', costMicros: 0 });
          return reply.code(400).send(errorBody(clientError(error.message)));
        }
        await settleQuota(0);
        await recordUsage({ outcome: 'provider_unreachable', costMicros: 0 });
        const mapped = reasonToHttpError('provider_unreachable');
        if (mapped.retryAfterSeconds !== undefined) {
          reply.header('Retry-After', String(mapped.retryAfterSeconds));
        }
        return reply.code(mapped.status).send(errorBody(mapped));
      }
      if (result.status !== 'generated') {
        await settleQuota(0);
        const failureReason =
          result.status === 'unavailable' ? result.reason : 'provider_unreachable';
        nonStreamMetrics.recordCompletion(failureReason);
        await recordUsage({
          outcome: failureReason,
          costMicros: 0,
        });
        const mapped = reasonToHttpError(failureReason);
        if (mapped.retryAfterSeconds !== undefined) {
          reply.header('Retry-After', String(mapped.retryAfterSeconds));
        }
        return reply.code(mapped.status).send(errorBody(mapped));
      }

      nonStreamMetrics.recordCompletion(
        'generated',
        result.usage
          ? {
              promptTokens: result.usage.prompt_tokens ?? 0,
              completionTokens: result.usage.completion_tokens ?? 0,
            }
          : undefined
      );

      const actual =
        price === null || result.usage === undefined
          ? 0
          : costMicros(
              price,
              result.usage.prompt_tokens ?? null,
              result.usage.completion_tokens ?? null
            );
      await settleQuota(actual);
      await recordUsage({
        outcome: 'generated',
        costMicros: actual,
        promptTokens: result.usage?.prompt_tokens ?? null,
        completionTokens: result.usage?.completion_tokens ?? null,
        providerCode: result.providerId ?? selected.code,
        requestDigest: result.requestDigest ?? '',
        usageMissing: result.usage === undefined,
      });
      reply.header('X-MW-Cost-Micros', String(actual));
      reply.header('X-MW-Provider', result.providerId ?? selected.code);
      return reply.send({
        id: requestId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'model' in result && typeof result.model === 'string' ? result.model : parsed.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: result.text },
            finish_reason: 'stop',
          },
        ],
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      });
    }
  );
};
