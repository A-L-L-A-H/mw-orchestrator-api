import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Knex } from 'knex';
import { redactSensitiveText } from './coolify-driver.js';

/**
 * Maximum accepted age of a signed webhook delivery, in milliseconds.
 * Older deliveries are rejected so a captured payload cannot be replayed indefinitely.
 */
export const WEBHOOK_FRESHNESS_MS = 300_000;

/** How many recently accepted signatures are remembered for replay suppression. */
const MAX_SEEN_SIGNATURES = 512;

/**
 * Signature headers accepted from upstream PaaS providers, in priority order.
 * Coolify sends `x-coolify-signature`; generic providers use the other two.
 */
export const WEBHOOK_SIGNATURE_HEADERS = [
  'x-coolify-signature',
  'x-hub-signature-256',
  'x-signature',
] as const;

/** Timestamp headers accepted alongside the signature. */
export const WEBHOOK_TIMESTAMP_HEADERS = ['x-coolify-timestamp', 'x-timestamp'] as const;

/**
 * Runtime statuses a webhook is permitted to write.
 *
 * The allowlist is deliberately narrow: a webhook may only refresh an observed status, never
 * a governance field (`company_id`, `protected_self`) or a structural identity.
 */
export const WEBHOOK_WRITABLE_FIELDS = ['runtime_status', 'last_synced_at'] as const;

/**
 * Typed failure raised by webhook verification or ingestion.
 * `statusCode` maps directly to an HTTP response.
 */
export class PaasWebhookError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string
  ) {
    super(message);
    this.name = 'PaasWebhookError';
  }
}

interface SeenSignature {
  readonly key: string;
  readonly at: number;
}

/** Bounded insertion-ordered replay cache. Oldest entries fall out first. */
const seenSignatures: SeenSignature[] = [];

function rememberSignature(key: string, now: number): boolean {
  // Drop expired entries while preserving insertion order.
  while (seenSignatures.length > 0) {
    const oldest = seenSignatures[0];
    if (!oldest || now - oldest.at <= WEBHOOK_FRESHNESS_MS) break;
    seenSignatures.shift();
  }
  if (seenSignatures.some((entry) => entry.key === key)) return false;
  seenSignatures.push({ key, at: now });
  while (seenSignatures.length > MAX_SEEN_SIGNATURES) seenSignatures.shift();
  return true;
}

