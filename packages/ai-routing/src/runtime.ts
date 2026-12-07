import { createBreaker, createLedger } from './ledger.js';
import { assertAllowedEndpoint, toEndpoint } from './policy.js';
import { promptDigest } from './digest.js';
import { parseSseChunk, SSE_DONE } from './stream.js';
import {
  dialectExtract,
  dialectRequest,
  dialectRequestUrl,
  extractUsage,
  DIALECTS,
} from './wire.js';
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_PRIORITY,
  DEFAULT_STREAM_IDLE_MS,
  DEFAULT_STREAM_TOTAL_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_PROMPT_LENGTH,
  MAX_RESPONSE_LENGTH,
  MAX_TIMEOUT_MS,
  type AiRoutingConfig,
  type ProviderConfig,
  type ProviderStats,
  type RouteEvent,
  type RoutedRequest,
  type RoutedResult,
  type RoutedRuntime,
  type RoutedStreamResult,
  type StreamEvent,
  type StreamUsage,
  type UnavailableReason,
  type WireDialect,
} from './types.js';

/**
 * Hosted providers are the common case, so an unset dialect means the chat-completions shape.
 * A row that wants this repository's own runner has to say `moonwitness` explicitly.
 */
export const DEFAULT_DIALECT: WireDialect = 'openai';

export interface RuntimeDeps {
  readonly fetch: typeof fetch;
  readonly now: () => number;
}

/** A provider with its endpoint already parsed, so the hot path never re-parses. */
interface ResolvedProvider extends Omit<ProviderConfig, 'endpoint'> {
  readonly endpoint: URL;
}

interface ProviderState {
  requests: number;
  failures: number;
  cost: number;
}

/**
 * Validates the whole configuration, including egress. Only the provider list may be empty,
 * and only when routing is disabled: a wrong `egress` value must surface at construction time
 * rather than waiting for someone to switch routing on in a different environment.
 */
function validateConfig(config: AiRoutingConfig): readonly ResolvedProvider[] {
  if (config.mode !== 'disabled' && config.mode !== 'routed') {
    throw new TypeError('routing mode must be disabled or routed');
  }
  if (config.egress !== 'loopback' && config.egress !== 'allowlist') {
    throw new TypeError('egress must be loopback or allowlist');
  }
  if (
    !Number.isInteger(config.timeoutMs) ||
    config.timeoutMs < 100 ||
    config.timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new TypeError(`timeoutMs must be an integer from 100 to ${MAX_TIMEOUT_MS}`);
  }
  const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError('maxAttempts must be a positive integer');
  }
  const allowedHosts = config.allowedHosts ?? [];
  if (config.egress === 'allowlist' && allowedHosts.length === 0) {
    throw new TypeError('allowedHosts is required when egress is allowlist');
  }
  if (config.providers.length === 0) {
    if (config.mode === 'routed') {
      throw new TypeError('at least one provider is required when routing is enabled');
    }
    return [];
  }
  const ids = new Set<string>();
  const resolved: ResolvedProvider[] = [];
  for (const provider of config.providers) {
    if (provider.id.trim().length === 0) throw new TypeError('provider id must not be empty');
    if (ids.has(provider.id)) throw new TypeError(`duplicate provider id: ${provider.id}`);
    ids.add(provider.id);
    const endpoint = toEndpoint(provider.endpoint, provider.id);
    assertAllowedEndpoint(endpoint, config.egress, allowedHosts);
    if (
      provider.dialect !== undefined &&
      !(DIALECTS as readonly string[]).includes(provider.dialect)
    ) {
      throw new TypeError(`provider ${provider.id} dialect must be one of: ${DIALECTS.join(', ')}`);
    }
    // A key is either absent or non-empty. An empty string would produce `Bearer ` on the wire,
    // which some providers accept as "no key" and others reject with an opaque 401; refusing it
    // here turns a confusing runtime failure into a startup error.
    if (provider.apiKey !== undefined && provider.apiKey.trim().length === 0) {
      throw new TypeError(`provider ${provider.id} apiKey must be omitted rather than empty`);
    }
    if (provider.apiKey !== undefined && /[\r\n]/u.test(provider.apiKey)) {
      throw new TypeError(`provider ${provider.id} apiKey must not contain line breaks`);
    }
    if (
      provider.maxTokens !== undefined &&
      (!Number.isInteger(provider.maxTokens) || provider.maxTokens < 1)
    ) {
      throw new TypeError(`provider ${provider.id} maxTokens must be a positive integer`);
    }
    if (
      provider.timeoutMs !== undefined &&
      (!Number.isInteger(provider.timeoutMs) ||
        provider.timeoutMs < 100 ||
        provider.timeoutMs > MAX_TIMEOUT_MS)
    ) {
      throw new TypeError(`provider ${provider.id} timeoutMs is out of range`);
    }
    resolved.push({ ...provider, endpoint });
  }
  return resolved;
}

