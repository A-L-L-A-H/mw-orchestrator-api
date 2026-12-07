import {
  PaasDriverError,
  type DiscoveredWorkload,
  type PaasActionResult,
  type PaasCapability,
  type PaasConnectionResult,
  type PaasConnectorDriver,
  type PaasControlAction,
  type PaasDriverContext,
  type PaasEnvSummary,
  type PaasEnvUpsertInput,
  type PaasLogsResult,
  type PaasWorkloadKind,
} from './driver.js';

const MAX_CONCURRENT_REQUESTS = 8;
const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 10_000;

interface TransportState {
  active: number;
  consecutiveFailures: number;
  openUntil: number | null;
  probeInFlight: boolean;
}

const transportStates = new Map<string, TransportState>();

function stateForOrigin(baseUrl: string): TransportState {
  const origin = new URL(baseUrl).origin;
  let state = transportStates.get(origin);
  if (!state) {
    state = { active: 0, consecutiveFailures: 0, openUntil: null, probeInFlight: false };
    transportStates.set(origin, state);
  }
  return state;
}

export function redactSensitiveText(input: string): string {
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/giu, '$1[REDACTED]')
    .replace(
      /([A-Za-z0-9_-]*(?:TOKEN|SECRET|PASSWORD|API[-_]?KEY)[A-Za-z0-9_-]*\s*[=:])\s*(\S+)/giu,
      '$1[REDACTED]'
    );
}

function buildAuthHeaders(credential: string): Record<string, string> {
  const trimmed = credential.trim();
  if (trimmed.length === 0) return {};
  const looksLikeJwt = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(trimmed);
  if (looksLikeJwt) {
    return { Authorization: `Bearer ${trimmed}` };
  }
  return { 'X-API-Key': trimmed };
}

