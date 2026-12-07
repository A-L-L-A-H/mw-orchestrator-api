import type { Knex } from 'knex';
import { CronExpressionParser } from 'cron-parser';
import { registerJobHandler, type JobContext } from '@moonwitness/jobs';
import type { PaasDriverRegistry } from '../paas/driver.js';
import { PaasDriverError } from '../paas/driver.js';
import type { PaasEnvConfig } from '../paas/config.js';
import { readPaasConfig } from '../paas/config.js';
import {
  recordPaasActionLog,
  resolveConnectorCredential,
  syncDiscoveredWorkloads,
  validateConnectorEgress,
  type StoredConnectorRow,
  type StoredWorkloadRow,
} from '../paas/service.js';
import { redactSensitiveText } from '../paas/coolify-driver.js';
import {
  PaasAlertThrottle,
  detectPaasRegressions,
  dispatchPaasRegressionAlerts,
  type PaasAlertDelivery,
  type PaasAlertDispatchResult,
  type PaasRegression,
  type PaasStatusSnapshot,
} from '../paas/alerts.js';

/** Handler name; must satisfy `^[a-z][a-z0-9_.-]{2,127}$`. */
export const PAAS_SYNC_JOB = 'paas.connectors.sync';

/** Cron expression for the reconciliation sweep (every 15 minutes). */
export const PAAS_SYNC_CRON = '*/15 * * * *';

export interface PaasSyncPayload {
  /** Restrict the sweep to one connector code. */
  readonly connector?: string;
  /** Restrict the sweep to one company. */
  readonly companyId?: number;
}

export interface PaasSyncConnectorResult {
  readonly connector: string;
  readonly ok: boolean;
  readonly discovered: number;
  readonly inserted: number;
  readonly updated: number;
  readonly regressions: number;
  readonly error?: string;
}

export interface PaasSyncResult {
  readonly connectors: number;
  readonly failed: number;
  readonly alerts: PaasAlertDispatchResult;
  readonly results: readonly PaasSyncConnectorResult[];
}

function parsePaasSyncPayload(payload: unknown): PaasSyncPayload {
  if (payload === undefined || payload === null) return {};
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('PaaS sync payload must be an object');
  }
  const candidate = payload as Record<string, unknown>;
  const result: { connector?: string; companyId?: number } = {};
  if (candidate.connector !== undefined) {
    if (
      typeof candidate.connector !== 'string' ||
      !/^[a-z][a-z0-9_-]{1,39}$/u.test(candidate.connector)
    ) {
      throw new Error('connector must be a lowercase connector code');
    }
    result.connector = candidate.connector;
  }
  if (candidate.companyId !== undefined) {
    if (
      typeof candidate.companyId !== 'number' ||
      !Number.isInteger(candidate.companyId) ||
      candidate.companyId <= 0
    ) {
      throw new Error('companyId must be a positive integer');
    }
    result.companyId = candidate.companyId;
  }
  return result;
}

/** Reads the persisted status snapshot for one connector before a discovery pass. */
async function readStatusSnapshots(db: Knex, connectorId: number): Promise<PaasStatusSnapshot[]> {
  const rows = (await db('paas_workloads')
    .where({ connector_id: connectorId })
    .select(
      'id',
      'external_kind',
      'external_uuid',
      'name',
      'runtime_status'
    )) as StoredWorkloadRow[];
  return rows.map((row) => ({
    id: Number(row.id),
    externalKind: String(row.external_kind),
    externalUuid: String(row.external_uuid),
    name: String(row.name),
    runtimeStatus: String(row.runtime_status ?? 'unknown'),
  }));
}

export interface PaasSyncDeps {
  readonly db: Knex;
  readonly drivers: PaasDriverRegistry;
  readonly config: PaasEnvConfig;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl: typeof fetch;
  readonly deliver: PaasAlertDelivery;
  readonly throttle: PaasAlertThrottle;
}

/**
 * Reconciles every enabled PaaS connector once.
 *
 * One connector failing must not abort the sweep, so per-connector failures are
 * captured into the result and the connector row is marked `error` with a redacted
 * message. Egress validation happens before credential resolution, matching the
 * control-plane route order, so a disallowed host never causes a secret read.
 */
