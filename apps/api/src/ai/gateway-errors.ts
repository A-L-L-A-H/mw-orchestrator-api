import type { UnavailableReason, RoutedResult } from '@moonwitness/ai-routing';

/** All reasons the router can report, including the two that short-circuit before a request. */
type RouteOutcomeReason =
  | UnavailableReason
  | 'budget_exhausted'
  | 'breaker_open'
  | 'pricing_unavailable'
  | 'quota_exceeded'
  | 'rate_limit_exceeded'
  | 'concurrency_limit_exceeded';

/**
 * Maps router outcomes onto the public gateway's HTTP contract.
 *
 * The distinction matters because a customer's retry logic is driven by status, not by prose. A
 * 429 means "wait and retry", a 502 means "our upstream is broken", and a 503 means "no capacity
 * right now". Collapsing all three into 500 would make every client either retry forever or never
 * retry, and neither is safe.
 *
 * The message is deliberately generic. It never contains a provider host, port, upstream body, or
 * key prefix: those are operator details, and this response goes to whoever holds the key.
 */

export interface GatewayHttpError {
  readonly status: 400 | 401 | 402 | 429 | 502 | 503 | 504;
  readonly code: string;
  readonly message: string;
  readonly retryAfterSeconds?: number;
}

const REASONS: Record<RouteOutcomeReason, GatewayHttpError> = {
  budget_exhausted: {
    status: 402,
    code: 'quota_exceeded',
    message: 'The billing period quota has been exhausted.',
    retryAfterSeconds: 3600, // 1 hour until period reset
  },
  breaker_open: {
    status: 503,
    code: 'provider_unavailable',
    message: 'No provider is currently available.',
    retryAfterSeconds: 30,
  },
  quota_exceeded: {
    status: 402,
    code: 'quota_exceeded',
    message: 'The billing period quota has been exhausted.',
    retryAfterSeconds: 3600, // 1 hour until period reset
  },
  rate_limit_exceeded: {
    status: 429,
    code: 'rate_limit_exceeded',
    message: 'Rate limit exceeded. Please slow down.',
    retryAfterSeconds: 60,
  },
  concurrency_limit_exceeded: {
    status: 429,
    code: 'concurrency_limit_exceeded',
    message: 'Concurrent request limit exceeded.',
    retryAfterSeconds: 1,
  },
  timeout: {
    status: 504,
    code: 'upstream_timeout',
    message: 'The upstream provider did not respond in time.',
  },
  invalid_response: {
    status: 502,
    code: 'upstream_error',
    message: 'The upstream provider returned an unusable response.',
  },
  provider_unreachable: {
    status: 502,
    code: 'upstream_error',
    message: 'The upstream provider could not be reached.',
  },
  pricing_unavailable: {
    status: 400,
    code: 'pricing_unavailable',
    message: 'The requested model has no configured price.',
  },
};

/** Reason used when the router itself is disabled: a deployment state, not a provider failure. */
export const DISABLED_ERROR: GatewayHttpError = {
  status: 503,
  code: 'gateway_disabled',
  message: 'AI routing is disabled on this deployment.',
};

/** A malformed client request. Kept here so every error body has one shape. */
export function clientError(message: string, code = 'invalid_request'): GatewayHttpError {
  return { status: 400, code, message };
}

/** Maps a routing outcome to the public error shape. `generated` is not an error and throws. */
export function toHttpError(result: RoutedResult): GatewayHttpError {
  if (result.status === 'disabled') return DISABLED_ERROR;
  if (result.status === 'generated') {
    throw new Error('toHttpError called on a generated result');
  }
  return REASONS[result.reason];
}

/** Maps a telemetry/failure reason directly, for callers that have no full RoutedResult. */
export function reasonToHttpError(reason: RouteOutcomeReason): GatewayHttpError {
  return REASONS[reason];
}

/** The error body sent to clients, matching the OpenAI-style `{ error: {...} }` envelope. */
export function errorBody(error: GatewayHttpError): { error: Omit<GatewayHttpError, 'status'> } {
  const { status: _status, ...body } = error;
  return { error: body };
}
