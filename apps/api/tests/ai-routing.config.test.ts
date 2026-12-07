import { describe, expect, it } from 'vitest';
import {
  isCatalogRouted,
  readAiRoutingConfig,
  readAiRoutingMode,
} from '../src/config/ai-routing.js';

describe('AI routing environment', () => {
  it('defaults to catalog source, loopback egress, and priority strategy', () => {
    expect(readAiRoutingConfig({})).toEqual({
      source: 'catalog',
      egress: 'loopback',
      allowedHosts: [],
      strategy: 'priority',
      timeoutMs: 15_000,
      maxAttempts: 3,
    });
  });

  it('treats an unset mode as disabled and rejects an unknown one', () => {
    expect(readAiRoutingMode({})).toBe('disabled');
    expect(readAiRoutingMode({ AI_ROUTING_MODE: 'routed' })).toBe('routed');
    expect(() => readAiRoutingMode({ AI_ROUTING_MODE: 'on' })).toThrow(
      /must be disabled or routed/u
    );
    expect(isCatalogRouted({ AI_ROUTING_MODE: 'disabled' })).toBe(false);
  });

  it('requires an allowlist when egress is allowlist', () => {
    expect(() => readAiRoutingConfig({ AI_ROUTING_EGRESS: 'allowlist' })).toThrow(
      /AI_ROUTING_ALLOWED_HOSTS is required/u
    );
  });

  it('normalises, deduplicates, and sorts allowlist hosts', () => {
    expect(
      readAiRoutingConfig({
        AI_ROUTING_EGRESS: 'allowlist',
        AI_ROUTING_ALLOWED_HOSTS: ' API.Example.test , api.example.test,other.test ',
      }).allowedHosts
    ).toEqual(['api.example.test', 'other.test']);
  });

  it('rejects an allowlist entry that could never match a parsed URL host', () => {
    for (const value of [
      'https://api.example.test',
      'api.example.test:8443',
      'api.example.test/',
    ]) {
      expect(() =>
        readAiRoutingConfig({ AI_ROUTING_EGRESS: 'allowlist', AI_ROUTING_ALLOWED_HOSTS: value })
      ).toThrow(/bare lowercase host names/u);
    }
  });

  it('rejects an out-of-range timeout and a non-positive attempt count', () => {
    expect(() => readAiRoutingConfig({ AI_ROUTING_TIMEOUT_MS: '99' })).toThrow(/from 100 to/u);
    expect(() => readAiRoutingConfig({ AI_ROUTING_TIMEOUT_MS: '120001' })).toThrow(/from 100 to/u);
    expect(() => readAiRoutingConfig({ AI_ROUTING_TIMEOUT_MS: '1500.5' })).toThrow(
      /must be an integer/u
    );
    expect(() => readAiRoutingConfig({ AI_ROUTING_MAX_ATTEMPTS: '0' })).toThrow(
      /positive integer/u
    );
  });

  it('rejects an unknown strategy and an unknown source', () => {
    expect(() => readAiRoutingConfig({ AI_ROUTING_STRATEGY: 'fastest' })).toThrow(
      /priority, round_robin, or cheapest/u
    );
    expect(() => readAiRoutingConfig({ AI_ROUTING_SOURCE: 'file' })).toThrow(
      /must be catalog or environment/u
    );
  });

  // Credentials are per-provider now: each catalog row names its own variable in `secret_ref`, so a
  // single global token cannot serve two providers and no longer exists. Asserting the removal keeps
  // an operator from setting a variable that parses fine and then silently authenticates nothing.
  it('exposes no global bearer token, because each provider resolves its own secret', () => {
    const config = readAiRoutingConfig({
      AI_ROUTING_AUTH_TOKEN_ENV: 'MW_AI_TOKEN',
      MW_AI_TOKEN: 'super-secret-value',
    });
    expect(config).not.toHaveProperty('authToken');
    expect(JSON.stringify(config)).not.toContain('super-secret');
  });
});
