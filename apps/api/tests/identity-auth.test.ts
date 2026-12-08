import { createSign, createHash, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  bearerToken,
  tokenFingerprint,
  verifyIdentityToken,
  type IdentityAuthConfig,
} from '../src/plugins/identity-auth.plugin.js';

const ISSUER = 'https://identity.test.local';
const AUDIENCE = 'mw-identity';

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** Builds an RS256 token signed by a locally generated key. Returns token + JWKS body. */
function signToken(
  claims: Record<string, unknown>,
  options: { alg?: string; kid?: string; signKey?: string } = {}
) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const kid = options.kid ?? 'test-kid';
  const header = b64url(JSON.stringify({ alg: options.alg ?? 'RS256', typ: 'JWT', kid }));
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
  const signature = signer.sign(options.signKey ?? privateKey);
  const jwk = publicKey.export({ format: 'jwk' });
  return {
    token: `${header}.${payload}.${signature.toString('base64url')}`,
    jwks: { keys: [{ ...jwk, kid, alg: 'RS256', use: 'sig' }] },
  };
}

// The plugin caches JWKS per URL, so every test needs a distinct URL to avoid
// reusing a previous test's key set.
let urlCounter = 0;
function config(): IdentityAuthConfig {
  return {
    jwksUrl: `data:application/json,test-${(urlCounter += 1)}`,
    issuer: ISSUER,
    audience: AUDIENCE,
    tenantClaim: 'tid',
  };
}

function withJwks(jwks: unknown) {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(jwks), { status: 200 })) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

describe('identity-auth plugin', () => {
  it('returns null when identity is disabled (empty jwksUrl)', async () => {
    expect(await verifyIdentityToken('a.b.c', { ...config(), jwksUrl: '' })).toBeNull();
  });

  it('returns null for a malformed token', async () => {
    expect(await verifyIdentityToken('not-a-jwt', config())).toBeNull();
  });

  it('returns null for a non-RS256 algorithm', async () => {
    const { token } = signToken({ sub: 'u1', tid: 't1' }, { alg: 'HS256' });
    expect(await verifyIdentityToken(token, config())).toBeNull();
  });

  it('returns claims for a valid token', async () => {
    const { token, jwks } = signToken({
      sub: 'user-1',
      tid: 'tenant-1',
      email: 'a@example.com',
      role: 'admin',
      scope: 'read write',
    });
    const restore = withJwks(jwks);
    try {
      expect(await verifyIdentityToken(token, config())).toEqual({
        sub: 'user-1',
        tenantId: 'tenant-1',
        email: 'a@example.com',
        role: 'admin',
        scope: 'read write',
        platformAdmin: false,
        machine: false,
        tokenType: 'access',
      });
    } finally {
      restore();
    }
  });

  it('defaults optional claims when absent', async () => {
    const { token, jwks } = signToken({ sub: 'user-2', tid: 'tenant-2' });
    const restore = withJwks(jwks);
    try {
      expect(await verifyIdentityToken(token, config())).toEqual({
        sub: 'user-2',
        tenantId: 'tenant-2',
        email: null,
        role: 'member',
        scope: '',
        platformAdmin: false,
        machine: false,
        tokenType: 'access',
      });
    } finally {
      restore();
    }
  });

  it('carries the platform-admin flag from the token', async () => {
    const { token, jwks } = signToken({ sub: 'u', tid: 't', padmin: true });
    const restore = withJwks(jwks);
    try {
      expect((await verifyIdentityToken(token, config()))?.platformAdmin).toBe(true);
    } finally {
      restore();
    }
  });

  it('treats a non-boolean padmin claim as not platform admin', async () => {
    const { token, jwks } = signToken({ sub: 'u', tid: 't', padmin: 'true' });
    const restore = withJwks(jwks);
    try {
      expect((await verifyIdentityToken(token, config()))?.platformAdmin).toBe(false);
    } finally {
      restore();
    }
  });

  it('marks client_credentials tokens as machine tokens', async () => {
    for (const claims of [{ m2m: true }, { role: 'service' }]) {
      const { token, jwks } = signToken({ sub: 'svc', tid: 't', ...claims });
      const restore = withJwks(jwks);
      try {
        expect((await verifyIdentityToken(token, config()))?.machine).toBe(true);
      } finally {
        restore();
      }
    }
  });

  it('rejects a wrong issuer', async () => {
    const { token, jwks } = signToken({ sub: 'u', tid: 't', iss: 'https://evil.example' });
    const restore = withJwks(jwks);
    try {
      expect(await verifyIdentityToken(token, config())).toBeNull();
    } finally {
      restore();
    }
  });

  it('rejects a wrong audience', async () => {
    const { token, jwks } = signToken({ sub: 'u', tid: 't', aud: 'other' });
    const restore = withJwks(jwks);
    try {
      expect(await verifyIdentityToken(token, config())).toBeNull();
    } finally {
      restore();
    }
  });

  it('rejects an expired token', async () => {
    const { token, jwks } = signToken({
      sub: 'u',
      tid: 't',
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    const restore = withJwks(jwks);
    try {
      expect(await verifyIdentityToken(token, config())).toBeNull();
    } finally {
      restore();
    }
  });

  it('rejects a token without an expiry', async () => {
    const { token, jwks } = signToken({ sub: 'u', tid: 't', exp: undefined });
    const restore = withJwks(jwks);
    try {
      expect(await verifyIdentityToken(token, config())).toBeNull();
    } finally {
      restore();
    }
  });

  it('rejects a tampered signature', async () => {
    const { token, jwks } = signToken({ sub: 'u', tid: 't' });
    const tampered = `${token.slice(0, -4)}AAAA`;
    const restore = withJwks(jwks);
    try {
      expect(await verifyIdentityToken(tampered, config())).toBeNull();
    } finally {
      restore();
    }
  });

  it('rejects a token missing the tenant claim', async () => {
    const { token, jwks } = signToken({ sub: 'u' });
    const restore = withJwks(jwks);
    try {
      expect(await verifyIdentityToken(token, config())).toBeNull();
    } finally {
      restore();
    }
  });

  it('rejects a token missing sub', async () => {
    const { token, jwks } = signToken({ tid: 't' });
    const restore = withJwks(jwks);
    try {
      expect(await verifyIdentityToken(token, config())).toBeNull();
    } finally {
      restore();
    }
  });

  it('extracts a bearer token only from a Bearer header', () => {
    expect(bearerToken({ headers: { authorization: 'Bearer abc.def.ghi' } } as never)).toBe(
      'abc.def.ghi'
    );
    expect(bearerToken({ headers: { authorization: 'Basic x' } } as never)).toBeNull();
    expect(bearerToken({ headers: {} } as never)).toBeNull();
  });

  it('fingerprints tokens without exposing them', () => {
    const token = 'secret-token-value';
    const fp = tokenFingerprint(token);
    expect(fp).toHaveLength(16);
    expect(fp).toBe(createHash('sha256').update(token).digest('hex').slice(0, 16));
    expect(fp).not.toContain('secret');
  });
});
