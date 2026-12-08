import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import {
  Company,
  Partner,
  User,
  assignDefaultCompanyMembership,
  assignDefaultUserGroup,
} from '@moonwitness/orm-base';

export interface IdentityAuthConfig {
  /** JWKS URL of mw-identity. Empty disables the external identity path. */
  jwksUrl: string;
  /** Expected issuer claim. */
  issuer: string;
  /** Expected audience claim. */
  audience: string;
  /** Claim holding the tenant UUID (default: tid). */
  tenantClaim: string;
}

export interface IdentityClaims {
  sub: string;
  tenantId: string;
  email: string | null;
  role: string;
  scope: string;
  /** mw-identity platform-admin flag. Only this grants cross-tenant administrator rights. */
  platformAdmin: boolean;
  /** m2m=true marks a client_credentials token, which must never become a user session. */
  machine: boolean;
  /** typ identifies the token kind issued by mw-identity (access, id, session). */
  tokenType: string | null;
}

interface Jwk {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

const cachedKeys = new Map<string, { keys: Jwk[]; fetchedAt: number }>();
const CACHE_TTL_MS = 5 * 60 * 1000;

async function fetchJwks(url: string): Promise<Jwk[]> {
  const cached = cachedKeys.get(url);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.keys;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  if (!Array.isArray(body.keys)) throw new Error('JWKS response missing keys');
  cachedKeys.set(url, { keys: body.keys, fetchedAt: Date.now() });
  return body.keys;
}

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Uint8Array.from(Buffer.from(padded, 'base64'));
}

interface RsaJwk {
  kty: 'RSA';
  n: string;
  e: string;
}

function toRsaPublicKey(jwk: Jwk): RsaJwk {
  if (!jwk.n || !jwk.e) throw new Error('JWK missing RSA modulus/exponent');
  return { kty: 'RSA', n: jwk.n, e: jwk.e };
}

/**
 * Verifies an RS256 access token issued by mw-identity using its public JWKS.
 * Returns null for disabled config, non-RS256 tokens, or invalid signatures;
 * the caller then falls back to MoonWitness' own HS256 sessions.
 */
export async function verifyIdentityToken(
  token: string,
  config: IdentityAuthConfig
): Promise<IdentityClaims | null> {
  if (!config.jwksUrl) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  let header: { alg?: string; kid?: string };
  try {
    header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== 'RS256') return null;
  } catch {
    return null;
  }

  const keys = await fetchJwks(config.jwksUrl);
  const jwk = keys.find((k) => k.kid === header.kid) ?? keys.find((k) => k.alg === 'RS256');
  if (!jwk) return null;

  const encoder = new TextEncoder();
  const data = encoder.encode(`${parts[0]}.${parts[1]}`);
  const signature = base64UrlToBytes(parts[2]!);
  // Node's WebCrypto types omit the standardized 'jwk' import format; cast at the boundary.
  const cryptoKey = await (
    crypto.subtle.importKey as (
      format: string,
      key: RsaJwk,
      algorithm: { name: string; hash: string },
      extractable: boolean,
      usages: string[]
    ) => Promise<CryptoKey>
  )('jwk', toRsaPublicKey(jwk), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, signature, data);
  if (!valid) return null;

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
  if (payload.iss !== config.issuer) return null;
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(config.audience)) return null;
  const now = Math.floor(Date.now() / 1000);
  // exp is mandatory: a token without an expiry would otherwise stay valid forever.
  if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) return null;

  const tenantId = payload[config.tenantClaim];
  if (typeof tenantId !== 'string' || tenantId.length === 0) return null;

  return {
    sub: payload.sub,
    tenantId,
    email: typeof payload.email === 'string' ? payload.email : null,
    role: typeof payload.role === 'string' ? payload.role : 'member',
    scope: typeof payload.scope === 'string' ? payload.scope : '',
    platformAdmin: payload.padmin === true,
    machine: payload.m2m === true || payload.role === 'service',
    tokenType: typeof payload.typ === 'string' ? payload.typ : null,
  };
}

/** Maps an mw-identity subject to a MoonWitness user, creating partner/user on first use. */
export async function resolveIdentityUser(
  claims: IdentityClaims
): Promise<{ userId: number; partnerId: number; login: string }> {
  const login = `identity:${claims.sub}`;
  const existing = await User.query().findOne({ login }).withGraphFetched('partner');
  if (existing) {
    if (existing.active === false || existing.partner?.active === false) {
      throw new Error('Identity user is disabled');
    }
    return { userId: existing.id, partnerId: existing.partner_id, login };
  }

  if (claims.email) {
    const partnerByEmail = await Partner.query().findOne({ email: claims.email });
    if (partnerByEmail) {
      const linked = await User.query().findOne({ partner_id: partnerByEmail.id });
      if (linked) {
        return { userId: linked.id, partnerId: linked.partner_id, login: linked.login };
      }
    }
  }

  const user = await User.transaction(async (trx) => {
    const company = await Company.query(trx).where({ active: true }).orderBy('id', 'asc').first();
    if (!company) throw new Error('No active company configured for identity provisioning');
    const partner = await Partner.query(trx).insert({
      name: claims.email ?? login,
      email: claims.email ?? null,
      company_id: company.id,
    });
    const created = await User.query(trx).insert({
      login,
      password: null,
      partner_id: partner.id,
      role: 'user',
    });
    await assignDefaultUserGroup(created.id, trx);
    await assignDefaultCompanyMembership(created.id, trx);
    return { id: created.id, partner_id: partner.id };
  });

  return { userId: user.id, partnerId: user.partner_id, login };
}

export function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

/** Stable fingerprint for audit/debugging without logging the token itself. */
export function tokenFingerprint(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}
