import knex, { type Knex } from 'knex';
import { afterEach, describe, expect, it } from 'vitest';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { installAddons } from '@moonwitness/orm';
import { jobsManifest } from '@moonwitness/jobs';
import { manifest as notificationManifest } from '@moonwitness/orm-notification';
import { manifest as paasManifest } from '@moonwitness/orm-paas';
import {
  PAAS_ALERT_MAX_CHARS,
  PAAS_ALERT_NOTIFICATION_TEMPLATE,
  PaasAlertThrottle,
  buildPaasAlertSummary,
  classifyPaasStatus,
  createPaasAlertDelivery,
  detectPaasRegressions,
  dispatchPaasRegressionAlerts,
  regressionKey,
  type PaasAlertNotice,
  type PaasRegression,
  type PaasStatusSnapshot,
} from '../src/paas/alerts.js';
import {
  PAAS_SYNC_CRON,
  PAAS_SYNC_JOB,
  createPaasSyncHandler,
  ensurePaasSyncCron,
  runPaasSyncSweep,
} from '../src/jobs/paas-sync.job.js';
import {
  PaasDriverError,
  PaasDriverRegistry,
  type PaasConnectorDriver,
} from '../src/paas/driver.js';
import type { PaasEnvConfig } from '../src/paas/config.js';

const CONFIG: PaasEnvConfig = {
  egress: 'allowlist',
  allowedHosts: ['coolify.moonwitness.test', 'broken.moonwitness.test'],
  allowPrivateNetwork: false,
  timeoutMs: 2_000,
  vaultPath: '/tmp/paas-vault.enc.json',
};

const ENVIRONMENT = {
  MW_PAAS_SECRET_TEST_TOKEN: 'super-secret-token-abc123',
} as const;

function buildRegression(overrides: Partial<PaasRegression> = {}): PaasRegression {
  return {
    connectorId: 1,
    connectorCode: 'coolify-prod',
    workloadId: 10,
    workloadName: 'mw-api',
    previousStatus: 'running:healthy',
    observedStatus: 'exited:1',
    kind: 'stopped',
    ...overrides,
  };
}

function discovered(overrides: { externalUuid: string; name: string; runtimeStatus: string }): {
  externalUuid: string;
  externalKind: 'application';
  name: string;
  projectName: string | null;
  environmentName: string | null;
  fqdn: string | null;
  runtimeStatus: string;
  capabilities: readonly [];
  metadata: Readonly<Record<string, unknown>>;
} {
  return {
    externalUuid: overrides.externalUuid,
    externalKind: 'application',
    name: overrides.name,
    projectName: 'moonwitness-prod',
    environmentName: 'production',
    fqdn: null,
    runtimeStatus: overrides.runtimeStatus,
    capabilities: [],
    metadata: {},
  };
}

function stubDriver(overrides: Partial<PaasConnectorDriver> = {}): PaasConnectorDriver {
  return {
    descriptor: {
      id: 'coolify',
      label: 'Stub',
      implemented: true,
      capabilities: ['discover', 'deploy'],
      summary: 'stub',
    },
    testConnection: async () => ({
      ok: true,
      version: '4.0.0',
      health: 'ok',
      latencyMs: 1,
      message: 'ok',
    }),
    discoverWorkloads: async () => [],
    executeAction: async () => ({ accepted: true, message: 'ok', externalRef: null }),
    ...overrides,
  };
}

async function createPaasDb(): Promise<Knex> {
  const instance = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
  });
  await installAddons(instance, [baseManifest, jobsManifest, notificationManifest, paasManifest]);
  // The paas addon seeds one example connector + blueprints; these tests own their fleet.
  await instance('paas_workloads').del();
  await instance('paas_connectors').del();
  return instance;
}

async function insertConnector(
  db: Knex,
  input: { code: string; host: string; companyId: number | null }
): Promise<number> {
  const [inserted] = await db('paas_connectors')
    .insert({
      code: input.code,
      label: input.code,
      company_id: input.companyId,
      driver: 'coolify',
      scheme: 'https',
      endpoint_host: input.host,
      endpoint_port: 443,
      endpoint_path: '/api/v1',
      retention: 'external',
      secret_ref: 'MW_PAAS_SECRET_TEST_TOKEN',
      secret_vault_path: null,
      enabled: true,
      connection_status: 'connected',
    })
    .returning('id');
  return Number(typeof inserted === 'object' ? inserted.id : inserted);
}

