import type { PaasEgressPolicy } from '@moonwitness/orm-paas';
import { readPaasConfig } from './config.js';
import { redactSensitiveText } from './coolify-driver.js';
import { validateConnectorEgress, type StoredConnectorRow } from './service.js';

/** Cloudflare API hostname that must be explicitly allowlisted under `PAAS_ALLOWED_HOSTS`. */
export const CLOUDFLARE_API_HOST = 'api.cloudflare.com';

/** Base URL for all Cloudflare v4 API calls issued by this hook. */
export const CLOUDFLARE_API_BASE_URL = `https://${CLOUDFLARE_API_HOST}/client/v4`;

const MAX_CONCURRENT_REQUESTS = 8;
const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 10_000;
const FALLBACK_TIMEOUT_MS = 15_000;
const MAX_ERROR_DETAIL_CHARS = 500;
const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u;
const TUNNEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/u;

/**
 * Inputs for the optional post-provision Cloudflare DNS & Tunnel ingress hook.
 *
 * The hook is provider-agnostic: it is invoked after a driver reports a successful
 * provisioning and never imports or mutates driver internals.
 */
export interface CloudflareIngressOptions {
  readonly zoneName: string;
  readonly hostname: string;
  readonly tunnelId?: string;
  readonly tunnelName?: string;
  readonly serviceUrl?: string;
  readonly token: string;
  readonly accountId?: string;
  readonly enabled: boolean;
}

/**
 * Serializable outcome of an ingress hook invocation. Never contains the API token.
 */
export interface CloudflareIngressResult {
  readonly applied: boolean;
  readonly hostname?: string;
  readonly dnsRecordId?: string;
  readonly tunnelId?: string;
  readonly reason?: string;
}

/** Result of the pure enablement + egress gate. */
export interface CloudflareIngressGate {
  readonly allowed: boolean;
  readonly reason: string;
}

/**
 * Injected collaborators. Production callers omit everything except `egressPolicy`;
 * tests inject a deterministic fake `fetch`.
 */
export interface CloudflareIngressDeps {
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly egressPolicy?: PaasEgressPolicy;
}

/**
 * Typed failure raised by the ingress hook. Messages are always redacted before being surfaced;
 * the Cloudflare API token is never included.
 */
export class CloudflareIngressError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string
  ) {
    super(message);
    this.name = 'CloudflareIngressError';
  }
}

interface CircuitState {
  active: number;
  consecutiveFailures: number;
  openUntil: number | null;
  probeInFlight: boolean;
}

const circuitState: CircuitState = {
  active: 0,
  consecutiveFailures: 0,
  openUntil: null,
  probeInFlight: false,
};

/**
 * Resets the per-host concurrency/circuit-breaker state. Intended for deterministic tests.
 */
export function resetCloudflareIngressCircuit(): void {
  circuitState.active = 0;
  circuitState.consecutiveFailures = 0;
  circuitState.openUntil = null;
  circuitState.probeInFlight = false;
}

function failClosedPolicy(): PaasEgressPolicy {
  return { egress: 'loopback', allowedHosts: [], allowPrivateNetwork: false };
}

function defaultEgressPolicy(): PaasEgressPolicy {
  try {
    const config = readPaasConfig();
    return {
      egress: config.egress,
      allowedHosts: config.allowedHosts,
      allowPrivateNetwork: config.allowPrivateNetwork,
    };
  } catch {
    // Unreadable or invalid egress configuration must never widen egress.
    return failClosedPolicy();
  }
}

function defaultTimeoutMs(): number {
  try {
    return readPaasConfig().timeoutMs;
  } catch {
    return FALLBACK_TIMEOUT_MS;
  }
}

function cloudflareEgressRow(): StoredConnectorRow {
  return {
    id: 0,
    code: 'cloudflare-ingress',
    label: 'Cloudflare ingress hook',
    company_id: null,
    driver: 'cloud-agent',
    scheme: 'https',
    endpoint_host: CLOUDFLARE_API_HOST,
    endpoint_port: 443,
    endpoint_path: '/client/v4',
    retention: 'external',
    secret_ref: null,
    secret_vault_path: null,
    enabled: true,
    connection_status: 'unknown',
    driver_version: null,
    last_connected_at: null,
    last_sync_at: null,
    last_error: null,
    notes: null,
  };
}

/**
 * Pure gate: the hook must be explicitly enabled AND `api.cloudflare.com` must be permitted by
 * the PaaS egress policy (`PAAS_EGRESS=allowlist` plus a `PAAS_ALLOWED_HOSTS` entry).
 */
