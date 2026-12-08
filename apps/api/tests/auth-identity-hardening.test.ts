import { generateKeyPairSync, createSign } from 'node:crypto';
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import type { FastifyInstance } from 'fastify';

// Must be set before ../src/config/env.ts is loaded (dynamic import in beforeAll).
process.env.NODE_ENV = 'test';
process.env.IDENTITY_JWKS_URL = 'https://identity.test.local/jwks';
process.env.IDENTITY_ISSUER = 'https://identity.test.local';
process.env.IDENTITY_AUDIENCE = 'mw-identity';

const ISSUER = 'https://identity.test.local';
const AUDIENCE = 'mw-identity';
const JWT_SECRET = 'test-secret-test-secret-test-secret-123';
const SUPERADMIN_PASSWORD = 'admin-test-password';

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'hook-test-kid';
const jwk = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };

function signIdentityToken(claims: Record<string, unknown>): string {
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));
  const payload = b64url(
    JSON.stringify({
      iss: ISSUER,
      aud: AUDIENCE,
      exp: Math.floor(Date.now() / 1000) + 3600,
      typ: 'access',
      ...claims,
    })
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(privateKey).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

describe('auth plugin identity hardening', () => {
  let db: Knex;
  let app: FastifyInstance;
  const originalFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    const { buildApp } = await import('../src/app.js');
    app = await buildApp({
      db,
      superadminPassword: SUPERADMIN_PASSWORD,
      jwtSecret: JWT_SECRET,
      loginRateMax: 1000,
    });
    // Test-only echo route: not in isPublic, so the global auth hook runs and request.auth is observable.
    app.get('/__test/auth-context', async (request) => ({
      role: request.auth?.role,
      userId: request.auth?.userId,
      identityTenantId: request.auth?.identityTenantId ?? null,
    }));
    await app.ready();
  }, 60000);

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    if (app) await app.close();
  });

  const probe = (token: string) =>
    app.inject({
      method: 'GET',
      url: '/__test/auth-context',
      headers: { authorization: `Bearer ${token}` },
    });

  it('rejects machine (client_credentials) tokens with 401', async () => {
    for (const claims of [{ m2m: true }, { role: 'service' }]) {
      const res = await probe(signIdentityToken({ sub: 'svc-1', tid: 'tenant-1', ...claims }));
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ success: false, error: 'Authentication required' });
    }
  });

  it('rejects ID tokens (typ=id) with 401', async () => {
    const res = await probe(signIdentityToken({ sub: 'u-1', tid: 'tenant-1', typ: 'id' }));
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ success: false, error: 'Authentication required' });
  });

  it('rejects a token without an exp claim with 401', async () => {
    const res = await probe(signIdentityToken({ sub: 'u-noexp', tid: 'tenant-1', exp: undefined }));
    expect(res.statusCode).toBe(401);
  });

  it('rejects an expired token with 401', async () => {
    const res = await probe(
      signIdentityToken({
        sub: 'u-expired',
        tid: 'tenant-1',
        exp: Math.floor(Date.now() / 1000) - 60,
      })
    );
    expect(res.statusCode).toBe(401);
  });

  it("maps tenant role 'owner' to 'user', never superadmin", async () => {
    const res = await probe(signIdentityToken({ sub: 'u-owner', tid: 'tenant-1', role: 'owner' }));
    expect(res.statusCode).toBe(200);
    expect(res.json().role).toBe('user');
    expect(res.json().identityTenantId).toBe('tenant-1');
  });

  it('grants superadmin only when padmin is strictly true', async () => {
    const res = await probe(signIdentityToken({ sub: 'u-padmin', tid: 'tenant-1', padmin: true }));
    expect(res.statusCode).toBe(200);
    expect(res.json().role).toBe('superadmin');
    expect(res.json().identityTenantId).toBe('tenant-1');
  });

  it('treats a non-boolean padmin claim as not platform admin', async () => {
    const res = await probe(
      signIdentityToken({ sub: 'u-padmin-str', tid: 'tenant-1', padmin: 'true' })
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().role).toBe('user');
  });
});
