import { describe, expect, it } from 'vitest';
import type { RoutedResult } from '@moonwitness/ai-routing';
import {
  DISABLED_ERROR,
  clientError,
  errorBody,
  reasonToHttpError,
  toHttpError,
} from '../src/ai/gateway-errors.js';

describe('gateway error mapping', () => {
  it('maps every reason to a stable status', () => {
    const expected: Record<string, number> = {
      budget_exhausted: 402,
      breaker_open: 503,
      quota_exceeded: 402,
      rate_limit_exceeded: 429,
      concurrency_limit_exceeded: 429,
      timeout: 504,
      invalid_response: 502,
      provider_unreachable: 502,
      pricing_unavailable: 400,
    };
    for (const [reason, status] of Object.entries(expected)) {
      const result: RoutedResult = {
        status: 'unavailable',
        reason: reason as 'timeout',
      };
      const mapped = toHttpError(result);
      expect(mapped.status, reason).toBe(status);
      expect(mapped.code.length).toBeGreaterThan(0);
    }
  });

  it('maps a disabled router to 503', () => {
    expect(toHttpError({ status: 'disabled' })).toEqual(DISABLED_ERROR);
  });

  it('never emits an unmapped status', () => {
    const allowed = new Set([400, 402, 429, 502, 503, 504]);
    for (const reason of [
      'budget_exhausted',
      'breaker_open',
      'quota_exceeded',
      'rate_limit_exceeded',
      'concurrency_limit_exceeded',
      'timeout',
      'invalid_response',
      'provider_unreachable',
      'pricing_unavailable',
    ] as const) {
      expect(allowed.has(reasonToHttpError(reason).status)).toBe(true);
    }
  });

  it('attaches Retry-After only where a retry is meaningful', () => {
    expect(reasonToHttpError('budget_exhausted').retryAfterSeconds).toBeGreaterThan(0);
    expect(reasonToHttpError('breaker_open').retryAfterSeconds).toBeGreaterThan(0);
    expect(reasonToHttpError('quota_exceeded').retryAfterSeconds).toBeGreaterThan(0);
    expect(reasonToHttpError('rate_limit_exceeded').retryAfterSeconds).toBeGreaterThan(0);
    expect(reasonToHttpError('concurrency_limit_exceeded').retryAfterSeconds).toBeGreaterThan(0);
    expect(reasonToHttpError('timeout').retryAfterSeconds).toBeUndefined();
    expect(reasonToHttpError('provider_unreachable').retryAfterSeconds).toBeUndefined();
    expect(reasonToHttpError('pricing_unavailable').retryAfterSeconds).toBeUndefined();
  });

  it('keeps error messages free of provider details', () => {
    const forbidden = /https?:\/\/|127\.0\.0\.1|localhost|:\d{2,5}|mw_live_/iu;
    for (const reason of [
      'budget_exhausted',
      'breaker_open',
      'quota_exceeded',
      'rate_limit_exceeded',
      'concurrency_limit_exceeded',
      'timeout',
      'invalid_response',
      'provider_unreachable',
      'pricing_unavailable',
    ] as const) {
      expect(reasonToHttpError(reason).message).not.toMatch(forbidden);
    }
  });

  it('produces an OpenAI-shaped body without leaking status into the payload', () => {
    const body = errorBody(reasonToHttpError('timeout'));
    expect(body).toEqual({
      error: {
        code: 'upstream_timeout',
        message: 'The upstream provider did not respond in time.',
      },
    });
    expect(body.error).not.toHaveProperty('status');
  });

  it('builds a client error with the same shape', () => {
    const body = errorBody(clientError('model is required'));
    expect(body).toEqual({ error: { code: 'invalid_request', message: 'model is required' } });
  });

  it('refuses to treat a successful result as an error', () => {
    expect(() => toHttpError({ status: 'generated', text: 'ok' })).toThrow(/generated/u);
  });
});
