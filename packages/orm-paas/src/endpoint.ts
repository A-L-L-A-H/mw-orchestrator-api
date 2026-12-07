export type PaasEgressMode = 'loopback' | 'allowlist';
export type PaasRetentionScope = 'loopback' | 'private_network' | 'external';
export type PaasScheme = 'http' | 'https';

export interface PaasConnectorEndpointRow {
  readonly code: string;
  readonly scheme?: PaasScheme | string | null;
  readonly retention: PaasRetentionScope;
  readonly endpoint_host: string;
  readonly endpoint_port: number;
  readonly endpoint_path: string;
  readonly secret_ref?: string | null;
  readonly secret_vault_path?: string | null;
  readonly enabled?: boolean;
}

export interface PaasEgressPolicy {
  readonly egress: PaasEgressMode;
  readonly allowedHosts: readonly string[];
  readonly allowPrivateNetwork: boolean;
}

export interface ResolvedPaasEndpoint {
  readonly url: URL;
  readonly baseUrl: string;
  readonly host: string;
  readonly loopback: boolean;
  readonly privateNetwork: boolean;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const HOST_PATTERN = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;
const SECRET_REF_PATTERN = /^MW_PAAS_SECRET_[A-Z0-9_]{1,80}$/u;

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(
    host
      .replace(/^\[|\]$/gu, '')
      .trim()
      .toLowerCase()
  );
}

/**
 * Recognizes RFC 1918 private ranges and RFC 6598 / Tailscale CGNAT addresses (`100.64.0.0/10`).
 */
export function isPrivateIpv4(host: string): boolean {
  const match = IPV4_PATTERN.exec(host.trim());
  if (!match) return false;
  const octets = match.slice(1, 5).map(Number);
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isValidIpv4(host: string): boolean {
  const match = IPV4_PATTERN.exec(host);
  if (!match) return false;
  return match.slice(1, 5).every((part) => {
    const n = Number(part);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

/**
 * Reconstructs a normalized base URL from separated connector columns so userinfo,
 * queries, fragments, or path traversal cannot be injected via one free-form URL string.
 */
export function parseConnectorEndpoint(row: PaasConnectorEndpointRow): ResolvedPaasEndpoint {
  const host = row.endpoint_host.trim().toLowerCase();
  if (!HOST_PATTERN.test(host)) {
    throw new TypeError(`connector ${row.code} has invalid endpoint_host`);
  }
  if (/^\d+(?:\.\d+)*$/u.test(host) && !isValidIpv4(host)) {
    throw new TypeError(`connector ${row.code} has invalid IPv4 endpoint_host`);
  }
  if (!Number.isInteger(row.endpoint_port) || row.endpoint_port < 1 || row.endpoint_port > 65535) {
    throw new TypeError(`connector ${row.code} endpoint_port must be 1..65535`);
  }
  const schemeRaw = (row.scheme ?? 'https').trim().toLowerCase();
  if (schemeRaw !== 'http' && schemeRaw !== 'https') {
    throw new TypeError(`connector ${row.code} scheme must be http or https`);
  }
  const rawPath = row.endpoint_path.trim();
  if (rawPath.includes('?') || rawPath.includes('#') || rawPath.includes('..')) {
    throw new TypeError(`connector ${row.code} endpoint_path contains disallowed characters`);
  }
  let normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  while (normalizedPath.endsWith('/')) {
    normalizedPath = normalizedPath.slice(0, -1);
  }
  const finalPath = normalizedPath === '' ? '' : normalizedPath;

  const loopback = isLoopbackHost(host);
  const privateNetwork = loopback || isPrivateIpv4(host);
  if (row.retention === 'loopback' && !loopback) {
    throw new TypeError(
      `connector ${row.code} sets retention=loopback, which requires localhost or 127.0.0.1`
    );
  }
  if (row.retention === 'private_network' && !privateNetwork) {
    throw new TypeError(
      `connector ${row.code} sets retention=private_network, which requires a private IPv4 or loopback host`
    );
  }

  const defaultPort = schemeRaw === 'http' ? 80 : 443;
  const authority = `${host}${row.endpoint_port === defaultPort ? '' : `:${row.endpoint_port}`}`;
  const baseUrl = `${schemeRaw}://${authority}${finalPath}`;
  const url = new URL(baseUrl);
  if (url.username || url.password) {
    throw new TypeError(`connector ${row.code} must not contain embedded credentials`);
  }

  return {
    url,
    baseUrl,
    host,
    loopback,
    privateNetwork,
  };
}

/**
 * Enforces fail-closed egress rules before enabling a connector or issuing outbound API calls.
 */
export function assertAllowedPaasEndpoint(
  row: PaasConnectorEndpointRow,
  policy: PaasEgressPolicy
): ResolvedPaasEndpoint {
  const resolved = parseConnectorEndpoint(row);

  if (resolved.loopback) return resolved;

  if (policy.egress !== 'allowlist') {
    throw new Error(
      `PaaS egress is loopback-only; set PAAS_EGRESS=allowlist before connecting to ${resolved.host}`
    );
  }

  const normalizedAllowed = new Set(policy.allowedHosts.map((h) => h.trim().toLowerCase()));
  if (normalizedAllowed.has(resolved.host)) return resolved;

  if (
    row.retention === 'private_network' &&
    policy.allowPrivateNetwork &&
    isPrivateIpv4(resolved.host)
  ) {
    return resolved;
  }

  throw new Error(`PaaS host ${resolved.host} is not permitted by PAAS_ALLOWED_HOSTS`);
}

/**
 * Validates and resolves an environment-backed credential reference.
 */
export function resolveConnectorSecretRef(
  secretRef: string | null | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env
): string | null {
  if (!secretRef) return null;
  const trimmed = secretRef.trim();
  if (!SECRET_REF_PATTERN.test(trimmed)) {
    throw new TypeError(`Invalid PaaS secret_ref format: ${trimmed}`);
  }
  const value = env[trimmed];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}