describe('PaaS status classification', () => {
  it('classifies the status strings real PaaS products emit', () => {
    expect(classifyPaasStatus('running')).toBe('running');
    expect(classifyPaasStatus('running:healthy')).toBe('running');
    expect(classifyPaasStatus('started')).toBe('running');
    expect(classifyPaasStatus('Up')).toBe('running');
    expect(classifyPaasStatus('restarting')).toBe('degraded');
    expect(classifyPaasStatus('unhealthy')).toBe('degraded');
    expect(classifyPaasStatus('exited:1')).toBe('stopped');
    expect(classifyPaasStatus('Paused')).toBe('stopped');
    expect(classifyPaasStatus('Deployment failed')).toBe('failed');
    expect(classifyPaasStatus('crashed')).toBe('failed');
    expect(classifyPaasStatus('   ')).toBe('unknown');
    expect(classifyPaasStatus('weird-upstream-value')).toBe('unknown');
  });

  it('does not read "unhealthy" as healthy or a bare "up" prefix as running', () => {
    expect(classifyPaasStatus('unhealthy')).toBe('degraded');
    // `upstream` must not match the `up` token; `error` still classifies it as failed.
    expect(classifyPaasStatus('upstream-value')).toBe('unknown');
    expect(classifyPaasStatus('upstream-error')).toBe('failed');
  });
});

describe('PaaS regression detection', () => {
  it('emits only transitions away from a healthy state', () => {
    const previous: PaasStatusSnapshot[] = [
      {
        id: 1,
        externalKind: 'application',
        externalUuid: 'a',
        name: 'api',
        runtimeStatus: 'running',
      },
      {
        id: 2,
        externalKind: 'application',
        externalUuid: 'b',
        name: 'board',
        runtimeStatus: 'exited:1',
      },
      {
        id: 3,
        externalKind: 'application',
        externalUuid: 'c',
        name: 'worker',
        runtimeStatus: 'running',
      },
      {
        id: 4,
        externalKind: 'application',
        externalUuid: 'd',
        name: 'db',
        runtimeStatus: 'unknown',
      },
    ];
    const observed = [
      discovered({ externalUuid: 'a', name: 'api', runtimeStatus: 'exited:1' }),
      discovered({ externalUuid: 'b', name: 'board', runtimeStatus: 'exited:1' }),
      discovered({ externalUuid: 'c', name: 'worker', runtimeStatus: 'running:healthy' }),
      discovered({ externalUuid: 'd', name: 'db', runtimeStatus: 'exited:1' }),
    ];

    const regressions = detectPaasRegressions({ id: 1, code: 'coolify-prod' }, previous, observed);

    expect(regressions).toHaveLength(1);
    expect(regressions[0]).toMatchObject({
      connectorId: 1,
      connectorCode: 'coolify-prod',
      workloadId: 1,
      workloadName: 'api',
      previousStatus: 'running',
      observedStatus: 'exited:1',
      kind: 'stopped',
    });
  });

  it('is silent when a workload recovers or was never healthy', () => {
    const previous: PaasStatusSnapshot[] = [
      {
        id: 1,
        externalKind: 'application',
        externalUuid: 'a',
        name: 'api',
        runtimeStatus: 'exited:1',
      },
    ];
    const observed = [discovered({ externalUuid: 'a', name: 'api', runtimeStatus: 'running' })];
    expect(detectPaasRegressions({ id: 1, code: 'c' }, previous, observed)).toHaveLength(0);
  });

  it('builds a stable dedupe key', () => {
    expect(regressionKey(buildRegression())).toBe('1:10:stopped');
  });
});

