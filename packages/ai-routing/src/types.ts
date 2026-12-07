export type AiRoutingMode = 'disabled' | 'routed';

export type EgressMode = 'loopback' | 'allowlist';

export type RoutingStrategy = 'priority' | 'round_robin' | 'cheapest';

export type UnavailableReason = 'timeout' | 'provider_unreachable' | 'invalid_response';

/**
 * Telemetry reasons are wider than the public result. `budget_exhausted` and `breaker_open`
 * short-circuit before a request reaches a provider, but an operator needs to distinguish them
 * from a provider that failed on the wire. `LocalAiResult` deliberately keeps its three-value
 * contract — changing it would change every 503 a caller already handles.
 */
export type RouteOutcomeReason = UnavailableReason | 'budget_exhausted' | 'breaker_open';

/**
 * How a provider expects to be called. `moonwitness` is the local runtime's own contract;
 * `openai` is the chat-completions shape every hosted provider speaks.
 */
export type WireDialect = 'moonwitness' | 'openai';

export interface ProviderConfig {
  readonly id: string;
  /** A URL, or a string that parses as one. Validated at construction time. */
  readonly endpoint: URL | string;
  readonly model?: string;
  /** Defaults to `openai`: the common case is a hosted provider, not this repository's runner. */
  readonly dialect?: WireDialect;
  /**
   * Bearer token for this provider. Resolved from the environment by the caller and held only
   * for the lifetime of the config; it is never written to a log, a ledger, or a response.
   */
  readonly apiKey?: string;
  readonly maxTokens?: number;
  readonly priority?: number;
  readonly costPerRequest?: number;
  readonly timeoutMs?: number;
}

export interface BreakerConfig {
  readonly failureThreshold: number;
  readonly cooldownMs: number;
}

export interface BudgetConfig {
  readonly maxRequests: number;
  readonly maxCost?: number;
}

export interface AiRoutingConfig {
  readonly mode: AiRoutingMode;
  readonly egress: EgressMode;
  readonly allowedHosts?: readonly string[];
  readonly providers: readonly ProviderConfig[];
  readonly strategy?: RoutingStrategy;
  readonly maxAttempts?: number;
  readonly timeoutMs: number;
  readonly breaker?: BreakerConfig;
  readonly budget?: BudgetConfig;
  readonly onRoute?: (event: RouteEvent) => void;
}

export interface RouteEvent {
  readonly providerId: string;
  readonly attempt: number;
  readonly outcome: 'generated' | 'failed';
  readonly reason?: RouteOutcomeReason;
  readonly durationMs: number;
  /**
   * SHA-256 of the prompt. The telemetry callback is installed when a runtime is built, long
   * before any prompt exists, so this is the only race-free way for it to identify a request.
   */
  readonly requestDigest: string;
  /** Mirrors `RoutedRequest.requestId` when the caller supplied one. */
  readonly requestId?: string;
}

export interface ProviderStats {
  readonly providerId: string;
  readonly requests: number;
  readonly failures: number;
  readonly consecutiveFailures: number;
  readonly openUntil: number;
  readonly cost: number;
}

export interface RoutedRequest {
  readonly prompt: string;
  /**
   * Opaque id from the calling surface. It travels through every `RouteEvent` of this request so
   * a gateway can correlate router telemetry with its own request ledger.
   */
  readonly requestId?: string;
  /**
   * Restrict routing to one provider id (a catalog code for the gateway). When the id names no
   * configured provider the request is unavailable rather than silently falling back to a
   * different destination — the gateway promised this caller that specific model.
   */
  readonly providerCode?: string;
}

/** Token counts as a provider reported them. Absent fields were not sent, not zero. */
export interface StreamUsage {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly total_tokens?: number;
}

export type RoutedResult =
  | { status: 'disabled' }
  | { status: 'unavailable'; reason: UnavailableReason }
  | {
      status: 'generated';
      text: string;
      /** The provider that served the request; a fallback changes it from the configured order. */
      readonly providerId: string;
      readonly requestDigest: string;
      /** Present only when the provider reported usage. */
      readonly usage?: StreamUsage;
    };

/**
 * One unit of a token stream. `done` is emitted exactly once by the runtime; a provider that
 * ends without a terminator still gets a synthetic `done` so a consumer's loop always exits
 * through a value, not an exception. `error` is terminal and only ever follows deltas — a
 * failure before the first byte still falls back to another provider instead of surfacing here.
 */
export type StreamEvent =
  | { readonly type: 'delta'; readonly text: string }
  | { readonly type: 'usage'; readonly usage: StreamUsage }
  | { readonly type: 'done'; readonly providerId: string; readonly durationMs: number }
  | { readonly type: 'error'; readonly reason: UnavailableReason };

export type RoutedStreamResult =
  | { status: 'disabled' }
  | { status: 'unavailable'; reason: UnavailableReason }
  | {
      status: 'stream';
      readonly providerId: string;
      readonly requestDigest: string;
      readonly events: AsyncIterable<StreamEvent>;
    };

export interface RoutedRuntime {
  generate(request: RoutedRequest): Promise<RoutedResult>;
  /**
   * Streaming variant of `generate`. Resolves once a provider has accepted the request; the
   * body then arrives through `events`. A failure before the first byte still falls back to the
   * next provider; after the first delta there is no fallback, because the caller already holds
   * half an answer.
   */
  generateStream(
    request: RoutedRequest,
    options?: { readonly signal?: AbortSignal }
  ): Promise<RoutedStreamResult>;
  stats(): readonly ProviderStats[];
}

export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_TIMEOUT_MS = 120_000;
/**
 * Whole-stream ceiling. The per-attempt timeout only guards the wait for response headers;
 * without a total budget a provider that trickles one byte a minute holds a connection (and a
 * quota reservation) forever. Generous enough for long answers, finite enough to matter.
 */
export const DEFAULT_STREAM_TOTAL_MS = 120_000;
export const MAX_STREAM_TOTAL_MS = 600_000;
/** A stream that produces no bytes for this long is treated as dead and aborted. */
export const DEFAULT_STREAM_IDLE_MS = 30_000;
export const MAX_PROMPT_LENGTH = 20_000;
export const MAX_RESPONSE_LENGTH = 100_000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_PRIORITY = 100;
export const DEFAULT_FAILURE_THRESHOLD = 3;
export const DEFAULT_COOLDOWN_MS = 30_000;