export function isCloudflareIngressAllowed(
  options: CloudflareIngressOptions,
  policy: PaasEgressPolicy = defaultEgressPolicy()
): CloudflareIngressGate {
  if (options.enabled !== true) {
    return {
      allowed: false,
      reason:
        'INGRESS_DISABLED: Cloudflare ingress hook is not explicitly enabled on this connector/blueprint',
    };
  }

  try {
    // Reuses the canonical connector egress guard so this hook cannot drift from driver policy.
    validateConnectorEgress(cloudflareEgressRow(), policy);
  } catch (error) {
    const detail =
      error instanceof Error
        ? redactSensitiveText(error.message)
        : 'egress policy rejected the host';
    return {
      allowed: false,
      reason: `EGRESS_NOT_ALLOWED: ${CLOUDFLARE_API_HOST} is missing from PAAS_ALLOWED_HOSTS (PAAS_EGRESS=allowlist) - ${detail}`,
    };
  }

  return {
    allowed: true,
    reason: `ALLOWED: Cloudflare ingress hook is enabled and ${CLOUDFLARE_API_HOST} is allowlisted`,
  };
}

/**
 * Builds the Cloudflare Tunnel CNAME target for a tunnel id.
 */
export function buildTunnelCname(tunnelId: string): string {
  const trimmed = tunnelId.trim().toLowerCase();
  if (!TUNNEL_ID_PATTERN.test(trimmed)) {
    throw new CloudflareIngressError(
      'Cloudflare tunnel id must match ^[a-z0-9][a-z0-9-]{0,127}$',
      400,
      'INVALID_TUNNEL_ID'
    );
  }
  return `${trimmed}.cfargotunnel.com`;
}

/**
 * Redacts the Cloudflare API token by value (plus generic bearer/secret shapes) from an upstream
 * error body before it is attached to a thrown error or a log line.
 */
export function redactCloudflareError(body: string, token: string): string {
  const secret = token.trim();
  let output = body;
  if (secret.length > 0) {
    output = output.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) output = output.split(encoded).join('[REDACTED]');
  }
  output = redactSensitiveText(output).replace(/\s+/gu, ' ').trim();
  return output.length > MAX_ERROR_DETAIL_CHARS
    ? `${output.slice(0, MAX_ERROR_DETAIL_CHARS)}...`
    : output;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).filter((item): item is Record<string, unknown> => item !== null);
}

function pickString(
  item: Record<string, unknown> | null | undefined,
  ...keys: string[]
): string | null {
  if (!item) return null;
  for (const key of keys) {
    const value = item[key];
    if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  }
  return null;
}

function envelopeDetail(data: unknown): string {
  const record = asRecord(data);
  if (!record) return '';
  if (record.success !== false) return '';
  const errors = record.errors;
  if (errors === undefined || errors === null) return '';
  try {
    return JSON.stringify(errors);
  } catch {
    return 'Cloudflare API reported success=false';
  }
}

interface Transport {
  readonly token: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
}