describe('PaaS alert cooldown', () => {
  it('emits once per cooldown window and again after it expires', () => {
    const throttle = new PaasAlertThrottle(1_000);
    expect(throttle.shouldEmit('k', 0)).toBe(true);
    expect(throttle.shouldEmit('k', 500)).toBe(false);
    expect(throttle.shouldEmit('k', 1_000)).toBe(true);
    throttle.reset('k');
    expect(throttle.shouldEmit('k', 1_100)).toBe(true);
    throttle.reset();
    expect(throttle.size).toBe(0);
  });

  it('keeps the cache bounded by evicting the oldest key', () => {
    const throttle = new PaasAlertThrottle(60_000, 2);
    expect(throttle.shouldEmit('a', 0)).toBe(true);
    expect(throttle.shouldEmit('b', 0)).toBe(true);
    expect(throttle.shouldEmit('c', 0)).toBe(true);
    expect(throttle.size).toBe(2);
    expect(throttle.shouldEmit('a', 1)).toBe(true);
  });
});

describe('PaaS alert redaction', () => {
  it('never leaks tokens embedded in upstream names', () => {
    const summary = buildPaasAlertSummary(
      buildRegression({ workloadName: 'gowa?token=super-secret-token-abc123' })
    );

    expect(summary).not.toContain('super-secret-token-abc123');
    expect(summary).toContain('[REDACTED]');
    expect(summary.length).toBeLessThanOrEqual(PAAS_ALERT_MAX_CHARS);
  });

  it('redacts bearer credentials', () => {
    const summary = buildPaasAlertSummary(
      buildRegression({ previousStatus: 'running Authorization: Bearer abcdef123456789' })
    );
    expect(summary).not.toContain('abcdef123456789');
  });
});

describe('PaaS alert dispatch', () => {
  it('counts emitted, suppressed and detected notices', async () => {
    const delivered: PaasAlertNotice[] = [];
    const result = await dispatchPaasRegressionAlerts(
      [
        buildRegression({ workloadId: 1, kind: 'stopped' }),
        buildRegression({ workloadId: 2, kind: 'failed' }),
        buildRegression({ workloadId: 2, kind: 'failed' }),
      ],
      {
        throttle: new PaasAlertThrottle(60_000),
        deliver: async (notice) => {
          delivered.push(notice);
        },
        now: () => 1_000,
      }
    );

    expect(result).toEqual({ detected: 3, emitted: 2, suppressed: 1 });
    expect(delivered.map((notice) => notice.key)).toEqual(['1:1:stopped', '1:2:failed']);
  });

  it('contains a failing delivery transport instead of failing the sweep', async () => {
    const result = await dispatchPaasRegressionAlerts([buildRegression()], {
      throttle: new PaasAlertThrottle(60_000),
      deliver: async () => {
        throw new Error('whatsapp gateway unreachable');
      },
    });

    expect(result).toEqual({ detected: 1, emitted: 0, suppressed: 1 });
  });
});