async function protectedJsonRequest(
  ctx: PaasDriverContext,
  method: string,
  path: string,
  options: { readonly body?: unknown; readonly allowNotFound?: boolean } = {}
): Promise<{ readonly status: number; readonly data: unknown; readonly text: string }> {
  const targetUrl = `${ctx.baseUrl}${path.startsWith('/') ? path : `//${path}`}`;
  const state = stateForOrigin(ctx.baseUrl);
  const now = Date.now();
  let halfOpen = false;
  if (state.openUntil !== null) {
    if (now < state.openUntil || state.probeInFlight) {
      throw new PaasDriverError('Portainer connector circuit breaker is open', 503, 'CIRCUIT_OPEN');
    }
    state.probeInFlight = true;
    halfOpen = true;
  }
  if (state.active >= MAX_CONCURRENT_REQUESTS) {
    if (halfOpen) state.probeInFlight = false;
    throw new PaasDriverError('Portainer connector is at concurrency limit', 503, 'CONNECTOR_BUSY');
  }

  state.active++;
  try {
    const authHeaders = buildAuthHeaders(ctx.credential);
    const response = await ctx.fetchImpl(targetUrl, {
      method,
      headers: {
        Accept: 'application/json',
        ...authHeaders,
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });

    if (response.status >= 500) {
      state.consecutiveFailures++;
      if (halfOpen || state.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
        state.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
      }
      throw new PaasDriverError(
        `Portainer API returned ${response.status} on ${method} ${path}`,
        502,
        'UPSTREAM_5XX'
      );
    }

    state.consecutiveFailures = 0;
    state.openUntil = null;

    const text = await response.text();
    if (response.status === 401 || response.status === 403) {
      throw new PaasDriverError(
        'Portainer API rejected connector credentials (401/403). Verify API access and token.',
        response.status,
        'UPSTREAM_AUTH_FAILED'
      );
    }
    if (response.status === 404 && options.allowNotFound) {
      return { status: 404, data: null, text };
    }
    if (!response.ok) {
      throw new PaasDriverError(
        `Portainer API request ${method} ${path} failed with status ${response.status}`,
        response.status >= 400 && response.status < 500 ? response.status : 502,
        'UPSTREAM_HTTP_ERROR'
      );
    }

    let data: unknown = null;
    if (text.trim().length > 0) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    return { status: response.status, data, text };
  } catch (error) {
    if (error instanceof PaasDriverError) throw error;
    state.consecutiveFailures++;
    if (halfOpen || state.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      state.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
    }
    const reason = error instanceof Error ? redactSensitiveText(error.message) : 'Network failure';
    throw new PaasDriverError(`Portainer API request failed: ${reason}`, 502, 'UPSTREAM_NETWORK');
  } finally {
    state.active--;
    if (halfOpen) state.probeInFlight = false;
  }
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

function pickString(item: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const val = item[key];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return null;
}

function nestedName(value: unknown): string | null {
  const rec = asRecord(value);
  return rec ? pickString(rec, 'Name', 'name', 'uuid') : null;
}

function mapPortainerContainer(
  item: Record<string, unknown>,
  endpointId: number,
  capabilities: readonly PaasCapability[]
): DiscoveredWorkload | null {
  const externalUuid = pickString(item, 'Id', 'id');
  if (!externalUuid) return null;
  const name = pickString(item, 'Names', 'name') ?? `container-${externalUuid.slice(0, 8)}`;
  const status = pickString(item, 'Status', 'State', 'status') ?? 'unknown';
  const image = pickString(item, 'Image', 'image') ?? '';
  const projectName = pickString(item, 'Labels', 'com.docker.compose.project');
  const environmentName = pickString(item, 'Labels', 'com.docker.compose.service');
  const fqdn = pickString(item, 'Labels', 'traefik.host');
  const metadata: Record<string, unknown> = {
    image,
    endpoint_id: endpointId,
    labels: item.Labels ?? item.labels ?? {},
    ports: item.Ports ?? item.ports ?? [],
    state: item.State ?? item.state ?? null,
  };

  return {
    externalUuid,
    externalKind: 'service',
    name,
    projectName,
    environmentName,
    fqdn,
    runtimeStatus: status,
    capabilities,
    metadata,
  };
}

function mapPortainerStack(
  item: Record<string, unknown>,
  capabilities: readonly PaasCapability[]
): DiscoveredWorkload | null {
  const externalUuid = pickString(item, 'Id', 'id');
  if (!externalUuid) return null;
  const name = pickString(item, 'Name', 'name') ?? `stack-${externalUuid.slice(0, 8)}`;
  const status = pickString(item, 'Status', 'status') ?? 'active';
  const projectName = pickString(item, 'ProjectName', 'project_name');
  const environmentName = pickString(item, 'Name', 'name');
  const fqdn = null;
  const metadata: Record<string, unknown> = {
    type: 'stack',
    status: item.Status ?? item.status ?? null,
    swarm_id: item.SwarmId ?? item.swarm_id ?? null,
  };

  return {
    externalUuid,
    externalKind: 'application',
    name,
    projectName,
    environmentName,
    fqdn,
    runtimeStatus: status,
    capabilities,
    metadata,
  };
}

function resolveActionEndpoint(
  target: { readonly externalUuid: string; readonly externalKind: PaasWorkloadKind },
  action: PaasControlAction
): { readonly method: string; readonly path: string } {
  const uuid = encodeURIComponent(target.externalUuid);
  if (target.externalKind === 'application') {
    if (action === 'deploy') {
      return { method: 'POST', path: `/api/stacks/${uuid}/start` };
    }
    return { method: 'POST', path: `/api/stacks/${uuid}/${action}` };
  }
  if (
    target.externalKind === 'service' &&
    (action === 'start' || action === 'stop' || action === 'restart')
  ) {
    return { method: 'POST', path: `/api/endpoints/${uuid}/docker/containers/${uuid}/${action}` };
  }
  throw new PaasDriverError(
    `Action '${action}' is not supported for resource kind '${target.externalKind}'`,
    400,
    'UNSUPPORTED_ACTION'
  );
}

export const portainerDriver: PaasConnectorDriver = {
  descriptor: {
    id: 'portainer',
    label: 'Portainer',
    implemented: true,
    capabilities: ['deploy', 'start', 'stop', 'restart', 'logs', 'envs', 'discover'],
    summary:
      'Manages Portainer stacks, containers, logs, and environment variables via the Portainer REST API.',
  },

  async testConnection(ctx): Promise<PaasConnectionResult> {
    const started = Date.now();
    try {
      const res = await protectedJsonRequest(ctx, 'GET', '/api/endpoints', { allowNotFound: true });
      const latencyMs = Math.max(1, Date.now() - started);
      const data = asRecord(res.data);
      const version = data ? pickString(data, 'version', 'Version') : null;
      const endpoints = Array.isArray(res.data) ? res.data.length : 0;
      return {
        ok: true,
        version,
        health: 'ok',
        latencyMs,
        message: `Connected to Portainer (${endpoints} endpoint(s)) in ${latencyMs}ms`,
      };
    } catch (error) {
      const latencyMs = Math.max(1, Date.now() - started);
      throw new PaasDriverError(
        `Portainer connection test failed: ${redactSensitiveText(
          error instanceof Error ? error.message : String(error)
        )}`,
        502,
        'CONNECTION_TEST_FAILED'
      );
    }
  },

  async discoverWorkloads(ctx): Promise<readonly DiscoveredWorkload[]> {
    const [endpointsRes, stacksRes] = await Promise.all([
      protectedJsonRequest(ctx, 'GET', '/api/endpoints', { allowNotFound: true }),
      protectedJsonRequest(ctx, 'GET', '/api/stacks', { allowNotFound: true }),
    ]);

    const discovered: DiscoveredWorkload[] = [];
    const endpoints = asArray(endpointsRes.data);
    for (const ep of endpoints) {
      const endpointId = typeof ep.Id === 'number' ? ep.Id : typeof ep.id === 'number' ? ep.id : 1;
      const containersRes = await protectedJsonRequest(
        ctx,
        'GET',
        `/api/endpoints/${endpointId}/docker/containers/json?all=true`,
        { allowNotFound: true }
      );
      for (const row of asArray(containersRes.data)) {
        const mapped = mapPortainerContainer(row, endpointId, ['start', 'stop', 'restart', 'logs']);
        if (mapped) discovered.push(mapped);
      }
    }
    for (const row of asArray(stacksRes.data)) {
      const mapped = mapPortainerStack(row, ['deploy', 'start', 'stop', 'restart', 'logs', 'envs']);
      if (mapped) discovered.push(mapped);
    }
    return discovered;
  },

  async executeAction(ctx, target, action, options = {}): Promise<PaasActionResult> {
    const endpoint = resolveActionEndpoint(target, action);
    const res = await protectedJsonRequest(ctx, endpoint.method, endpoint.path);
    const body = asRecord(res.data);
    const message =
      pickString(body ?? {}, 'message') ??
      `${action} requested for ${target.externalKind} ${target.externalUuid}`;
    return { accepted: true, message, externalRef: null };
  },

  async fetchLogs(ctx, target, lines): Promise<PaasLogsResult> {
    if (target.externalKind !== 'service') {
      throw new PaasDriverError(
        `Log streaming via API is only supported for 'service' (container) resources`,
        400,
        'UNSUPPORTED_LOGS_KIND'
      );
    }
    const clamped = Math.max(1, Math.min(500, Math.trunc(lines || 100)));
    const res = await protectedJsonRequest(
      ctx,
      'GET',
      `/api/endpoints/1/docker/containers/${encodeURIComponent(target.externalUuid)}/logs?stdout=true&stderr=true&tail=${clamped}`
    );
    const rawLogs = typeof res.data === 'string' ? res.data : res.text;
    const safeRaw = redactSensitiveText(rawLogs);
    const splitLines = safeRaw.length > 0 ? safeRaw.split(/\r?\n/u) : [];
    return { lines: splitLines, raw: safeRaw };
  },

  async listEnvs(ctx, target): Promise<readonly PaasEnvSummary[]> {
    if (target.externalKind !== 'application') {
      throw new PaasDriverError(
        `Environment variables API is only supported for 'application' (stack) resources`,
        400,
        'UNSUPPORTED_ENVS_KIND'
      );
    }
    const res = await protectedJsonRequest(
      ctx,
      'GET',
      `/api/stacks/${encodeURIComponent(target.externalUuid)}/env`
    );
    return asArray(res.data).map((item) => ({
      uuid: pickString(item, 'uuid', 'id'),
      key: pickString(item, 'key', 'name') ?? '',
      isBuildTime: false,
      isPreview: false,
      hasValue: typeof item.value === 'string' && item.value.length > 0,
    }));
  },

  async upsertEnv(
    ctx,
    target,
    input: PaasEnvUpsertInput
  ): Promise<{ readonly key: string; readonly updated: boolean }> {
    if (target.externalKind !== 'application') {
      throw new PaasDriverError(
        `Environment variables API is only supported for 'application' (stack) resources`,
        400,
        'UNSUPPORTED_ENVS_KIND'
      );
    }
    const payload = {
      env: [
        {
          key: input.key,
          value: input.value,
        },
      ],
    };
    const path = `/api/stacks/${encodeURIComponent(target.externalUuid)}/env`;
    try {
      await protectedJsonRequest(ctx, 'POST', path, { body: payload });
      return { key: input.key, updated: false };
    } catch (error) {
      if (
        error instanceof PaasDriverError &&
        (error.statusCode === 409 || error.statusCode === 422)
      ) {
        await protectedJsonRequest(ctx, 'PUT', path, { body: payload });
        return { key: input.key, updated: true };
      }
      throw error;
    }
  },
};