async function cloudflareRequest(
  transport: Transport,
  method: string,
  path: string,
  options: { readonly body?: unknown } = {}
): Promise<{ readonly status: number; readonly data: unknown }> {
  const state = circuitState;
  const now = Date.now();
  let halfOpen = false;
  if (state.openUntil !== null) {
    if (now < state.openUntil || state.probeInFlight) {
      throw new CloudflareIngressError(
        'Cloudflare ingress circuit breaker is open',
        503,
        'CIRCUIT_OPEN'
      );
    }
    state.probeInFlight = true;
    halfOpen = true;
  }
  if (state.active >= MAX_CONCURRENT_REQUESTS) {
    if (halfOpen) state.probeInFlight = false;
    throw new CloudflareIngressError(
      'Cloudflare ingress is at concurrency limit',
      503,
      'CONNECTOR_BUSY'
    );
  }

  state.active++;
  const url = `${CLOUDFLARE_API_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`;
  const pathOnly = path.split('?')[0] ?? path;
  try {
    const response = await transport.fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${transport.token}`,
        Accept: 'application/json',
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(transport.timeoutMs),
    });

    if (response.status >= 500) {
      state.consecutiveFailures++;
      if (halfOpen || state.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
        state.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
      }
      throw new CloudflareIngressError(
        `Cloudflare API returned ${response.status} on ${method} ${pathOnly}`,
        502,
        'UPSTREAM_5XX'
      );
    }

    state.consecutiveFailures = 0;
    state.openUntil = null;

    const text = await response.text();
    let data: unknown = null;
    if (text.trim().length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    if (response.status === 401 || response.status === 403) {
      const detail = redactCloudflareError(text, transport.token);
      throw new CloudflareIngressError(
        `Cloudflare API rejected the ingress token (${response.status}) on ${method} ${pathOnly}${detail ? `: ${detail}` : ''}`,
        response.status,
        'UPSTREAM_AUTH_FAILED'
      );
    }
    if (!response.ok) {
      const detail = redactCloudflareError(text, transport.token);
      throw new CloudflareIngressError(
        `Cloudflare API request ${method} ${pathOnly} failed with status ${response.status}${detail ? `: ${detail}` : ''}`,
        response.status >= 400 && response.status < 500 ? response.status : 502,
        'UPSTREAM_HTTP_ERROR'
      );
    }

    const detail = envelopeDetail(data);
    if (detail.length > 0) {
      throw new CloudflareIngressError(
        `Cloudflare API rejected ${method} ${pathOnly}: ${redactCloudflareError(detail, transport.token)}`,
        502,
        'UPSTREAM_REJECTED'
      );
    }

    return { status: response.status, data };
  } catch (error) {
    if (error instanceof CloudflareIngressError) throw error;
    state.consecutiveFailures++;
    if (halfOpen || state.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      state.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    }
    const reason =
      error instanceof Error
        ? redactCloudflareError(error.message, transport.token)
        : 'Network failure';
    throw new CloudflareIngressError(
      `Cloudflare API request failed: ${reason.length > 0 ? reason : 'Network failure'}`,
      502,
      'UPSTREAM_NETWORK'
    );
  } finally {
    state.active--;
    if (halfOpen) state.probeInFlight = false;
  }
}

function requireIdentifier(value: string, label: string, code: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!HOSTNAME_PATTERN.test(trimmed) || trimmed.length === 0) {
    throw new CloudflareIngressError(
      `Cloudflare ${label} is not a valid bare hostname or zone name`,
      400,
      code
    );
  }
  return trimmed;
}

async function resolveZoneId(transport: Transport, zoneName: string): Promise<string> {
  const { data } = await cloudflareRequest(
    transport,
    'GET',
    `/zones?name=${encodeURIComponent(zoneName)}&per_page=1`
  );
  const zones = asArray(asRecord(data)?.result);
  const match =
    zones.find((zone) => pickString(zone, 'name')?.toLowerCase() === zoneName) ?? zones[0] ?? null;
  const zoneId = pickString(match, 'id');
  if (!zoneId) {
    throw new CloudflareIngressError(
      `Cloudflare zone '${zoneName}' was not found for the supplied token`,
      404,
      'ZONE_NOT_FOUND'
    );
  }
  return zoneId;
}

interface TunnelResolution {
  readonly tunnelId: string;
  readonly createdTunnelId: string | null;
}

async function ensureTunnel(
  transport: Transport,
  options: CloudflareIngressOptions
): Promise<TunnelResolution> {
  const directId = options.tunnelId?.trim();
  if (directId) {
    buildTunnelCname(directId);
    return { tunnelId: directId.toLowerCase(), createdTunnelId: null };
  }

  const tunnelName = options.tunnelName?.trim();
  const accountId = options.accountId?.trim();
  if (!tunnelName || !accountId) {
    throw new CloudflareIngressError(
      'Cloudflare ingress requires tunnelId or tunnelName plus accountId',
      400,
      'TUNNEL_REQUIRED'
    );
  }

  const lookup = await cloudflareRequest(
    transport,
    'GET',
    `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel?name=${encodeURIComponent(tunnelName)}&is_deleted=false`
  );
  const existing = asArray(asRecord(lookup.data)?.result).find(
    (tunnel) => pickString(tunnel, 'name') === tunnelName
  );
  const existingId = pickString(existing, 'id');
  if (existingId) return { tunnelId: existingId, createdTunnelId: null };

  const created = await cloudflareRequest(
    transport,
    'POST',
    `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel`,
    { body: { name: tunnelName, config_src: 'cloudflare' } }
  );
  const createdId = pickString(asRecord(asRecord(created.data)?.result), 'id');
  if (!createdId) {
    throw new CloudflareIngressError(
      'Cloudflare tunnel creation returned no tunnel id',
      502,
      'UPSTREAM_REJECTED'
    );
  }
  return { tunnelId: createdId, createdTunnelId: createdId };
}

async function configureTunnelIngress(
  transport: Transport,
  options: CloudflareIngressOptions,
  tunnelId: string,
  hostname: string
): Promise<void> {
  const accountId = options.accountId?.trim();
  if (!accountId) return;
  const service = options.serviceUrl?.trim() ?? 'http://localhost:80';
  await cloudflareRequest(
    transport,
    'PUT',
    `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`,
    {
      body: {
        config: {
          ingress: [{ hostname, service }, { service: 'http_status:404' }],
        },
      },
    }
  );
}

async function upsertDnsRecord(
  transport: Transport,
  zoneId: string,
  hostname: string,
  content: string
): Promise<{ readonly dnsRecordId: string; readonly created: boolean; readonly inSync: boolean }> {
  const lookup = await cloudflareRequest(
    transport,
    'GET',
    `/zones/${encodeURIComponent(zoneId)}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`
  );
  const existing = asArray(asRecord(lookup.data)?.result).find(
    (record) => pickString(record, 'name')?.toLowerCase() === hostname
  );
  const existingId = pickString(existing, 'id');

  const payload = {
    type: 'CNAME',
    name: hostname,
    content,
    proxied: true,
    ttl: 1,
    comment: 'MoonWitness paas ingress hook',
  };

  if (existingId) {
    const existingContent = pickString(existing, 'content');
    if (existingContent === content) {
      return { dnsRecordId: existingId, created: false, inSync: true };
    }
    const updated = await cloudflareRequest(
      transport,
      'PATCH',
      `/zones/${encodeURIComponent(zoneId)}/dns_records/${encodeURIComponent(existingId)}`,
      { body: payload }
    );
    const updatedId = pickString(asRecord(asRecord(updated.data)?.result), 'id') ?? existingId;
    return { dnsRecordId: updatedId, created: false, inSync: false };
  }

  const created = await cloudflareRequest(
    transport,
    'POST',
    `/zones/${encodeURIComponent(zoneId)}/dns_records`,
    { body: payload }
  );
  const createdId = pickString(asRecord(asRecord(created.data)?.result), 'id');
  if (!createdId) {
    throw new CloudflareIngressError(
      'Cloudflare DNS record creation returned no record id',
      502,
      'UPSTREAM_REJECTED'
    );
  }
  return { dnsRecordId: createdId, created: true, inSync: false };
}

async function rollbackCreatedTunnel(
  transport: Transport,
  options: CloudflareIngressOptions,
  createdTunnelId: string
): Promise<void> {
  const accountId = options.accountId?.trim();
  if (!accountId) return;
  try {
    await cloudflareRequest(
      transport,
      'DELETE',
      `/accounts/${encodeURIComponent(accountId)}/cfd_tunnel/${encodeURIComponent(createdTunnelId)}`
    );
  } catch {
    // Best-effort cleanup only: the original failure must remain the surfaced error.
  }
}

/**
 * Applies (idempotently) a Cloudflare DNS CNAME plus Tunnel public-hostname configuration for a
 * freshly provisioned workload.
 *
 * Fails closed: the egress + enablement gate runs first and no network call is attempted when the
 * hook is disabled or `api.cloudflare.com` is not allowlisted. The API token is used only for the
 * `Authorization` header and is never persisted, logged, or returned.
 */
export async function applyCloudflareIngress(
  options: CloudflareIngressOptions,
  deps: CloudflareIngressDeps = {}
): Promise<CloudflareIngressResult> {
  const gate = isCloudflareIngressAllowed(options, deps.egressPolicy ?? defaultEgressPolicy());
  if (!gate.allowed) {
    return { applied: false, reason: gate.reason };
  }

  const token = options.token.trim();
  if (token.length === 0) {
    return {
      applied: false,
      reason:
        'MISSING_TOKEN: Cloudflare API token must be resolved from a vault or MW_PAAS_SECRET_* reference',
    };
  }

  const transport: Transport = {
    token,
    timeoutMs: deps.timeoutMs ?? defaultTimeoutMs(),
    fetchImpl: deps.fetchImpl ?? fetch,
  };

  let hostname: string;
  let zoneName: string;
  try {
    hostname = requireIdentifier(options.hostname, 'hostname', 'INVALID_HOSTNAME');
    zoneName = requireIdentifier(options.zoneName, 'zone name', 'INVALID_ZONE');
  } catch (error) {
    const reason =
      error instanceof Error
        ? redactCloudflareError(error.message, token)
        : 'Cloudflare ingress options are invalid';
    return { applied: false, reason };
  }

  let createdTunnelId: string | null = null;
  try {
    const zoneId = await resolveZoneId(transport, zoneName);
    const tunnel = await ensureTunnel(transport, options);
    createdTunnelId = tunnel.createdTunnelId;

    await configureTunnelIngress(transport, options, tunnel.tunnelId, hostname);

    const record = await upsertDnsRecord(
      transport,
      zoneId,
      hostname,
      buildTunnelCname(tunnel.tunnelId)
    );

    return {
      applied: true,
      hostname,
      dnsRecordId: record.dnsRecordId,
      tunnelId: tunnel.tunnelId,
      reason: record.inSync
        ? 'IN_SYNC: Cloudflare CNAME and tunnel ingress already matched'
        : 'APPLIED: Cloudflare CNAME and tunnel ingress configured',
    };
  } catch (error) {
    if (createdTunnelId !== null) {
      await rollbackCreatedTunnel(transport, options, createdTunnelId);
    }
    const message =
      error instanceof Error
        ? redactCloudflareError(error.message, token)
        : 'Cloudflare ingress failed';
    return {
      applied: false,
      hostname,
      reason: message.length > 0 ? message : 'Cloudflare ingress failed',
    };
  }
}
