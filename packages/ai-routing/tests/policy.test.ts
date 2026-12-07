import { describe, expect, it } from 'vitest';
import {
  assertAllowedEndpoint,
  hasNoCredentials,
  isAllowedEndpoint,
  isLoopbackHost,
  toEndpoint,
} from '../src/index.js';

describe('egress policy', () => {
  it('accepts plain HTTP on loopback hosts', () => {
    for (const host of ['localhost', '127.0.0.1', '::1']) {
      const endpoint = new URL(`http://${host.includes(':') ? `[${host}]` : host}:8080`);
      expect(isLoopbackHost(endpoint.hostname)).toBe(true);
      expect(isAllowedEndpoint(endpoint, 'loopback', [])).toBe(true);
      expect(() => assertAllowedEndpoint(endpoint, 'loopback', [])).not.toThrow();
    }
  });

  it('rejects remote hosts and non-HTTP schemes in loopback mode', () => {
    expect(isAllowedEndpoint(new URL('http://api.example.com'), 'loopback', [])).toBe(false);
    expect(isAllowedEndpoint(new URL('https://127.0.0.1:8080'), 'loopback', [])).toBe(false);
    expect(() => assertAllowedEndpoint(new URL('http://api.example.com'), 'loopback', [])).toThrow(
      TypeError
    );
  });

  it('requires HTTPS on an allowlisted host in allowlist mode', () => {
    const allowed = ['api.example.com'];
    expect(isAllowedEndpoint(new URL('https://api.example.com'), 'allowlist', allowed)).toBe(true);
    expect(isAllowedEndpoint(new URL('http://api.example.com'), 'allowlist', allowed)).toBe(false);
    expect(isAllowedEndpoint(new URL('https://other.example.com'), 'allowlist', allowed)).toBe(
      false
    );
    expect(() =>
      assertAllowedEndpoint(new URL('https://other.example.com'), 'allowlist', allowed)
    ).toThrow(TypeError);
  });

  it('never accepts credentials, query strings or fragments', () => {
    const withCredentials = new URL('http://user:pass@127.0.0.1:8080');
    const withQuery = new URL('http://127.0.0.1:8080/?key=1');
    const withFragment = new URL('http://127.0.0.1:8080/#frag');
    for (const endpoint of [withCredentials, withQuery, withFragment]) {
      expect(hasNoCredentials(endpoint)).toBe(false);
      expect(isAllowedEndpoint(endpoint, 'loopback', [])).toBe(false);
    }
  });

  // Regression: the allowlist used to compare hostname only, so an injected port or path
  // was accepted even though the README promises an explicitly allowlisted origin.
  it('rejects allowlisted hosts on a non-default port', () => {
    const allowed = ['api.x.ai'];
    expect(isAllowedEndpoint(new URL('https://api.x.ai:8443'), 'allowlist', allowed)).toBe(false);
    expect(isAllowedEndpoint(new URL('https://api.x.ai:443'), 'allowlist', allowed)).toBe(true);
    expect(() =>
      assertAllowedEndpoint(new URL('https://api.x.ai:8443'), 'allowlist', allowed)
    ).toThrow(TypeError);
  });

  it('rejects allowlisted hosts with a path', () => {
    const allowed = ['api.x.ai'];
    for (const raw of [
      'https://api.x.ai/evil/path',
      'https://api.x.ai/v1',
      'https://api.x.ai/../x',
    ]) {
      expect(isAllowedEndpoint(new URL(raw), 'allowlist', allowed)).toBe(false);
    }
    expect(isAllowedEndpoint(new URL('https://api.x.ai/'), 'allowlist', allowed)).toBe(true);
  });

  it('compares allowlisted hosts case-insensitively', () => {
    expect(isAllowedEndpoint(new URL('https://API.X.AI'), 'allowlist', ['api.x.ai'])).toBe(true);
  });
});

describe('endpoint normalisation', () => {
  // Regression: endpoint is typed as URL, but TypeScript does not exist at runtime, so a
  // string used to surface as "Cannot read properties of undefined (reading 'length')".
  it('accepts a string endpoint and parses it', () => {
    const parsed = toEndpoint('http://127.0.0.1:9999', 'p1');
    expect(parsed).toBeInstanceOf(URL);
    expect(parsed.port).toBe('9999');
  });

  it('names the provider when the endpoint is unusable', () => {
    expect(() => toEndpoint('not-a-url', 'magpie-openai')).toThrow(/magpie-openai/);
    expect(() => toEndpoint('not-a-url', 'magpie-openai')).toThrow(TypeError);
    expect(() => toEndpoint('', 'magpie-openai')).toThrow(/magpie-openai/);
  });
});