describe('PaaS alert delivery sink', () => {
  let db: Knex | undefined;

  afterEach(async () => {
    await db?.destroy();
    db = undefined;
  });

  async function buildDb(withTemplate: boolean): Promise<{
    db: Knex;
    connectorId: number;
    companyId: number;
  }> {
    const instance = await createPaasDb();
    const [company] = await instance('companies').insert({ name: 'Alert Tenant' }).returning('id');
    const companyId = Number(typeof company === 'object' ? company.id : company);
    await instance('company_memberships').insert({ company_id: companyId, user_id: 1 });
    const connectorId = await insertConnector(instance, {
      code: 'coolify-prod',
      host: 'coolify.moonwitness.test',
      companyId,
    });
    if (withTemplate) {
      await instance('notification_templates').insert({
        code: PAAS_ALERT_NOTIFICATION_TEMPLATE,
        channel: 'in_app',
        locale: 'en',
        title: 'PaaS deployment regression',
        body: 'Workload {{workload}} regressed.',
      });
    }
    return { db: instance, connectorId, companyId };
  }

  it('writes an audit row and skips notifications when the template is absent', async () => {
    const built = await buildDb(false);
    db = built.db;
    let whatsAppCalls = 0;
    const deliver = createPaasAlertDelivery({
      db,
      enqueueNotification: async () => {
        throw new Error('should not be called without a seeded template');
      },
      optionalWhatsApp: async () => {
        whatsAppCalls += 1;
      },
    });

    const regression = buildRegression({ connectorId: built.connectorId });
    await deliver({
      key: regressionKey(regression),
      summary: buildPaasAlertSummary(regression),
      regression,
      emittedAt: '2026-01-01T00:00:00.000Z',
    });

    const logs = await db('paas_action_logs').select('*');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      actor_login: 'system#paas-sync',
      action: 'sync',
      outcome: 'failed',
    });
    expect(await db('outbox_events').count({ count: '*' })).toEqual([{ count: 0 }]);
    expect(whatsAppCalls).toBe(1);
  });

  it('enqueues one in-app notification per company member when the template exists', async () => {
    const built = await buildDb(true);
    db = built.db;
    const requests: Array<{ recipientId: number; companyId: number; templateCode: string }> = [];
    const deliver = createPaasAlertDelivery({
      db,
      enqueueNotification: async (request) => {
        requests.push({
          recipientId: request.recipientId,
          companyId: request.companyId,
          templateCode: request.templateCode,
        });
        return 1;
      },
    });

    const regression = buildRegression({ connectorId: built.connectorId });
    await deliver({
      key: regressionKey(regression),
      summary: buildPaasAlertSummary(regression),
      regression,
      emittedAt: '2026-01-01T00:00:00.000Z',
    });

    expect(requests).toEqual([
      {
        recipientId: 1,
        companyId: built.companyId,
        templateCode: PAAS_ALERT_NOTIFICATION_TEMPLATE,
      },
    ]);
  });
});

