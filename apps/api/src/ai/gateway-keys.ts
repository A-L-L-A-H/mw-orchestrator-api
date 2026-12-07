import { createHash, randomBytes } from 'node:crypto';
import type { Knex } from 'knex';
import { AiApiKey } from '@moonwitness/orm-ai-gateway';

/**
 * Issuing and verifying customer gateway keys.
 *
 * A key is generated once, shown once, and stored only as a SHA-256 hash. That is a deliberate
 * choice over a keyed HMAC: the database has to verify a key on every request, so any secret used
 * to check it would have to live next to the hashes it protects, which buys nothing. SHA-256 is
 * unkeyed, fast, and enough because the secret carries 256 bits of entropy — there is nothing to
 * brute-force and no password to stretch.
 *
 * A plain digest does mean two identical keys collide in the `hash` column. They cannot: the
 * secret is 32 random bytes, so a collision is a 2^-128 event, and the unique index would reject
 * it loudly rather than merge two tenants.
 */

/** Prefix that identifies the credential scheme in logs and support tickets. */
const KEY_SCHEME = 'mw_live_';

/** Length of the displayable fragment: the scheme plus four secret characters. */
const PREFIX_LENGTH = KEY_SCHEME.length + 4;

/** 32 random bytes as base64url: 43 characters, no padding, URL and header safe. */
const SECRET_BYTES = 32;

export interface IssuedKey {
  /** The raw key. Returned to the caller exactly once, on creation, and never persisted. */
  readonly key: string;
  /** The displayable fragment stored alongside the hash. */
  readonly prefix: string;
  /** SHA-256 of `key`, hex encoded. */
  readonly hash: string;
}

export interface GatewayKeyOwner {
  readonly companyId: number;
  readonly userId: number;
}

export interface VerifiedKey {
  readonly id: number;
  readonly companyId: number;
  readonly scopes: readonly string[];
  /** Null means "no per-key ceiling"; the deployment-wide limit still applies. */
  readonly rateLimitRpm: number | null;
  readonly concurrencyLimit: number | null;
}

/** SHA-256 of a raw key, hex encoded. The only transformation applied before storage. */
export function hashGatewayKey(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/**
 * Generates a new key. Split from persistence so it can be unit-tested without a database, and so
 * a caller can hold the raw value in memory for exactly as long as it takes to return it.
 */
export function generateGatewayKey(): IssuedKey {
  const key = `${KEY_SCHEME}${randomBytes(SECRET_BYTES).toString('base64url')}`;
  return { key, prefix: key.slice(0, PREFIX_LENGTH), hash: hashGatewayKey(key) };
}

/** Parses the comma-separated scope column. An empty value means "no narrowing". */
export function parseScopes(raw: unknown): readonly string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function isExpired(expiresAt: unknown, now: number): boolean {
  if (typeof expiresAt !== 'string' || expiresAt.length === 0) return false;
  const parsed = Date.parse(expiresAt);
  // An unparseable expiry is treated as expired. Failing closed on a malformed credential is the
  // only safe reading: the alternative is a key that never stops working.
  if (Number.isNaN(parsed)) return true;
  return parsed <= now;
}

function isRevoked(revokedAt: unknown): boolean {
  return typeof revokedAt === 'string' && revokedAt.length > 0;
}

/** Throttle last_used_at writes to approximately once per minute to avoid churn. */
const LAST_USED_THROTTLE_MS = 60_000;

async function maybeUpdateLastUsed(db: Knex, keyId: number, now: number): Promise<void> {
  try {
    const row = await db('ai_api_keys').where({ id: keyId }).first('last_used_at');
    if (!row) return;
    const last = row.last_used_at ? Date.parse(row.last_used_at) : 0;
    if (Number.isNaN(last) || now - last >= LAST_USED_THROTTLE_MS) {
      await db('ai_api_keys')
        .where({ id: keyId })
        .update({ last_used_at: new Date(now).toISOString() });
    }
  } catch {
    // Fire-and-forget: a failed metadata write must not block the verification path.
  }
}

/**
 * Resolves a raw bearer token to its owner, or `null` when it must not be accepted.
 *
 * `null` covers five cases that are indistinguishable to the caller on purpose: no such key, a
 * revoked key, an expired key, a key whose company is inactive, and a token that is not a gateway
 * key at all. Telling them apart would let an attacker probe which guesses were once valid.
 */
export async function verifyGatewayKey(
  db: Knex,
  raw: string,
  now: number = Date.now()
): Promise<VerifiedKey | null> {
  if (!raw.startsWith(KEY_SCHEME)) return null;
  const row = await AiApiKey.query(db)
    .where({ hash: hashGatewayKey(raw) })
    .first();
  if (!row) return null;
  if (isRevoked(row.revoked_at)) return null;
  if (isExpired(row.expires_at, now)) return null;

  const company = await db('companies').where({ id: row.company_id, active: true }).first('id');
  if (!company) return null;

  // Fire-and-forget throttle update; keep the returned shape exactly the same so tests pass.
  maybeUpdateLastUsed(db, Number(row.id), now).catch(() => undefined);

  return {
    id: Number(row.id),
    companyId: Number(row.company_id),
    scopes: parseScopes(row.scopes),
    rateLimitRpm:
      row.rate_limit_rpm === null || row.rate_limit_rpm === undefined
        ? null
        : Number(row.rate_limit_rpm),
    concurrencyLimit:
      row.concurrency_limit === null || row.concurrency_limit === undefined
        ? null
        : Number(row.concurrency_limit),
  };
}

/**
 * Creates a key for a company and returns the raw value once.
 *
 * The insert goes through the model so the column names stay defined in one place; the caller is
 * responsible for handing `key` to the operator and then dropping it.
 */
export async function issueGatewayKey(
  db: Knex,
  owner: GatewayKeyOwner,
  input: {
    readonly name: string;
    readonly scopes?: readonly string[];
    readonly expiresAt?: string | null;
    readonly rateLimitRpm?: number | null;
    readonly concurrencyLimit?: number | null;
  }
): Promise<{ issued: IssuedKey; id: number }> {
  const issued = generateGatewayKey();
  const row = await AiApiKey.query(db).insertAndFetch({
    company_id: owner.companyId,
    name: input.name,
    prefix: issued.prefix,
    hash: issued.hash,
    scopes: input.scopes && input.scopes.length > 0 ? input.scopes.join(',') : null,
    expires_at: input.expiresAt ?? null,
    rate_limit_rpm: input.rateLimitRpm ?? null,
    concurrency_limit: input.concurrencyLimit ?? null,
    created_by: String(owner.userId),
  });
  return { issued, id: Number(row.id) };
}

/**
 * Marks a key revoked. Never deletes: the ledger references `api_key_id`, and a billing history
 * that loses its attribution is not a billing history.
 */
export async function revokeGatewayKey(db: Knex, companyId: number, id: number): Promise<boolean> {
  const updated = await db('ai_api_keys')
    .where({ id, company_id: companyId })
    .whereNull('revoked_at')
    .update({ revoked_at: new Date().toISOString() });
  return Number(updated) > 0;
}