export async function runPaasSyncSweep(
  deps: PaasSyncDeps,
  payload: PaasSyncPayload = {}
): Promise<PaasSyncResult> {
  const { db, drivers, config, environment, fetchImpl } = deps;
  const query = db('paas_connectors').whereIn('enabled', [true, 1]).orderBy('code', 'asc');
  if (payload.connector !== undefined) query.where({ code: payload.connector });
  if (payload.companyId !== undefined) query.where({ company_id: payload.companyId });
  const connectors = (await query) as StoredConnectorRow[];

  const results: PaasSyncConnectorResult[] = [];
  const allRegressions: PaasRegression[] = [];

  for (const connector of connectors) {
    const connectorId = Number(connector.id);
    const driver = drivers.get(String(connector.driver));
    if (!driver) {
      const error = `No registered driver for '${String(connector.driver)}'`;
      await db('paas_connectors')
        .where({ id: connectorId })
        .update({ connection_status: 'error', last_error: error });
      results.push({
        connector: String(connector.code),
        ok: false,
        discovered: 0,
        inserted: 0,
        updated: 0,
        regressions: 0,
        error,
      });
      continue;
    }

    try {
      const baseUrl = validateConnectorEgress(connector, config);
      const credential = await resolveConnectorCredential(connector, environment);
      const discovered = await driver.discoverWorkloads({
        baseUrl,
        credential,
        timeoutMs: config.timeoutMs,
        fetchImpl,
      });

      const previous = await readStatusSnapshots(db, connectorId);
      const regressions = detectPaasRegressions(
        { id: connectorId, code: String(connector.code) },
        previous,
        discovered.map(
          (item: {
            externalUuid: string;
            externalKind: string;
            name: string;
            runtimeStatus: string;
          }) => ({
            externalUuid: item.externalUuid,
            externalKind: item.externalKind,
            name: item.name,
            runtimeStatus: item.runtimeStatus,
          })
        )
      );

      const counts = await syncDiscoveredWorkloads(db, connectorId, discovered);
      const now = new Date().toISOString();
      await db('paas_connectors')
        .where({ id: connectorId })
        .update({ connection_status: 'connected', last_sync_at: now, last_error: null });
      await recordPaasActionLog(db, {
        connectorId,
        companyId: connector.company_id,
        actorLogin: 'system#paas-sync',
        action: 'sync',
        outcome: 'succeeded',
        summary: `Scheduled sync: ${discovered.length} workload(s) (${counts.inserted} new, ${counts.updated} updated), ${regressions.length} regression(s)`,
      });

      allRegressions.push(...regressions);
      results.push({
        connector: String(connector.code),
        ok: true,
        discovered: discovered.length,
        inserted: counts.inserted,
        updated: counts.updated,
        regressions: regressions.length,
      });
    } catch (error) {
      const statusCode =
        error instanceof PaasDriverError ? (error as PaasDriverError).statusCode : undefined;
      const safeError = redactSensitiveText(
        error instanceof Error ? error.message : 'Scheduled PaaS sync failed'
      ).slice(0, 1_000);
      await db('paas_connectors')
        .where({ id: connectorId })
        .update({
          connection_status: statusCode === 401 || statusCode === 403 ? 'error' : 'degraded',
          last_error: safeError,
        });
      await recordPaasActionLog(db, {
        connectorId,
        companyId: connector.company_id,
        actorLogin: 'system#paas-sync',
        action: 'sync',
        outcome: 'failed',
        summary: safeError,
      });
      results.push({
        connector: String(connector.code),
        ok: false,
        discovered: 0,
        inserted: 0,
        updated: 0,
        regressions: 0,
        error: safeError,
      });
    }
  }

  const alerts = await dispatchPaasRegressionAlerts(allRegressions, {
    throttle: deps.throttle,
    deliver: deps.deliver,
  });

  return {
    connectors: connectors.length,
    failed: results.filter((item) => !item.ok).length,
    alerts,
    results,
  };
}

/**
 * Creates the registered handler for the scheduled reconciliation sweep.
 *
 * Dependencies are injected so offline tests can drive the job against an
 * in-memory database with a stub driver registry and a recording alert sink.
 */
export function createPaasSyncHandler(deps: PaasSyncDeps) {
  return {
    name: PAAS_SYNC_JOB,
    version: 1,
    parse: parsePaasSyncPayload,
    async run(payload: PaasSyncPayload, context: JobContext): Promise<PaasSyncResult> {
      if (context.signal.aborted) throw new Error('PaaS sync was cancelled');
      return runPaasSyncSweep(deps, payload);
    },
  };
}

/** Convenience wrapper: reads runtime config and registers the handler. */
export function registerPaasSyncJob(options: {
  readonly db: Knex;
  readonly drivers: PaasDriverRegistry;
  readonly config?: PaasEnvConfig;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly fetchImpl?: typeof fetch;
  readonly deliver: PaasAlertDelivery;
  readonly throttle?: PaasAlertThrottle;
}): () => void {
  const environment = options.environment ?? process.env;
  return registerJobHandler(
    createPaasSyncHandler({
      db: options.db,
      drivers: options.drivers,
      config: options.config ?? readPaasConfig(environment),
      environment,
      fetchImpl: options.fetchImpl ?? fetch,
      deliver: options.deliver,
      throttle: options.throttle ?? new PaasAlertThrottle(),
    })
  );
}

/**
 * Idempotently installs the reconciliation cron row.
 *
 * Mirrors the WhatsApp attachment cron contract: a `crons` row keyed by the
 * handler code, coalescing misfires and forbidding concurrent runs so a slow
 * upstream API cannot stack overlapping sweeps.
 */
export async function ensurePaasSyncCron(db: Knex): Promise<void> {
  const nextRunAt = CronExpressionParser.parse(PAAS_SYNC_CRON, {
    currentDate: new Date(),
    tz: 'UTC',
  })
    .next()
    .toDate();
  await db('crons')
    .insert({
      code: PAAS_SYNC_JOB,
      name: 'Reconcile PaaS connectors',
      handler: PAAS_SYNC_JOB,
      handler_version: 1,
      payload: '{}',
      cron_expression: PAAS_SYNC_CRON,
      timezone: 'UTC',
      enabled: true,
      next_run_at: nextRunAt.toISOString(),
      misfire_policy: 'coalesce',
      concurrency_policy: 'forbid',
      max_catch_up: 1,
    })
    .onConflict('code')
    .ignore();
}