/** Shared prompt validation for both the buffered and streaming paths. */
function validatePrompt(request: RoutedRequest): void {
  if (
    typeof request.prompt !== 'string' ||
    request.prompt.trim().length === 0 ||
    request.prompt.length > MAX_PROMPT_LENGTH
  ) {
    throw new TypeError(`prompt must contain 1-${MAX_PROMPT_LENGTH} characters`);
  }
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** The `choices[0].delta.content` of one OpenAI stream payload; undefined when absent. */
function openAiDelta(record: Record<string, unknown>): string | undefined {
  const choices = record.choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first: unknown = choices[0];
  if (typeof first !== 'object' || first === null) return undefined;
  const delta = (first as Record<string, unknown>).delta;
  if (typeof delta !== 'object' || delta === null) return undefined;
  const content = (delta as Record<string, unknown>).content;
  return typeof content === 'string' && content.length > 0 ? content : undefined;
}

function orderProviders(
  providers: readonly ResolvedProvider[],
  strategy: AiRoutingConfig['strategy'],
  cursor: number
): readonly ResolvedProvider[] {
  const list = [...providers];
  if (strategy === 'cheapest') {
    list.sort(
      (left, right) =>
        (left.costPerRequest ?? 0) - (right.costPerRequest ?? 0) ||
        (left.priority ?? DEFAULT_PRIORITY) - (right.priority ?? DEFAULT_PRIORITY) ||
        left.id.localeCompare(right.id)
    );
    return list;
  }
  if (strategy === 'round_robin' && list.length > 1) {
    const offset = cursor % list.length;
    return [...list.slice(offset), ...list.slice(0, offset)];
  }
  list.sort(
    (left, right) =>
      (left.priority ?? DEFAULT_PRIORITY) - (right.priority ?? DEFAULT_PRIORITY) ||
      left.id.localeCompare(right.id)
  );
  return list;
}

export function createRoutedRuntime(
  config: AiRoutingConfig,
  deps: Partial<RuntimeDeps> = {}
): RoutedRuntime {
  const providers = validateConfig(config);
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  const breaker = createBreaker(config.breaker, now);
  const ledger = createLedger(config.budget);
  const state = new Map<string, ProviderState>();
  const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  let cursor = 0;

  function providerState(providerId: string): ProviderState {
    const existing = state.get(providerId);
    if (existing) return existing;
    const created: ProviderState = { requests: 0, failures: 0, cost: 0 };
    state.set(providerId, created);
    return created;
  }

  /**
   * Telemetry is observational: a throwing reporter must never change the outcome of a request
   * that has already been paid for, nor corrupt the counters.
   */
  function emit(event: RouteEvent): void {
    try {
      config.onRoute?.(event);
    } catch {
      // Deliberately swallowed; see doc comment above.
    }
  }

  /** Records a settled attempt exactly once. Every attempt path funnels through here. */
  function settle(
    provider: ResolvedProvider,
    cost: number,
    failure: UnavailableReason | undefined,
    attempt: number,
    startedAt: number,
    requestDigest: string,
    requestId: string | undefined
  ): void {
    const stats = providerState(provider.id);
    stats.requests += 1;
    stats.cost += cost;
    if (failure === undefined) {
      breaker.success(provider.id);
      emit({
        providerId: provider.id,
        attempt,
        outcome: 'generated',
        durationMs: now() - startedAt,
        requestDigest,
        ...(requestId === undefined ? {} : { requestId }),
      });
      return;
    }
    stats.failures += 1;
    breaker.fail(provider.id);
    emit({
      providerId: provider.id,
      attempt,
      outcome: 'failed',
      reason: failure,
      durationMs: now() - startedAt,
      requestDigest,
      ...(requestId === undefined ? {} : { requestId }),
    });
  }

  /**
   * Providers eligible for this request: breaker-closed, and — when the caller pinned one — only
   * that provider. A pinned provider missing from the configuration yields an empty list, which
   * the caller turns into `unavailable`; serving a different destination than the one requested
   * would break the model a customer selected.
   */
  function availableProviders(request: RoutedRequest): readonly ResolvedProvider[] {
    const pinned =
      request.providerCode === undefined
        ? providers
        : providers.filter((provider) => provider.id === request.providerCode);
    return pinned.filter((provider) => breaker.allow(provider.id));
  }

  /** Emits one `breaker_open` event per configured provider and returns the short-circuit. */
  function breakerOpen(
    candidates: readonly ResolvedProvider[],
    requestDigest: string
  ): { status: 'unavailable'; reason: UnavailableReason } {
    // Distinguish "every circuit is open" from "a provider failed on the wire". They look
    // the same to a caller, but an operator needs to know that waiting is the only remedy.
    for (const provider of candidates) {
      emit({
        providerId: provider.id,
        attempt: 0,
        outcome: 'failed',
        reason: 'breaker_open',
        durationMs: 0,
        requestDigest,
      });
    }
    return { status: 'unavailable', reason: 'provider_unreachable' };
  }

  return {
    async generate(request: RoutedRequest): Promise<RoutedResult> {
      if (config.mode === 'disabled') return { status: 'disabled' };
      validatePrompt(request);

      const requestDigest = promptDigest(request.prompt);
      const candidates =
        request.providerCode === undefined
          ? providers
          : providers.filter((provider) => provider.id === request.providerCode);
      if (candidates.length === 0) {
        return { status: 'unavailable', reason: 'provider_unreachable' };
      }
      const available = availableProviders(request);
      if (available.length === 0) return breakerOpen(candidates, requestDigest);

      const ordered = orderProviders(available, config.strategy, cursor);
      cursor += 1;

      let lastReason: UnavailableReason | undefined;
      const attempts = Math.min(maxAttempts, ordered.length);

      for (let index = 0; index < attempts; index += 1) {
        const provider = ordered[index];
        if (!provider) break;
        const cost = provider.costPerRequest ?? 0;
        if (!ledger.tryConsume(provider.id, cost)) {
          lastReason = 'provider_unreachable';
          emit({
            providerId: provider.id,
            attempt: index + 1,
            outcome: 'failed',
            reason: 'budget_exhausted',
            durationMs: 0,
            requestDigest,
            ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
          });
          break;
        }

        const startedAt = now();
        const timeoutMs = provider.timeoutMs ?? config.timeoutMs;
        const dialect = provider.dialect ?? DEFAULT_DIALECT;
        const { body, headers } = dialectRequest(
          dialect,
          {
            prompt: request.prompt,
            ...(provider.model === undefined ? {} : { model: provider.model }),
            ...(provider.apiKey === undefined ? {} : { apiKey: provider.apiKey }),
          },
          provider.maxTokens === undefined ? {} : { maxTokens: provider.maxTokens }
        );

        let outcome: { text: string; usage?: StreamUsage } | { failure: UnavailableReason };
        try {
          const response = await fetchImpl(dialectRequestUrl(provider.endpoint, dialect), {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
            redirect: 'error',
          });

          if (!response.ok) {
            outcome = { failure: 'provider_unreachable' };
          } else {
            const payload: unknown = await response.json();
            const extracted = dialectExtract(dialect, payload);
            outcome =
              'text' in extracted
                ? {
                    text: extracted.text,
                    ...(extracted.usage === undefined ? {} : { usage: extracted.usage }),
                  }
                : { failure: 'invalid_response' };
          }
        } catch (error) {
          outcome = { failure: isTimeoutError(error) ? 'timeout' : 'provider_unreachable' };
        }

        if ('text' in outcome) {
          settle(provider, cost, undefined, index + 1, startedAt, requestDigest, request.requestId);
          return {
            status: 'generated',
            text: outcome.text,
            providerId: provider.id,
            requestDigest,
            ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
          };
        }
        settle(
          provider,
          cost,
          outcome.failure,
          index + 1,
          startedAt,
          requestDigest,
          request.requestId
        );
        lastReason = outcome.failure;
      }

      return { status: 'unavailable', reason: lastReason ?? 'provider_unreachable' };
    },

    async generateStream(
      request: RoutedRequest,
      options: { readonly signal?: AbortSignal } = {}
    ): Promise<RoutedStreamResult> {
      if (config.mode === 'disabled') return { status: 'disabled' };
      validatePrompt(request);

      const requestDigest = promptDigest(request.prompt);
      const candidates =
        request.providerCode === undefined
          ? providers
          : providers.filter((provider) => provider.id === request.providerCode);
      if (candidates.length === 0) {
        return { status: 'unavailable', reason: 'provider_unreachable' };
      }
      const available = availableProviders(request);
      if (available.length === 0) return breakerOpen(candidates, requestDigest);

      const ordered = orderProviders(available, config.strategy, cursor);
      cursor += 1;

      let lastReason: UnavailableReason | undefined;
      const attempts = Math.min(maxAttempts, ordered.length);

      for (let index = 0; index < attempts; index += 1) {
        const provider = ordered[index];
        if (!provider) break;
        const cost = provider.costPerRequest ?? 0;
        if (!ledger.tryConsume(provider.id, cost)) {
          lastReason = 'provider_unreachable';
          emit({
            providerId: provider.id,
            attempt: index + 1,
            outcome: 'failed',
            reason: 'budget_exhausted',
            durationMs: 0,
            requestDigest,
            ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
          });
          break;
        }

        const startedAt = now();
        const timeoutMs = provider.timeoutMs ?? config.timeoutMs;
        const dialect = provider.dialect ?? DEFAULT_DIALECT;
        const { body, headers } = dialectRequest(
          dialect,
          {
            prompt: request.prompt,
            ...(provider.model === undefined ? {} : { model: provider.model }),
            ...(provider.apiKey === undefined ? {} : { apiKey: provider.apiKey }),
          },
          {
            ...(provider.maxTokens === undefined ? {} : { maxTokens: provider.maxTokens }),
            stream: true,
          }
        );

        // The caller's disconnect must reach the upstream socket, so a local controller fans in
        // the caller signal and our own idle/total timers.
        const upstream = new AbortController();
        const forwardAbort = (): void => upstream.abort();
        if (options.signal?.aborted === true) upstream.abort();
        options.signal?.addEventListener('abort', forwardAbort, { once: true });
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const armIdle = (): void => {
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => upstream.abort(), DEFAULT_STREAM_IDLE_MS);
        };
        const totalTimer = setTimeout(
          () => upstream.abort(),
          Math.max(timeoutMs, DEFAULT_STREAM_TOTAL_MS)
        );
        const cleanup = (): void => {
          clearTimeout(totalTimer);
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          options.signal?.removeEventListener('abort', forwardAbort);
        };

        let settled = false;
        const settleOnce = (failure: UnavailableReason | undefined): void => {
          if (settled) return;
          settled = true;
          cleanup();
          settle(provider, cost, failure, index + 1, startedAt, requestDigest, request.requestId);
        };

        let response: Response;
        try {
          response = await fetchImpl(dialectRequestUrl(provider.endpoint, dialect), {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: upstream.signal,
            redirect: 'error',
          });
        } catch (error) {
          const failure: UnavailableReason = isTimeoutError(error)
            ? 'timeout'
            : 'provider_unreachable';
          settleOnce(failure);
          lastReason = failure;
          continue;
        }

        if (!response.ok || response.body === null) {
          const failure: UnavailableReason = response.ok
            ? 'invalid_response'
            : 'provider_unreachable';
          settleOnce(failure);
          lastReason = failure;
          continue;
        }

        // From here the provider has accepted. The generator owns the reader, the timers, and the
        // single settlement: success when the consumer stops (done, client disconnect, or normal
        // end), provider failure only when the wire actually breaks mid-stream.
        const reader = response.body.getReader();
        const events = (async function* (): AsyncGenerator<StreamEvent> {
          const decoder = new TextDecoder();
          let buffer = '';
          let usage: StreamUsage | undefined;
          let emitted = 0;
          let finished = false;
          let brokenReason: UnavailableReason | undefined;
          try {
            while (!finished) {
              armIdle();
              let chunk: { readonly done: boolean; readonly value?: Uint8Array };
              try {
                chunk = await reader.read();
              } catch (error) {
                if (options.signal?.aborted === true) return; // client left; not a provider fault
                brokenReason = isTimeoutError(error) ? 'timeout' : 'provider_unreachable';
                yield { type: 'error', reason: brokenReason };
                return;
              }
              if (chunk.done === true) break;
              buffer += decoder.decode(chunk.value, { stream: true });
              const parsed = parseSseChunk(buffer);
              buffer = parsed.rest;
              for (const frame of parsed.frames) {
                if (frame.data === SSE_DONE) {
                  finished = true;
                  continue;
                }
                let payload: unknown;
                try {
                  payload = JSON.parse(frame.data);
                } catch {
                  continue;
                }
                if (typeof payload !== 'object' || payload === null) continue;
                const record = payload as Record<string, unknown>;
                const reported = extractUsage(record.usage);
                if (reported !== undefined) usage = reported;
                const delta = openAiDelta(record);
                if (delta !== undefined) {
                  emitted += delta.length;
                  if (emitted > MAX_RESPONSE_LENGTH) {
                    brokenReason = 'invalid_response';
                    yield { type: 'error', reason: brokenReason };
                    return;
                  }
                  yield { type: 'delta', text: delta };
                }
              }
            }
            if (usage !== undefined) yield { type: 'usage', usage };
            yield { type: 'done', providerId: provider.id, durationMs: now() - startedAt };
          } finally {
            settleOnce(brokenReason);
            await reader.cancel().catch(() => undefined);
          }
        })();

        return { status: 'stream', providerId: provider.id, requestDigest, events };
      }

      return { status: 'unavailable', reason: lastReason ?? 'provider_unreachable' };
    },

    stats(): readonly ProviderStats[] {
      return providers
        .map((provider) => {
          const entry = providerState(provider.id);
          return {
            providerId: provider.id,
            requests: entry.requests,
            failures: entry.failures,
            consecutiveFailures: breaker.consecutiveFailures(provider.id),
            openUntil: breaker.openUntil(provider.id),
            cost: entry.cost,
          };
        })
        .sort((left, right) => left.providerId.localeCompare(right.providerId));
    },
  };
}

export const routingDefaults = {
  timeoutMs: DEFAULT_TIMEOUT_MS,
  maxAttempts: DEFAULT_MAX_ATTEMPTS,
} as const;
