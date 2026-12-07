import type { EgressMode } from './types.js';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/** Default port per protocol, used to compare endpoints on their full origin. */
const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  'http:': '80',
  'https:': '443',
};

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.replace(/^\[|\]$/gu, '').toLowerCase());
}

export function hasNoCredentials(endpoint: URL): boolean {
  return (
    endpoint.username.length === 0 &&
    endpoint.password.length === 0 &&
    endpoint.search.length === 0 &&
    endpoint.hash.length === 0
  );
}

/**
 * Normalises a configured endpoint. Accepts a URL or a string so JavaScript callers get a
 * named validation error instead of an internal TypeError deep inside policy helpers.
 */
export function toEndpoint(value: URL | string, providerId: string): URL {
  if (value instanceof URL) return value;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`provider ${providerId} endpoint must be a URL or a non-empty string`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError(`provider ${providerId} endpoint is not a valid URL: ${value}`);
  }
  return parsed;
}

/**
 * An allowlisted endpoint must match the allowed host AND use the default port AND have no
 * path beyond `/`. Comparing the hostname alone would accept `https://api.x.ai:8443` and
 * `https://api.x.ai/evil`, which is looser than the documented allowlist promise.
 */
export function isAllowedEndpoint(
  endpoint: URL,
  egress: EgressMode,
  allowedHosts: readonly string[]
): boolean {
  if (!hasNoCredentials(endpoint)) return false;
  if (egress === 'loopback') {
    return endpoint.protocol === 'http:' && isLoopbackHost(endpoint.hostname);
  }
  if (endpoint.protocol !== 'https:') return false;
  if (endpoint.pathname !== '/' && endpoint.pathname !== '') return false;
  const expectedPort = DEFAULT_PORTS[endpoint.protocol];
  if (endpoint.port !== '' && endpoint.port !== expectedPort) return false;
  const host = endpoint.hostname.toLowerCase();
  return allowedHosts.some((allowed) => allowed.toLowerCase() === host);
}

export function assertAllowedEndpoint(
  endpoint: URL,
  egress: EgressMode,
  allowedHosts: readonly string[]
): void {
  if (isAllowedEndpoint(endpoint, egress, allowedHosts)) return;
  if (!hasNoCredentials(endpoint)) {
    throw new TypeError(
      'routed AI endpoint must not carry credentials, a query string, or a fragment'
    );
  }
  if (egress === 'loopback') {
    throw new TypeError('routed AI endpoint must use HTTP on localhost, 127.0.0.1, or ::1 only');
  }
  throw new TypeError(
    'routed AI endpoint must use HTTPS on an explicitly allowlisted host, on the default port, with no path'
  );
}
