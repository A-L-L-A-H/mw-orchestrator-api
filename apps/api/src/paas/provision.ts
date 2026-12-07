import type { Knex } from 'knex';
import {
  PaasDriverError,
  type PaasConnectorDriver,
  type PaasDriverContext,
  type PaasDriverRegistry,
  type PaasProvisionResult,
} from './driver.js';
import {
  blueprintCommandId,
  loadBlueprint,
  parseBlueprintRow,
  resolveBlueprintTemplate,
  summarizeProvisionError,
  validateBlueprintParameters,
  PaasBlueprintError,
  type PaasBlueprintSpec,
} from './blueprints.js';
import {
  recordPaasActionLog,
  resolveConnectorCredential,
  validateConnectorEgress,
  type StoredConnectorRow,
} from './service.js';
import type { PaasEnvConfig } from './config.js';
import { redactSensitiveText } from './coolify-driver.js';
import {
  applyCloudflareIngress,
  type CloudflareIngressOptions,
  type CloudflareIngressResult,
} from './cloudflare-ingress.js';

/** Terminal or in-flight state of a provision job. Mirrors `paas.provision_job.status`. */
export type PaasProvisionStatus =
  'queued' | 'running' | 'succeeded' | 'failed' | 'rolled_back' | 'cancelled';

/** Row shape read back from `paas_provision_jobs`. */
interface ProvisionJobRow {
  readonly id: number;
  readonly connector_id: number;
  readonly blueprint_id: number;
  readonly company_id: number | null;
  readonly target_project: string | null;
  readonly target_environment: string | null;
  readonly requested_by: string;
  readonly status: PaasProvisionStatus;
  readonly command_id: string;
  readonly workload_id: number | null;
  readonly error_summary: string | null;
  readonly started_at: string | null;
  readonly completed_at: string | null;
  readonly notes: string | null;
}

/** One page of provision jobs. */
export interface ProvisionJobPage {
  readonly items: readonly Record<string, unknown>[];
  readonly total: number;
}

/**
 * Typed failure raised while orchestrating a provision.
 * `statusCode` maps directly to an HTTP response.
 */
export class PaasProvisionError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string
  ) {
    super(message);
    this.name = 'PaasProvisionError';
  }
}

