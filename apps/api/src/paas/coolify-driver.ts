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
  type PaasProvisionInput,
  type PaasProvisionResult,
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
      /([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY)[A-Za-z0-9_]*\s*[=:]\s*)(\S+)/giu,
      '$1[REDACTED]'
    );
}

async function protectedJsonRequest(
  ctx: PaasDriverContext,
  method: string,
  path: string,
  options: { readonly body?: unknown; readonly allowNotFound?: boolean } = {}
): Promise<{ readonly status: number; readonly data: unknown; readonly text: string }> {
  const targetUrl = `${ctx.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  const state = stateForOrigin(ctx.baseUrl);
  const now = Date.now();
  let halfOpen = false;
  if (state.openUntil !== null) {
    if (now < state.openUntil || state.probeInFlight) {
      throw new PaasDriverError('Coolify connector circuit breaker is open', 503, 'CIRCUIT_OPEN');
    }
    state.probeInFlight = true;
    halfOpen = true;
  }
  if (state.active >= MAX_CONCURRENT_REQUESTS) {
    if (halfOpen) state.probeInFlight = false;
    throw new PaasDriverError('Coolify connector is at concurrency limit', 503, 'CONNECTOR_BUSY');
  }

  state.active++;
  try {
    const response = await ctx.fetchImpl(targetUrl, {
      method,
      headers: {
        Authorization: `Bearer ${ctx.credential}`,
        Accept: 'application/json',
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
        `Coolify API returned ${response.status} on ${method} ${path}`,
        502,
        'UPSTREAM_5XX'
      );
    }

    state.consecutiveFailures = 0;
    state.openUntil = null;

    const text = await response.text();
    if (response.status === 401 || response.status === 403) {
      throw new PaasDriverError(
        'Coolify API rejected connector credentials (401/403). Verify API access and token.',
        response.status,
        'UPSTREAM_AUTH_FAILED'
      );
    }
    if (response.status === 404 && options.allowNotFound) {
      return { status: 404, data: null, text };
    }
    if (!response.ok) {
      throw new PaasDriverError(
        `Coolify API request ${method} ${path} failed with status ${response.status}`,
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
    throw new PaasDriverError(`Coolify API request failed: ${reason}`, 502, 'UPSTREAM_NETWORK');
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
  return rec ? pickString(rec, 'name', 'uuid') : null;
}

function mapCoolifyResource(
  kind: PaasWorkloadKind,
  item: Record<string, unknown>,
  capabilities: readonly PaasCapability[]
): DiscoveredWorkload | null {
  const externalUuid = pickString(item, 'uuid', 'id');
  if (!externalUuid) return null;
  const name = pickString(item, 'name', 'description') ?? `${kind}-${externalUuid.slice(0, 8)}`;
  const fqdn = pickString(item, 'fqdn', 'domains', 'ip');
  const runtimeStatus = pickString(item, 'status') ?? (kind === 'project' ? 'active' : 'unknown');
  const projectName = nestedName(item.project) ?? pickString(item, 'project_name');
  const environmentName = nestedName(item.environment) ?? pickString(item, 'environment_name');
  const metadata: Record<string, unknown> = {
    type: pickString(item, 'type', 'build_pack', 'git_branch'),
    server_uuid: pickString(item, 'server_uuid'),
  };

  return {
    externalUuid,
    externalKind: kind,
    name,
    projectName,
    environmentName,
    fqdn,
    runtimeStatus,
    capabilities,
    metadata,
  };
}

function resolveActionEndpoint(
  target: { readonly externalUuid: string; readonly externalKind: PaasWorkloadKind },
  action: PaasControlAction,
  force: boolean
): { readonly method: string; readonly path: string } {
  const uuid = encodeURIComponent(target.externalUuid);
  if (target.externalKind === 'application') {
    if (action === 'deploy') {
      return { method: 'POST', path: `/deploy?uuid=${uuid}${force ? '&force=true' : ''}` };
    }
    return { method: 'POST', path: `/applications/${uuid}/${action}` };
  }
  if (
    target.externalKind === 'service' &&
    (action === 'start' || action === 'stop' || action === 'restart')
  ) {
    return { method: 'POST', path: `/services/${uuid}/${action}` };
  }
  if (
    target.externalKind === 'database' &&
    (action === 'start' || action === 'stop' || action === 'restart')
  ) {
    return { method: 'POST', path: `/databases/${uuid}/${action}` };
  }
  throw new PaasDriverError(
    `Action '${action}' is not supported for resource kind '${target.externalKind}'`,
    400,
    'UNSUPPORTED_ACTION'
  );
}

/**
 * Coolify v4 REST API adapter (`<host>/api/v1`).
 */
export const coolifyDriver: PaasConnectorDriver = {
  descriptor: {
    id: 'coolify',
    label: 'Coolify v4',
    implemented: true,
    capabilities: ['deploy', 'start', 'stop', 'restart', 'logs', 'envs'],
    summary:
      'Manages Coolify v4 servers, projects, applications, Compose services, databases, logs, and envs.',
  },

  async testConnection(ctx): Promise<PaasConnectionResult> {
    const started = Date.now();
    const versionRes = await protectedJsonRequest(ctx, 'GET', '/version');
    const healthRes = await protectedJsonRequest(ctx, 'GET', '/healthcheck', {
      allowNotFound: true,
    });
    const latencyMs = Math.max(1, Date.now() - started);

    const version =
      typeof versionRes.data === 'string'
        ? versionRes.data.trim()
        : (pickString(asRecord(versionRes.data) ?? {}, 'version') ??
          (versionRes.text.trim() || null));

    const health =
      healthRes.status === 404
        ? null
        : typeof healthRes.data === 'string'
          ? healthRes.data.trim()
          : (pickString(asRecord(healthRes.data) ?? {}, 'status', 'message') ?? 'ok');

    return {
      ok: true,
      version,
      health,
      latencyMs,
      message: `Connected to Coolify${version ? ` ${version}` : ''} in ${latencyMs}ms`,
    };
  },

  async discoverWorkloads(ctx): Promise<readonly DiscoveredWorkload[]> {
    const [serversRes, projectsRes, appsRes, servicesRes, dbsRes] = await Promise.all([
      protectedJsonRequest(ctx, 'GET', '/servers', { allowNotFound: true }),
      protectedJsonRequest(ctx, 'GET', '/projects', { allowNotFound: true }),
      protectedJsonRequest(ctx, 'GET', '/applications', { allowNotFound: true }),
      protectedJsonRequest(ctx, 'GET', '/services', { allowNotFound: true }),
      protectedJsonRequest(ctx, 'GET', '/databases', { allowNotFound: true }),
    ]);

    const discovered: DiscoveredWorkload[] = [];
    for (const row of asArray(serversRes.data)) {
      const mapped = mapCoolifyResource('server', row, []);
      if (mapped) discovered.push(mapped);
    }
    for (const row of asArray(projectsRes.data)) {
      const mapped = mapCoolifyResource('project', row, []);
      if (mapped) discovered.push(mapped);
    }
    for (const row of asArray(appsRes.data)) {
      const mapped = mapCoolifyResource('application', row, [
        'deploy',
        'start',
        'stop',
        'restart',
        'logs',
        'envs',
      ]);
      if (mapped) discovered.push(mapped);
    }
    for (const row of asArray(servicesRes.data)) {
      const mapped = mapCoolifyResource('service', row, ['start', 'stop', 'restart']);
      if (mapped) discovered.push(mapped);
    }
    for (const row of asArray(dbsRes.data)) {
      const mapped = mapCoolifyResource('database', row, ['start', 'stop', 'restart']);
      if (mapped) discovered.push(mapped);
    }
    return discovered;
  },

  async executeAction(ctx, target, action, options = {}): Promise<PaasActionResult> {
    const endpoint = resolveActionEndpoint(target, action, options.force === true);
    const res = await protectedJsonRequest(ctx, endpoint.method, endpoint.path);
    const body = asRecord(res.data);
    const deployments = Array.isArray(body?.deployments) ? body.deployments : [];
    const firstDeployment = deployments.length > 0 ? asRecord(deployments[0]) : null;
    const externalRef =
      pickString(firstDeployment ?? {}, 'deployment_uuid') ??
      pickString(body ?? {}, 'deployment_uuid', 'uuid');
    const message =
      pickString(body ?? {}, 'message') ??
      `${action} requested for ${target.externalKind} ${target.externalUuid}`;
    return { accepted: true, message, externalRef };
  },

  async fetchLogs(ctx, target, lines): Promise<PaasLogsResult> {
    if (target.externalKind !== 'application') {
      throw new PaasDriverError(
        `Log streaming via API is only supported for 'application' resources`,
        400,
        'UNSUPPORTED_LOGS_KIND'
      );
    }
    const clamped = Math.max(1, Math.min(500, Math.trunc(lines || 100)));
    const res = await protectedJsonRequest(
      ctx,
      'GET',
      `/applications/${encodeURIComponent(target.externalUuid)}/logs?lines=${clamped}`
    );
    const rec = asRecord(res.data);
    const rawLogs =
      typeof res.data === 'string'
        ? res.data
        : (pickString(rec ?? {}, 'logs', 'output', 'data') ?? res.text);
    const safeRaw = redactSensitiveText(rawLogs);
    const splitLines = safeRaw.length > 0 ? safeRaw.split(/\r?\n/u) : [];
    return { lines: splitLines, raw: safeRaw };
  },

  async listEnvs(ctx, target): Promise<readonly PaasEnvSummary[]> {
    if (target.externalKind !== 'application') {
      throw new PaasDriverError(
        `Environment variables API is only supported for 'application' resources`,
        400,
        'UNSUPPORTED_ENVS_KIND'
      );
    }
    const res = await protectedJsonRequest(
      ctx,
      'GET',
      `/applications/${encodeURIComponent(target.externalUuid)}/envs`
    );
    return asArray(res.data).map((item) => ({
      uuid: pickString(item, 'uuid'),
      key: pickString(item, 'key') ?? '',
      isBuildTime: item.is_build_time === true,
      isPreview: item.is_preview === true,
      hasValue:
        typeof item.value === 'string'
          ? item.value.length > 0
          : Boolean(item.is_shown_once !== undefined || item.key),
    }));
  },

  async upsertEnv(
    ctx,
    target,
    input: PaasEnvUpsertInput
  ): Promise<{ readonly key: string; readonly updated: boolean }> {
    if (target.externalKind !== 'application') {
      throw new PaasDriverError(
        `Environment variables API is only supported for 'application' resources`,
        400,
        'UNSUPPORTED_ENVS_KIND'
      );
    }
    const payload = {
      key: input.key,
      value: input.value,
      is_build_time: input.isBuildTime === true,
      is_preview: input.isPreview === true,
    };
    const path = `/applications/${encodeURIComponent(target.externalUuid)}/envs`;
    try {
      await protectedJsonRequest(ctx, 'POST', path, { body: payload });
      return { key: input.key, updated: false };
    } catch (error) {
      if (
        error instanceof PaasDriverError &&
        (error.statusCode === 409 || error.statusCode === 422)
      ) {
        await protectedJsonRequest(ctx, 'PATCH', path, { body: payload });
        return { key: input.key, updated: true };
      }
      throw error;
    }
  },

  /**
   * Provisions a rendered blueprint stack as a Coolify Docker Compose service.
   *
   * Distinct from `executeAction`: this creates a new upstream resource rather than acting on an
   * existing one, and the rendered template is the only thing transmitted (never the credential).
   */
  async provisionBlueprint(ctx, input: PaasProvisionInput): Promise<PaasProvisionResult> {
    const projectName = input.targetProject.trim();
    const environmentName = input.targetEnvironment.trim();
    const stackName = input.name.trim();
    if (projectName.length === 0 || environmentName.length === 0 || stackName.length === 0) {
      throw new PaasDriverError(
        'Blueprint provisioning requires a non-empty project, environment, and stack name',
        400,
        'PROVISION_INVALID_INPUT'
      );
    }

    const body = {
      name: stackName,
      project_name: projectName,
      environment_name: environmentName,
      docker_compose_raw: JSON.stringify(input.template),
      instant_deploy: false,
    };

    const res = await protectedJsonRequest(ctx, 'POST', '/services', { body });
    const record = asRecord(res.data);
    const externalUuid =
      pickString(record ?? {}, 'uuid', 'id') ??
      pickString(asRecord(record?.service) ?? {}, 'uuid', 'id');

    return {
      accepted: true,
      message:
        pickString(record ?? {}, 'message') ??
        `Blueprint '${input.blueprintSlug}' provisioned as Coolify service '${stackName}'`,
      externalUuid,
      externalKind: 'service',
      externalRef: externalUuid,
    };
  },

  /**
   * Compensating delete for a partially provisioned Compose service.
   *
   * Coolify signals an already-deleted resource with 404, which counts as success: the caller's
   * intent ("that stack must not exist") is satisfied either way.
   */
  async rollbackProvision(ctx, target): Promise<boolean> {
    if (target.externalKind !== 'service') return false;
    const uuid = encodeURIComponent(target.externalUuid);
    try {
      await protectedJsonRequest(ctx, 'DELETE', `/services/${uuid}`, { allowNotFound: true });
      return true;
    } catch (error) {
      if (error instanceof PaasDriverError) return false;
      return false;
    }
  },
};