describe('PaaS scheduled reconciliation sweep', () => {
  let db: Knex | undefined;

  afterEach(async () => {
    await db?.destroy();
    db = undefined;
  });

  function buildDeps(
    instance: Knex,
    drivers: PaasDriverRegistry,
    deliver: (notice: PaasAlertNotice) => Promise<void> = async () => {}
  ) {
    return {
      db: instance,
      drivers,
      config: CONFIG,
      environment: ENVIRONMENT,
      fetchImpl: (async () => new Response('{}')) as typeof fetch,
      deliver,
      throttle: new PaasAlertThrottle(60_000),
    };
  }

  it('contains an unreachable connector and continues with the remaining connectors', async () => {
    db = await createPaasDb();
    const tenantId = Number((await db('companies').first('id'))!.id);
    await insertConnector(db, {
      code: 'coolify-broken',
      host: 'broken.moonwitness.test',
      companyId: null,
    });
    await insertConnector(db, {
      code: 'coolify-prod',
      host: 'coolify.moonwitness.test',
      companyId: tenantId,
    });

    const drivers = new PaasDriverRegistry().register(
      stubDriver({
        discoverWorkloads: async (ctx) => {
          if (ctx.baseUrl.includes('broken.moonwitness.test')) {
            throw new PaasDriverError(
              'upstream said Bearer super-secret-token-abc123',
              401,
              'UNAUTHORIZED'
            );
          }
          return [discovered({ externalUuid: 'app-1', name: 'mw-api', runtimeStatus: 'running' })];
        },
      })
    );

    const result = await runPaasSyncSweep(buildDeps(db, drivers));

    expect(result.connectors).toBe(2);
    expect(result.failed).toBe(1);
    const broken = result.results.find((item) => item.connector === 'coolify-broken');
    expect(broken?.ok).toBe(false);
    expect(broken?.error).not.toContain('super-secret-token-abc123');

    const row = await db('paas_connectors').where({ code: 'coolify-broken' }).first();
    expect(row.connection_status).toBe('error');
    expect(String(row.last_error)).not.toContain('super-secret-token-abc123');

    const healthy = await db('paas_connectors').where({ code: 'coolify-prod' }).first();
    expect(healthy.connection_status).toBe('connected');
  });

  it('detects a regression, dispatches one alert and records the sync', async () => {
    db = await createPaasDb();
    const tenantId = Number((await db('companies').first('id'))!.id);
    const connectorId = await insertConnector(db, {
      code: 'coolify-prod',
      host: 'coolify.moonwitness.test',
      companyId: tenantId,
    });
    await db('paas_workloads').insert({
      connector_id: connectorId,
      company_id: tenantId,
      external_uuid: 'app-1',
      external_kind: 'application',
      name: 'mw-api',
      project_name: 'moonwitness-prod',
      environment_name: 'production',
      fqdn: null,
      runtime_status: 'running:healthy',
      protected_self: false,
      capabilities_json: '[]',
      metadata_json: '{}',
      last_synced_at: null,
    });

    const drivers = new PaasDriverRegistry().register(
      stubDriver({
        discoverWorkloads: async () => [
          discovered({ externalUuid: 'app-1', name: 'mw-api', runtimeStatus: 'exited:1' }),
        ],
      })
    );

    const notices: PaasAlertNotice[] = [];
    const result = await runPaasSyncSweep(
      buildDeps(db, drivers, async (notice) => {
        notices.push(notice);
      })
    );

    expect(result.alerts).toEqual({ detected: 1, emitted: 1, suppressed: 0 });
    expect(notices).toHaveLength(1);
    expect(notices[0].summary).toContain('mw-api');
    expect(await db('paas_action_logs').where({ action: 'sync' })).toHaveLength(1);
  });

  it('skips disabled connectors and honours the connector filter', async () => {
    db = await createPaasDb();
    const tenantId = Number((await db('companies').first('id'))!.id);
    await insertConnector(db, {
      code: 'coolify-prod',
      host: 'coolify.moonwitness.test',
      companyId: tenantId,
    });
    await db('paas_connectors').where({ code: 'coolify-prod' }).update({ enabled: false });

    const drivers = new PaasDriverRegistry().register(stubDriver());
    const result = await runPaasSyncSweep(buildDeps(db, drivers));

    expect(result.connectors).toBe(0);
    expect(result.results).toHaveLength(0);

    await db('paas_connectors').where({ code: 'coolify-prod' }).update({ enabled: true });
    const filtered = await runPaasSyncSweep(buildDeps(db, drivers), {
      connector: 'does-not-exist',
    });
    expect(filtered.connectors).toBe(0);
  });

  it('rejects a payload that could widen the sweep', async () => {
    db = await createPaasDb();
    const handler = createPaasSyncHandler(buildDeps(db, new PaasDriverRegistry()));
    expect(() => handler.parse({ connector: 'Not A Code' })).toThrow();
    expect(() => handler.parse({ companyId: -1 })).toThrow();
    expect(() => handler.parse({ companyId: 'one' })).toThrow();
    expect(handler.parse({ connector: 'coolify-prod', companyId: 3 })).toEqual({
      connector: 'coolify-prod',
      companyId: 3,
    });
  });
});

describe('PaaS sync cron installation', () => {
  let db: Knex | undefined;

  afterEach(async () => {
    await db?.destroy();
    db = undefined;
  });

  it('installs exactly one enabled coalescing cron row', async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await db.schema.createTable('crons', (table) => {
      table.increments('id').primary();
      table.string('code').notNullable().unique();
      table.string('name').notNullable();
      table.string('handler').notNullable();
      table.integer('handler_version').notNullable();
      table.text('payload').notNullable();
      table.string('cron_expression').notNullable();
      table.string('timezone').notNullable();
      table.boolean('enabled').notNullable();
      table.string('next_run_at').notNullable();
      table.string('misfire_policy').notNullable();
      table.string('concurrency_policy').notNullable();
      table.integer('max_catch_up').notNullable();
    });

    await ensurePaasSyncCron(db);
    await ensurePaasSyncCron(db);

    const rows = await db('crons').select('*');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      code: PAAS_SYNC_JOB,
      handler: PAAS_SYNC_JOB,
      cron_expression: PAAS_SYNC_CRON,
      timezone: 'UTC',
      enabled: 1,
      misfire_policy: 'coalesce',
      concurrency_policy: 'forbid',
      max_catch_up: 1,
    });
    expect(Date.parse(rows[0].next_run_at)).toBeGreaterThan(Date.now());
  });
});