const CONTROL_ACTIONS_SUPPORTING_PROVISION: readonly string[] = [
  'coolify',
  'cloud_agent',
  'dokploy',
  'portainer',
  'custom',
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Public projection of a provision job row. Never exposes credential material.
 */
export function presentProvisionJob(
  row: ProvisionJobRow,
  context: {
    readonly blueprintSlug?: string | null;
    readonly connectorCode?: string | null;
  } = {}
): Record<string, unknown> {
  return {
    id: Number(row.id),
    connector_id: Number(row.connector_id),
    connector_code: context.connectorCode ?? null,
    blueprint_id: Number(row.blueprint_id),
    blueprint_slug: context.blueprintSlug ?? null,
    company_id: row.company_id === null ? null : Number(row.company_id),
    target_project: row.target_project,
    target_environment: row.target_environment,
    requested_by: String(row.requested_by),
    status: row.status,
    command_id: String(row.command_id),
    workload_id: row.workload_id === null ? null : Number(row.workload_id),
    error_summary: row.error_summary,
    started_at: row.started_at,
    completed_at: row.completed_at,
    notes: row.notes,
  };
}

/**
 * Resolves the blueprint/connector/driver triple and validates every precondition before any
 * upstream call is attempted.
 *
 * Fail-closed order:
 * 1. connector exists and is enabled
 * 2. driver is registered
 * 3. driver implements `provisionBlueprint`
 * 4. blueprint is visible, enabled, and compatible with the connector driver
 * 5. egress policy permits the endpoint
 *
 * @throws PaasProvisionError on any failed precondition
 */
async function resolveProvisionContext(
  db: Knex,
  drivers: PaasDriverRegistry,
  params: {
    readonly connectorId: number;
    readonly blueprintSlug: string;
    readonly companyId: number | null;
    readonly config: PaasEnvConfig;
  }
): Promise<{
  readonly connector: StoredConnectorRow;
  readonly driver: PaasConnectorDriver;
  readonly spec: PaasBlueprintSpec;
  readonly baseUrl: string;
}> {
  const connector = await db('paas_connectors')
    .where({ id: params.connectorId })
    .first<StoredConnectorRow>();

  if (!connector) {
    throw new PaasProvisionError(
      `Connector ${params.connectorId} was not found`,
      404,
      'CONNECTOR_NOT_FOUND'
    );
  }
  if (!(connector.enabled === true || connector.enabled === 1)) {
    throw new PaasProvisionError(
      `Connector '${connector.code}' is disabled`,
      400,
      'CONNECTOR_DISABLED'
    );
  }

  const driver = drivers.get(connector.driver);
  if (!driver) {
    throw new PaasProvisionError(
      `No registered driver for '${connector.driver}'`,
      400,
      'DRIVER_NOT_FOUND'
    );
  }
  if (typeof driver.provisionBlueprint !== 'function') {
    throw new PaasProvisionError(
      `Driver '${connector.driver}' does not support blueprint provisioning`,
      400,
      'DRIVER_UNSUPPORTED'
    );
  }
  if (!CONTROL_ACTIONS_SUPPORTING_PROVISION.includes(connector.driver)) {
    throw new PaasProvisionError(
      `Driver '${connector.driver}' is not a supported provision target`,
      400,
      'DRIVER_UNSUPPORTED'
    );
  }

  const spec = await loadBlueprint(db, params.blueprintSlug, params.companyId);
  if (spec.driverCompatibility !== connector.driver) {
    throw new PaasProvisionError(
      `Blueprint '${spec.slug}' targets driver '${spec.driverCompatibility}', not '${connector.driver}'`,
      400,
      'BLUEPRINT_DRIVER_MISMATCH'
    );
  }

  // Egress gate runs before any credential resolution or network call.
  const baseUrl = validateConnectorEgress(connector, params.config);

  return { connector, driver, spec, baseUrl };
}

/**
 * Provisions a blueprint stack on a connector's upstream PaaS.
 *
 * Idempotent: the derived `command_id` is unique per (blueprint, connector, project,
 * environment, secret-value fingerprint). A replay returns the existing job rather than
 * provisioning twice.
 *
 * @returns The persisted provision job row (projected)
 * @throws PaasProvisionError when a precondition or the upstream call fails
 */
export async function provisionBlueprint(
  db: Knex,
  drivers: PaasDriverRegistry,
  params: {
    readonly connectorId: number;
    readonly blueprintSlug: string;
    readonly parameterValues: Readonly<Record<string, unknown>>;
    readonly targetProject: string;
    readonly targetEnvironment: string;
    readonly companyId: number | null;
    readonly requestedBy: string;
    readonly actorLogin: string;
    readonly config: PaasEnvConfig;
    readonly environment: Readonly<Record<string, string | undefined>>;
    readonly fetchImpl?: typeof fetch;
    readonly name?: string;
    /** Optional Cloudflare DNS/Tunnel hook executed only after a successful provision. */
    readonly ingress?: Omit<CloudflareIngressOptions, 'token'> & { readonly token: string };
  }
): Promise<Record<string, unknown>> {
  const { connector, driver, spec, baseUrl } = await resolveProvisionContext(db, drivers, {
    connectorId: params.connectorId,
    blueprintSlug: params.blueprintSlug,
    companyId: params.companyId,
    config: params.config,
  });

  // Parameter validation and template rendering happen before any job row is written so a
  // malformed request never leaves a queued job behind.
  const values = validateBlueprintParameters(spec, params.parameterValues);
  const rendered = resolveBlueprintTemplate(spec, values);

  const targetProject = params.targetProject.trim();
  const targetEnvironment = params.targetEnvironment.trim();
  if (targetProject.length === 0 || targetEnvironment.length === 0) {
    throw new PaasProvisionError(
      'Provisioning requires a non-empty target project and environment',
      400,
      'PROVISION_INVALID_INPUT'
    );
  }

  const commandId = blueprintCommandId(
    spec.slug,
    params.connectorId,
    targetProject,
    targetEnvironment,
    values
  );

  const existing = await db('paas_provision_jobs')
    .where({ command_id: commandId })
    .first<ProvisionJobRow>();

  if (existing) {
    // Idempotent replay: return the prior job without touching the upstream PaaS.
    if (existing.status === 'succeeded' || existing.status === 'running') {
      return presentProvisionJob(existing, {
        blueprintSlug: spec.slug,
        connectorCode: connector.code,
      });
    }
    if (existing.status === 'failed' || existing.status === 'cancelled') {
      throw new PaasProvisionError(
        `Provision job ${existing.id} already ${existing.status} for command ${commandId}`,
        409,
        'PROVISION_STATE_CONFLICT'
      );
    }
  }

  const now = new Date().toISOString();
  let jobId: number;

  if (existing) {
    jobId = Number(existing.id);
    await db('paas_provision_jobs').where({ id: jobId }).update({
      status: 'running',
      started_at: now,
      error_summary: null,
    });
  } else {
    const inserted = await db('paas_provision_jobs').insert({
      connector_id: params.connectorId,
      blueprint_id: await blueprintIdFor(db, spec.slug, params.connectorId),
      company_id: params.companyId,
      target_project: targetProject,
      target_environment: targetEnvironment,
      requested_by: params.requestedBy,
      status: 'running',
      command_id: commandId,
      started_at: now,
    });
    jobId = Number(Array.isArray(inserted) ? inserted[0] : inserted);
  }

  try {
    const ctx: PaasDriverContext = {
      baseUrl,
      credential: await resolveConnectorCredential(connector, params.environment),
      timeoutMs: params.config.timeoutMs,
      fetchImpl: params.fetchImpl ?? fetch,
    };

    const result: PaasProvisionResult = await driver.provisionBlueprint!(ctx, {
      blueprintSlug: spec.slug,
      template: rendered,
      targetProject,
      targetEnvironment,
      name: params.name?.trim() || spec.slug,
    });

    // A driver may report a non-accepted outcome for a partially created stack. Roll it back
    // so an operator never inherits orphaned upstream resources from a failed request.
    if (!result.accepted && result.externalUuid && typeof driver.rollbackProvision === 'function') {
      const rolledBack = await driver.rollbackProvision(ctx, {
        externalUuid: result.externalUuid,
        externalKind: result.externalKind,
      });
      if (rolledBack) {
        await db('paas_provision_jobs')
          .where({ id: jobId })
          .update({
            status: 'rolled_back',
            completed_at: new Date().toISOString(),
            error_summary: redactSensitiveText(result.message),
          });
        await recordPaasActionLog(db, {
          connectorId: params.connectorId,
          companyId: params.companyId,
          actorLogin: params.actorLogin,
          action: 'rollback',
          outcome: 'succeeded',
          externalRef: result.externalUuid,
          summary: redactSensitiveText(
            `Rolled back partial provision of '${spec.slug}' in ${targetProject}/${targetEnvironment}`
          ),
        });
        const rolledBackJob = await db('paas_provision_jobs')
          .where({ id: jobId })
          .first<ProvisionJobRow>();
        if (rolledBackJob) {
          return presentProvisionJob(rolledBackJob, {
            blueprintSlug: spec.slug,
            connectorCode: connector.code,
          });
        }
      }
    }

    await db('paas_provision_jobs')
      .where({ id: jobId })
      .update({
        status: result.accepted ? 'succeeded' : 'failed',
        completed_at: new Date().toISOString(),
        ...(result.accepted ? {} : { error_summary: redactSensitiveText(result.message) }),
      });

    await recordPaasActionLog(db, {
      connectorId: params.connectorId,
      companyId: params.companyId,
      actorLogin: params.actorLogin,
      action: 'deploy',
      outcome: result.accepted ? 'succeeded' : 'failed',
      externalRef: result.externalRef,
      summary: redactSensitiveText(
        `Blueprint '${spec.slug}' provisioned into ${targetProject}/${targetEnvironment}: ${result.message}`
      ),
    });

    // Ingress is a best-effort companion step: a failure never invalidates a provisioned stack,
    // and the hook itself re-checks enablement and egress before any network call.
    if (result.accepted && params.ingress) {
      const ingress: CloudflareIngressResult = await applyCloudflareIngress(params.ingress, {
        ...(params.fetchImpl === undefined ? {} : { fetchImpl: params.fetchImpl }),
        timeoutMs: params.config.timeoutMs,
        egressPolicy: params.config,
      }).catch((error: unknown) => ({
        applied: false,
        reason: redactSensitiveText(
          error instanceof Error ? error.message : 'Cloudflare ingress hook failed'
        ),
      }));

      await recordPaasActionLog(db, {
        connectorId: params.connectorId,
        companyId: params.companyId,
        actorLogin: params.actorLogin,
        action: 'sync',
        outcome: ingress.applied ? 'succeeded' : 'failed',
        externalRef: ingress.dnsRecordId ?? null,
        summary: redactSensitiveText(
          `Cloudflare ingress for '${spec.slug}' ${ingress.applied ? 'applied' : 'skipped'}: ${ingress.reason ?? 'no reason reported'}`
        ),
      });
    }

    const finished = await db('paas_provision_jobs').where({ id: jobId }).first<ProvisionJobRow>();
    if (!finished) {
      throw new PaasProvisionError(
        `Provision job ${jobId} disappeared after execution`,
        500,
        'PROVISION_JOB_LOST'
      );
    }
    return presentProvisionJob(finished, {
      blueprintSlug: spec.slug,
      connectorCode: connector.code,
    });
  } catch (error) {
    const summary = summarizeProvisionError(error);
    await db('paas_provision_jobs').where({ id: jobId }).update({
      status: 'failed',
      completed_at: new Date().toISOString(),
      error_summary: summary,
    });

    await recordPaasActionLog(db, {
      connectorId: params.connectorId,
      companyId: params.companyId,
      actorLogin: params.actorLogin,
      action: 'deploy',
      outcome: 'failed',
      summary: redactSensitiveText(`Blueprint '${spec.slug}' provisioning failed: ${summary}`),
    });

    if (error instanceof PaasProvisionError) throw error;
    if (error instanceof PaasBlueprintError) throw error;
    if (error instanceof PaasDriverError) {
      throw new PaasProvisionError(
        redactSensitiveText(error.message),
        error.statusCode,
        error.code
      );
    }
    throw new PaasProvisionError(
      `Blueprint '${spec.slug}' provisioning failed: ${summary}`,
      502,
      'PROVISION_FAILED'
    );
  }
}

/**
 * Resolves the numeric id of a blueprint by slug, honouring tenant override precedence.
 */
async function blueprintIdFor(db: Knex, slug: string, connectorId: number): Promise<number> {
  const connector = await db('paas_connectors').where({ id: connectorId }).first<{
    company_id: number | null;
  }>();
  const companyId = connector?.company_id ?? null;

  const row = await db('paas_blueprints')
    .where({ slug })
    .where((builder) => {
      builder.whereNull('company_id');
      if (companyId !== null) builder.orWhere({ company_id: companyId });
    })
    .orderByRaw('CASE WHEN company_id IS NULL THEN 1 ELSE 0 END ASC')
    .first<{ id: number }>();

  if (!row) {
    throw new PaasProvisionError(`Blueprint '${slug}' was not found`, 404, 'BLUEPRINT_NOT_FOUND');
  }
  return Number(row.id);
}

/**
 * Lists provision jobs with optional connector, blueprint, status, and company filters.
 */
export async function listProvisionJobs(
  db: Knex,
  filters: {
    readonly connectorId?: number;
    readonly blueprintSlug?: string;
    readonly status?: PaasProvisionStatus;
    readonly companyId?: number | null;
    readonly limit?: number;
    readonly offset?: number;
  } = {}
): Promise<ProvisionJobPage> {
  const limit = Math.min(200, Math.max(1, filters.limit ?? 50));
  const offset = Math.max(0, filters.offset ?? 0);

  let query = db('paas_provision_jobs as pj')
    .leftJoin('paas_blueprints as pb', 'pb.id', 'pj.blueprint_id')
    .leftJoin('paas_connectors as pc', 'pc.id', 'pj.connector_id');

  if (filters.connectorId !== undefined)
    query = query.where('pj.connector_id', filters.connectorId);
  if (filters.blueprintSlug !== undefined) query = query.where('pb.slug', filters.blueprintSlug);
  if (filters.status !== undefined) query = query.where('pj.status', filters.status);
  if (filters.companyId !== undefined && filters.companyId !== null) {
    query = query.where('pj.company_id', filters.companyId);
  }

  const countRow = await query.clone().count<{ count: string | number }>({ count: '*' }).first();
  const total = Number(countRow?.count ?? 0);

  const rows = await query
    .clone()
    .orderBy('pj.id', 'desc')
    .limit(limit)
    .offset(offset)
    .select('pj.*', 'pb.slug as blueprint_slug', 'pc.code as connector_code');

  const items = rows.map((row) => {
    const record = row as ProvisionJobRow & {
      blueprint_slug?: string | null;
      connector_code?: string | null;
    };
    return presentProvisionJob(record, {
      blueprintSlug: record.blueprint_slug ?? null,
      connectorCode: record.connector_code ?? null,
    });
  });

  return { items, total };
}

/**
 * Reads one provision job by id, projected for API responses.
 */
export async function getProvisionJob(
  db: Knex,
  id: number
): Promise<Record<string, unknown> | null> {
  const row = await db('paas_provision_jobs as pj')
    .leftJoin('paas_blueprints as pb', 'pb.id', 'pj.blueprint_id')
    .leftJoin('paas_connectors as pc', 'pc.id', 'pj.connector_id')
    .where('pj.id', id)
    .first('pj.*', 'pb.slug as blueprint_slug', 'pc.code as connector_code');
  if (!row) return null;
  const record = row as ProvisionJobRow & {
    blueprint_slug?: string | null;
    connector_code?: string | null;
  };
  return presentProvisionJob(record, {
    blueprintSlug: record.blueprint_slug ?? null,
    connectorCode: record.connector_code ?? null,
  });
}

/** Re-exported so callers can normalize a row without importing the parser directly. */
export { parseBlueprintRow };