/** Resets the replay cache. Intended for deterministic tests only. */
export function resetWebhookReplayCache(): void {
  seenSignatures.length = 0;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function headerValue(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  names: readonly string[]
): string | null {
  for (const name of names) {
    const raw = headers[name] ?? headers[name.toLowerCase()];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

/**
 * Extracts the hex digest from a provider signature header.
 *
 * Accepts bare hex, `sha256=<hex>`, and `t=<ts>,v1=<hex>` (Stripe-style) shapes.
 */
export function parseSignatureHex(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^[a-f0-9]{64}$/iu.test(trimmed)) return trimmed.toLowerCase();
  const prefixed = /^sha256=([a-f0-9]{64})$/iu.exec(trimmed);
  if (prefixed?.[1]) return prefixed[1].toLowerCase();
  const parts = trimmed.split(',').map((part) => part.trim());
  for (const part of parts) {
    const match = /^v1=([a-f0-9]{64})$/iu.exec(part);
    if (match?.[1]) return match[1].toLowerCase();
  }
  return null;
}

/**
 * Computes the expected HMAC-SHA256 hex digest over the exact raw request bytes.
 *
 * The signature is always computed over raw bytes - never over a re-serialized body - so a
 * key-order or whitespace change by any proxy cannot silently break verification.
 */
export function computeWebhookSignature(rawBody: Buffer, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

/**
 * Constant-time comparison of two hex digests of equal length.
 *
 * Returns false (rather than throwing) on a length mismatch so a malformed signature cannot
 * leak the expected length through an exception path.
 */
export function signaturesMatch(expectedHex: string, providedHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'hex');
  const provided = Buffer.from(providedHex, 'hex');
  if (expected.length === 0 || expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

/**
 * Verifies a webhook delivery.
 *
 * Fail-closed checks, in order:
 * 1. a signature header exists
 * 2. the signature parses to a hex digest
 * 3. the raw body is non-empty
 * 4. the digest matches in constant time
 * 5. a timestamp, when supplied, is within `WEBHOOK_FRESHNESS_MS`
 * 6. the same signature has not already been accepted (replay suppression)
 *
 * @throws PaasWebhookError with statusCode 401 on any verification failure
 */
export function verifyWebhookRequest(
  params: {
    readonly headers: Readonly<Record<string, string | string[] | undefined>>;
    readonly rawBody: Buffer;
  },
  secret: string,
  now: number = Date.now()
): { readonly signature: string; readonly timestamp: number | null } {
  const signatureHeader = headerValue(params.headers, WEBHOOK_SIGNATURE_HEADERS);
  if (!signatureHeader) {
    throw new PaasWebhookError(
      `Missing webhook signature header (expected one of: ${WEBHOOK_SIGNATURE_HEADERS.join(', ')})`,
      401,
      'WEBHOOK_SIGNATURE_MISSING'
    );
  }

  const providedHex = parseSignatureHex(signatureHeader);
  if (!providedHex) {
    throw new PaasWebhookError(
      'Webhook signature is not a valid sha256 hex digest',
      401,
      'WEBHOOK_SIGNATURE_MALFORMED'
    );
  }

  if (params.rawBody.length === 0) {
    throw new PaasWebhookError('Webhook body is empty', 401, 'WEBHOOK_BODY_EMPTY');
  }

  const expectedHex = computeWebhookSignature(params.rawBody, secret);
  if (!signaturesMatch(expectedHex, providedHex)) {
    throw new PaasWebhookError(
      'Webhook signature does not match the request body',
      401,
      'WEBHOOK_SIGNATURE_MISMATCH'
    );
  }

  const timestampHeader = headerValue(params.headers, WEBHOOK_TIMESTAMP_HEADERS);
  let timestamp: number | null = null;
  if (timestampHeader) {
    const seconds = Number(timestampHeader);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new PaasWebhookError(
        'Webhook timestamp header is not a valid epoch value',
        401,
        'WEBHOOK_TIMESTAMP_INVALID'
      );
    }
    timestamp = Math.trunc(seconds * 1000);
    if (Math.abs(now - timestamp) > WEBHOOK_FRESHNESS_MS) {
      throw new PaasWebhookError(
        `Webhook delivery is older than ${WEBHOOK_FRESHNESS_MS}ms`,
        401,
        'WEBHOOK_TIMESTAMP_STALE'
      );
    }
  }

  if (!rememberSignature(providedHex, now)) {
    throw new PaasWebhookError(
      'Webhook signature was already accepted (replay suppressed)',
      409,
      'WEBHOOK_REPLAY'
    );
  }

  return { signature: providedHex, timestamp };
}

/** One workload status observation extracted from a provider payload. */
export interface WebhookWorkloadUpdate {
  readonly externalUuid: string;
  readonly externalKind: string;
  readonly runtimeStatus: string;
}

const MAX_UPDATES_PER_DELIVERY = 200;
const EXTERNAL_KINDS = new Set(['server', 'project', 'application', 'service', 'database']);
const STATUS_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/u;
const UUID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;

/**
 * Extracts workload status observations from an upstream webhook payload.
 *
 * Accepts either a single resource object or a `resources` array. Unusable entries are
 * skipped rather than throwing, because a provider adding an unknown field must not break
 * ingestion of the rest of the batch.
 */
export function extractWorkloadUpdates(payload: unknown): readonly WebhookWorkloadUpdate[] {
  const root = asRecord(payload);
  if (!root) return [];

  const candidates: unknown[] = [];
  if (Array.isArray(root.resources)) {
    candidates.push(...root.resources);
  } else if (asRecord(root.resource)) {
    candidates.push(root.resource);
  } else {
    candidates.push(root);
  }

  const updates: WebhookWorkloadUpdate[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (updates.length >= MAX_UPDATES_PER_DELIVERY) break;
    const record = asRecord(candidate);
    if (!record) continue;

    const rawUuid = record.uuid ?? record.id ?? record.external_uuid;
    const rawKind = record.kind ?? record.type ?? record.external_kind;
    const rawStatus = record.status ?? record.runtime_status ?? record.state;

    if (typeof rawUuid !== 'string' || !UUID_PATTERN.test(rawUuid.trim())) continue;
    const kind = typeof rawKind === 'string' ? rawKind.trim().toLowerCase() : '';
    if (!EXTERNAL_KINDS.has(kind)) continue;
    if (typeof rawStatus !== 'string' || !STATUS_PATTERN.test(rawStatus.trim())) continue;

    const externalUuid = rawUuid.trim();
    const dedupeKey = `${kind}:${externalUuid}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    updates.push({ externalUuid, externalKind: kind, runtimeStatus: rawStatus.trim() });
  }
  return updates;
}

/**
 * Applies extracted status updates to persisted workloads.
 *
 * Only `runtime_status` and `last_synced_at` are written. `company_id` and `protected_self`
 * are deliberately untouched so a webhook can never widen a tenant's scope or clear the
 * anti-self-lockout guard.
 *
 * @returns Counts of matched and updated rows
 */
export async function applyWebhookUpdates(
  db: Knex,
  connectorId: number,
  updates: readonly WebhookWorkloadUpdate[],
  now: string = new Date().toISOString()
): Promise<{ readonly matched: number; readonly updated: number; readonly ignored: number }> {
  let matched = 0;
  let updated = 0;

  await db.transaction(async (trx) => {
    for (const update of updates) {
      const existing = await trx('paas_workloads')
        .where({
          connector_id: connectorId,
          external_kind: update.externalKind,
          external_uuid: update.externalUuid,
        })
        .first<{ id: number }>();

      if (!existing) continue;
      matched += 1;

      const changed = await trx('paas_workloads').where({ id: existing.id }).update({
        runtime_status: update.runtimeStatus,
        last_synced_at: now,
      });
      if (changed > 0) updated += 1;
    }

    await trx('paas_connectors')
      .where({ id: connectorId })
      .update({ last_sync_at: now, connection_status: 'connected' });
  });

  return { matched, updated, ignored: updates.length - matched };
}

/**
 * Resolves the HMAC secret for a connector from its declared environment reference.
 *
 * Never persists or logs the resolved value.
 *
 * @throws PaasWebhookError with statusCode 503 when no secret is configured
 */
export function resolveWebhookSecret(
  connector: {
    readonly code: string;
    readonly secret_ref: string | null;
  },
  environment: Readonly<Record<string, string | undefined>>
): string {
  const ref = connector.secret_ref;
  if (!ref) {
    throw new PaasWebhookError(
      `Connector '${connector.code}' has no secret reference configured for webhook verification`,
      503,
      'WEBHOOK_SECRET_MISSING'
    );
  }
  const value = environment[ref];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PaasWebhookError(
      `Connector '${connector.code}' secret reference '${ref}' is not set in the environment`,
      503,
      'WEBHOOK_SECRET_UNRESOLVED'
    );
  }
  return value.trim();
}

/**
 * Redacts a webhook failure message for persistence or logging.
 */
export function summarizeWebhookError(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Webhook processing failed';
  return redactSensitiveText(message).slice(0, 1000);
}
