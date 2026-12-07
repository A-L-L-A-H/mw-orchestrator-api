import type { FastifyRequest } from 'fastify';

/**
 * Errors and process-wide state shared by the WhatsApp route modules.
 *
 * These live here rather than in `helpers.ts` because both the route handlers and the helper
 * predicates reference them, and a helper module that imports from the route module would create
 * a cycle. The `statusCode` fields are read by the error handler to pick the HTTP response.
 */

/** Media exceeded the configured attachment ceiling (10 MiB by default). */
export class MediaTooLargeError extends Error {
  readonly statusCode = 413;
}

/** The attachment store rejected or failed a write/read. Surfaces as 503, not 500: it is transient. */
export class MediaStorageError extends Error {
  readonly statusCode = 503;
}

/** The object was expected in storage but is gone. A subtype so existing 503 handling still applies. */
export class MediaStorageObjectMissingError extends MediaStorageError {}

/** Content-Length promised more bytes than the upstream actually delivered. */
export class MediaIncompleteError extends Error {}

/** A media upload carried zero bytes. */
export class MediaEmptyError extends Error {}

/** The malware scanner refused the file. 422: the payload is well-formed but unprocessable. */
export class MediaScanInfectedError extends Error {
  readonly statusCode = 422;
}

/** A one-shot upload ticket was reused after it had already been consumed. */
export class UploadTicketConsumedError extends Error {
  readonly statusCode = 409;
}

/**
 * Raw body of a GoWA webhook, captured before parsing so the HMAC can be verified over the exact
 * bytes received. Keyed by request so concurrent webhooks cannot observe each other's payloads.
 */
export const rawWebhookBodies = new WeakMap<FastifyRequest, Buffer>();

/** Cooldown before another optional /app/status enrichment attempt for the same device. */
export const DEVICE_STATUS_JID_RETRY_COOLDOWN_MS = 60_000;

/**
 * Consecutive GoWA status polls that may hit `/app/status` to enrich a missing `jid`.
 *
 * Keyed by device id, holding the timestamp before which no further lookup may be made. This is a
 * per-device circuit breaker: the enrichment is optional, and retrying it every poll would open
 * the shared upstream breaker when GoWA is degraded.
 */
export const deviceStatusJidRetryAfter = new Map<string, number>();
