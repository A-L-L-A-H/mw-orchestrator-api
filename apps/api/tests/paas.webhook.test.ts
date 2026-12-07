import { describe, it, expect, beforeEach } from 'vitest';
import {
  computeWebhookSignature,
  extractWorkloadUpdates,
  parseSignatureHex,
  resetWebhookReplayCache,
  resolveWebhookSecret,
  signaturesMatch,
  summarizeWebhookError,
  verifyWebhookRequest,
  PaasWebhookError,
  WEBHOOK_FRESHNESS_MS,
} from '../src/paas/webhooks.js';

const SECRET = 'super-secret-webhook-key';

function signedHeaders(body: Buffer, secret = SECRET): Record<string, string> {
  return { 'x-coolify-signature': computeWebhookSignature(body, secret) };
}

beforeEach(() => {
  resetWebhookReplayCache();
});

describe('M18.10 / computeWebhookSignature', () => {
  it('computes an HMAC-SHA256 hex digest over raw bytes', () => {
    const digest = computeWebhookSignature(Buffer.from('{"a":1}'), SECRET);
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('is sensitive to key order so a re-serialized body cannot replay', () => {
    const a = computeWebhookSignature(Buffer.from('{"a":1,"b":2}'), SECRET);
    const b = computeWebhookSignature(Buffer.from('{"b":2,"a":1}'), SECRET);
    expect(a).not.toBe(b);
  });

  it('changes when the secret changes', () => {
    const body = Buffer.from('{"a":1}');
    expect(computeWebhookSignature(body, 'a')).not.toBe(computeWebhookSignature(body, 'b'));
  });
});

describe('M18.10 / signaturesMatch', () => {
  it('matches identical digests', () => {
    const hex = computeWebhookSignature(Buffer.from('x'), SECRET);
    expect(signaturesMatch(hex, hex)).toBe(true);
  });

  it('returns false for different digests of equal length', () => {
    const a = computeWebhookSignature(Buffer.from('x'), SECRET);
    const b = computeWebhookSignature(Buffer.from('y'), SECRET);
    expect(signaturesMatch(a, b)).toBe(false);
  });

  it('returns false (never throws) on a length mismatch', () => {
    expect(signaturesMatch('aabb', 'aa')).toBe(false);
  });
});

describe('M18.10 / parseSignatureHex', () => {
  const hex = 'a'.repeat(64);

  it('accepts a bare hex digest', () => {
    expect(parseSignatureHex(hex)).toBe(hex);
  });

  it('accepts the sha256= prefix form', () => {
    expect(parseSignatureHex(`sha256=${hex}`)).toBe(hex);
  });

  it('accepts the stripe-style t=..,v1=.. form', () => {
    expect(parseSignatureHex(`t=1700000000,v1=${hex}`)).toBe(hex);
  });

  it('rejects a non-hex value', () => {
    expect(parseSignatureHex('not-a-signature')).toBeNull();
  });
});

describe('M18.10 / verifyWebhookRequest', () => {
  const body = Buffer.from('{"event":"deploy.succeeded"}');

  it('accepts a valid signature over the exact body', () => {
    const result = verifyWebhookRequest({ headers: signedHeaders(body), rawBody: body }, SECRET);
    expect(result.signature).toHaveLength(64);
  });

  it('rejects a missing signature header', () => {
    let caught: unknown;
    try {
      verifyWebhookRequest({ headers: {}, rawBody: body }, SECRET);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PaasWebhookError);
    expect((caught as PaasWebhookError).code).toBe('WEBHOOK_SIGNATURE_MISSING');
    expect((caught as PaasWebhookError).statusCode).toBe(401);
  });

  it('rejects a malformed signature', () => {
    expect(() =>
      verifyWebhookRequest({ headers: { 'x-signature': 'garbage' }, rawBody: body }, SECRET)
    ).toThrow(PaasWebhookError);
  });

  it('rejects a signature computed over a different body', () => {
    const otherBody = Buffer.from('{"event":"deploy.failed"}');
    expect(() =>
      verifyWebhookRequest({ headers: signedHeaders(otherBody), rawBody: body }, SECRET)
    ).toThrow(PaasWebhookError);
  });

  it('rejects an empty body', () => {
    const empty = Buffer.alloc(0);
    expect(() =>
      verifyWebhookRequest({ headers: signedHeaders(empty), rawBody: empty }, SECRET)
    ).toThrow(PaasWebhookError);
  });

  it('accepts a fresh timestamp and rejects a stale one', () => {
    const now = 1_700_000_000_000;
    const freshSeconds = Math.floor(now / 1000);
    const headers = { ...signedHeaders(body), 'x-timestamp': String(freshSeconds) };
    expect(() => verifyWebhookRequest({ headers, rawBody: body }, SECRET, now)).not.toThrow();

    resetWebhookReplayCache();
    const staleHeaders = {
      ...signedHeaders(body),
      'x-timestamp': String(freshSeconds - WEBHOOK_FRESHNESS_MS / 1000 - 60),
    };
    let caught: unknown;
    try {
      verifyWebhookRequest({ headers: staleHeaders, rawBody: body }, SECRET, now);
    } catch (error) {
      caught = error;
    }
    expect((caught as PaasWebhookError).code).toBe('WEBHOOK_TIMESTAMP_STALE');
  });

  it('suppresses a replay of an already-accepted signature', () => {
    const headers = signedHeaders(body);
    verifyWebhookRequest({ headers, rawBody: body }, SECRET);

    let caught: unknown;
    try {
      verifyWebhookRequest({ headers, rawBody: body }, SECRET);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PaasWebhookError);
    expect((caught as PaasWebhookError).code).toBe('WEBHOOK_REPLAY');
    expect((caught as PaasWebhookError).statusCode).toBe(409);
  });
});

describe('M18.10 / extractWorkloadUpdates', () => {
  it('extracts a single resource object', () => {
    const updates = extractWorkloadUpdates({
      resource: { uuid: 'abc', kind: 'application', status: 'running' },
    });
    expect(updates).toEqual([
      { externalUuid: 'abc', externalKind: 'application', runtimeStatus: 'running' },
    ]);
  });

  it('extracts a resources array, deduplicated', () => {
    const updates = extractWorkloadUpdates({
      resources: [
        { uuid: 'a', kind: 'service', status: 'running' },
        { uuid: 'a', kind: 'service', status: 'exited' },
        { uuid: 'b', kind: 'database', status: 'healthy' },
      ],
    });
    expect(updates).toHaveLength(2);
    expect(updates[0]?.runtimeStatus).toBe('running');
  });

  it('skips entries with an unknown kind', () => {
    expect(
      extractWorkloadUpdates({ resource: { uuid: 'a', kind: 'spaceship', status: 'x' } })
    ).toHaveLength(0);
  });

  it('skips entries with a missing uuid', () => {
    expect(extractWorkloadUpdates({ resource: { kind: 'service', status: 'up' } })).toHaveLength(0);
  });

  it('returns an empty array for a non-object payload', () => {
    expect(extractWorkloadUpdates('nope')).toHaveLength(0);
    expect(extractWorkloadUpdates(null)).toHaveLength(0);
  });

  it('never yields company_id or protected_self fields', () => {
    const updates = extractWorkloadUpdates({
      resource: {
        uuid: 'a',
        kind: 'service',
        status: 'running',
        company_id: 99,
        protected_self: false,
      },
    });
    const serialized = JSON.stringify(updates);
    expect(serialized).not.toContain('company_id');
    expect(serialized).not.toContain('protected_self');
  });
});

describe('M18.10 / resolveWebhookSecret', () => {
  it('resolves a declared environment reference', () => {
    expect(
      resolveWebhookSecret(
        { code: 'cool', secret_ref: 'MW_PAAS_SECRET_COOL' },
        {
          MW_PAAS_SECRET_COOL: 'value',
        }
      )
    ).toBe('value');
  });

  it('rejects an unresolvable reference', () => {
    let caught: unknown;
    try {
      resolveWebhookSecret({ code: 'cool', secret_ref: 'MW_PAAS_SECRET_MISSING' }, {});
    } catch (error) {
      caught = error;
    }
    expect((caught as PaasWebhookError).code).toBe('WEBHOOK_SECRET_UNRESOLVED');
  });

  it('rejects a missing reference', () => {
    let caught: unknown;
    try {
      resolveWebhookSecret({ code: 'cool', secret_ref: null }, {});
    } catch (error) {
      caught = error;
    }
    expect((caught as PaasWebhookError).code).toBe('WEBHOOK_SECRET_MISSING');
  });
});

describe('M18.10 / summarizeWebhookError', () => {
  it('redacts bearer tokens from the summary', () => {
    const summary = summarizeWebhookError(new Error('Authorization: Bearer abcdef123456'));
    expect(summary).not.toContain('abcdef123456');
    expect(summary).toContain('[REDACTED]');
  });
});
