import Fastify from 'fastify';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as paasManifest } from '@moonwitness/orm-paas';
import { jobsManifest } from '@moonwitness/jobs';
import { manifest as notificationManifest } from '@moonwitness/orm-notification';
import { manifest as workflowManifest } from '@moonwitness/orm-workflow';
import { paasRoutes } from '../src/routes/paas.routes.js';
import { ensurePaasApprovalWorkflow } from '../src/paas/approval-workflow.js';
import type { PaasEnvConfig } from '../src/paas/index.js';

describe('PaaS connector and Coolify adapter routes', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let tempDir: string;
  let vaultPath: string;
  let companyTwoId: number;
  let capturedRequests: Array<{
    url: string;
    method: string;
    authHeader: string | null;
    body: string | null;
  }>;
  let fetchResponder: (url: string, init?: RequestInit) => Promise<Response>;

  const vaultKey = 'test-vault-passphrase-at-least-32-chars!!';

  function buildConfig(overrides: Partial<PaasEnvConfig> = {}): PaasEnvConfig {
    return {
      egress: 'allowlist',
      allowedHosts: ['10.10.0.5', 'coolify.moonwitness.test'],
      allowPrivateNetwork: true,
      timeoutMs: 5_000,
      vaultPath,
      ...overrides,
    };
  }

  async function mountApp(config = buildConfig()) {
    if (app) await app.close();
    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.addHook('onRequest', async (request) => {
      const auth = request.headers.authorization;
      if (!auth) return;
      if (auth === 'Bearer company2') {
        request.auth = {
          userId: 99,
          companyId: companyTwoId,
          role: 'user',
          groupPermissions: [],
        };
        return;
      }
      if (auth === 'Bearer user') {
        request.auth = {
          userId: 2,
          companyId: 1,
          role: 'user',
          groupPermissions: [],
        };
        return;
      }
      request.auth = {
        userId: 1,
        companyId: 1,
        role: 'superadmin',
        groupPermissions: [],
      };
    });

    await app.register(paasRoutes, {
      config,
      vaultPath,
      environment: {
        MW_VAULT_KEY: vaultKey,
        MW_PAAS_SECRET_COOLIFY_REF: 'env-coolify-secret-xyz',
      },
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        capturedRequests.push({
          url,
          method: init?.method ?? 'GET',
          authHeader: headers.get('authorization'),
          body: typeof init?.body === 'string' ? init.body : null,
        });
        return fetchResponder(url, init);
      }) as typeof fetch,
    });
  }

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'moonwitness-paas-test-'));
    vaultPath = path.join(tempDir, 'paas-vault.enc.json');
    capturedRequests = [];
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [
      baseManifest,
      paasManifest,
      jobsManifest,
      notificationManifest,
      workflowManifest,
    ]);
    await ensurePaasApprovalWorkflow(db);
    // Seed minimal partner + user so workflow started_by_id FK resolves; auth hooks use userId 1 for superadmin.
    await db('partners')
      .insert({ id: 1, name: 'Test Partner', email: 'test@moonwitness.local' })
      .onConflict(['id'])
      .ignore();
    await db('users')
      .insert({ id: 1, login: 'test-superadmin', role: 'superadmin', partner_id: 1 })
      .onConflict(['id'])
      .ignore();
    await db('partners')
      .insert({ id: 99, name: 'Tenant Two User', email: 'tenant2@moonwitness.local' })
      .onConflict(['id'])
      .ignore();
    await db('users')
      .insert({ id: 99, login: 'tenant-two-user', role: 'user', partner_id: 99 })
      .onConflict(['id'])
      .ignore();
    const [c2] = await db('companies').insert({ name: 'Tenant Two ISP' }).returning('id');
    companyTwoId = Number(typeof c2 === 'object' ? c2.id : c2);

    fetchResponder = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/version')) return new Response('4.0.0-beta.420', { status: 200 });
      if (url.endsWith('/healthcheck')) return new Response('OK', { status: 200 });
      if (url.endsWith('/servers')) {
        return Response.json([
          { uuid: 'srv-1', name: 'vps-id-01', ip: '10.10.0.5', status: 'reachable' },
        ]);
      }
      if (url.endsWith('/projects')) {
        return Response.json([{ uuid: 'prj-1', name: 'moonwitness-prod' }]);
      }
      if (url.endsWith('/applications')) {
        return Response.json([
          {
            uuid: 'app-api',
            name: 'mw-api',
            fqdn: 'https://api.moonwitness.biz.id',
            status: 'running:healthy',
            project: { name: 'moonwitness-prod' },
            environment: { name: 'production' },
          },
          {
            uuid: 'app-worker',
            name: 'tenant-portal',
            fqdn: 'https://portal.tenant2.test',
            status: 'running',
            project: { name: 'moonwitness-prod' },
            environment: { name: 'production' },
          },
        ]);
      }
      if (url.endsWith('/services')) {
        return Response.json([
          {
            uuid: 'svc-gowa',
            name: 'gowa-wa',
            fqdn: 'https://wa.moonwitness.biz.id',
            status: 'running',
          },
        ]);
      }
      if (url.endsWith('/databases')) {
        return Response.json([{ uuid: 'db-pg', name: 'mw-postgres', status: 'running' }]);
      }
      if (method === 'POST' && url.includes('/deploy?uuid=app-api')) {
        return Response.json({ message: 'Deployment queued', deployment_uuid: 'dep-999' });
      }
      if (method === 'POST' && url.endsWith('/services')) {
        return Response.json(
          { uuid: 'svc-provisioned', message: 'Service created' },
          { status: 201 }
        );
      }
      if (method === 'POST' && url.endsWith('/applications/app-worker/restart')) {
        return Response.json({ message: 'Restarting' });
      }
      if (url.includes('/applications/app-api/logs')) {
        return Response.json({
          logs: '2026-12-06 INFO started\nDEBUG Authorization: Bearer super-secret-raw-token',
        });
      }
      if (method === 'GET' && url.endsWith('/applications/app-api/envs')) {
        return Response.json([
          {
            uuid: 'env-1',
            key: 'DATABASE_URL',
            value: 'postgres://secret',
            is_build_time: false,
            is_preview: false,
          },
        ]);
      }
      if (method === 'POST' && url.endsWith('/applications/app-api/envs')) {
        return Response.json({ uuid: 'env-2' }, { status: 201 });
      }
      return new Response('not found', { status: 404 });
    };

    await mountApp();
  });

  afterEach(async () => {
    if (app) await app.close();
    await db.destroy();
    await rm(tempDir, { recursive: true, force: true });
  });

  const admin = { authorization: 'Bearer admin' };
  const user1 = { authorization: 'Bearer user' };
  const user2 = { authorization: 'Bearer company2' };

  it('lists pluggable PaaS drivers and enforces superadmin RBAC on connectors', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/paas/drivers' })).statusCode).toBe(401);

    const driverRes = await app.inject({ method: 'GET', url: '/api/paas/drivers', headers: user1 });
    expect(driverRes.statusCode).toBe(200);
    expect(driverRes.json().data.drivers.map((d: { id: string }) => d.id)).toEqual([
      'coolify',
      'cloud_agent',
      'dokploy',
      'portainer',
      'custom',
    ]);

    expect(
      (await app.inject({ method: 'GET', url: '/api/paas/connectors', headers: user1 })).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/paas/connectors',
          headers: user1,
          payload: {
            code: 'forbidden_c',
            label: 'Nope',
            driver: 'coolify',
            scheme: 'http',
            endpoint_host: '127.0.0.1',
            endpoint_port: 8000,
            retention: 'loopback',
          },
        })
      ).statusCode
    ).toBe(403);
  });

  it('adds a Coolify server by IP with encrypted vault secret, fails closed on disallowed hosts, tests, syncs, and operates workloads safely', async () => {
    // Fail closed when external host is not allowlisted
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors',
      headers: admin,
      payload: {
        code: 'unlisted_coolify',
        label: 'Unlisted',
        driver: 'coolify',
        scheme: 'https',
        endpoint_host: 'evil.example.com',
        endpoint_port: 443,
        retention: 'external',
        enabled: true,
      },
    });
    expect(blocked.statusCode).toBe(400);
    expect(blocked.json().error).toMatch(/PAAS_ALLOWED_HOSTS/u);

    // Create Coolify connector via private IP + encrypted vault token
    const rawToken = 'coolify-live-secret-token-value-123';
    const created = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors',
      headers: admin,
      payload: {
        code: 'prod_coolify',
        label: 'Production Coolify VPS',
        driver: 'coolify',
        scheme: 'http',
        endpoint_host: '10.10.0.5',
        endpoint_port: 8000,
        endpoint_path: '/api/v1',
        retention: 'private_network',
        credential: rawToken,
        enabled: true,
      },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json();
    expect(createdBody.data.has_vault_secret).toBe(true);
    expect(JSON.stringify(createdBody)).not.toContain(rawToken);
    expect(await readFile(vaultPath, 'utf8')).not.toContain(rawToken);

    // Test connection
    const testRes = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors/prod_coolify/test',
      headers: admin,
    });
    expect(testRes.statusCode).toBe(200);
    expect(testRes.json().data.version).toBe('4.0.0-beta.420');
    expect(capturedRequests.some((r) => r.authHeader === `Bearer ${rawToken}`)).toBe(true);

    // Sync services from Coolify
    const syncRes = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors/prod_coolify/sync',
      headers: admin,
    });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json().data).toEqual({ discovered: 6, inserted: 6, updated: 0 });

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/paas/workloads?connector=prod_coolify',
      headers: admin,
    });
    const workloads = listRes.json().data.items as Array<{
      id: number;
      external_uuid: string;
      name: string;
    }>;
    const apiWorkload = workloads.find((w) => w.external_uuid === 'app-api')!;
    const tenantWorkload = workloads.find((w) => w.external_uuid === 'app-worker')!;
    expect(apiWorkload).toBeDefined();

    // Mark apiWorkload protected_self and assign tenantWorkload to companyTwo
    await app.inject({
      method: 'PATCH',
      url: `/api/paas/workloads/${apiWorkload.id}`,
      headers: admin,
      payload: { protected_self: true },
    });
    await app.inject({
      method: 'PATCH',
      url: `/api/paas/workloads/${tenantWorkload.id}`,
      headers: admin,
      payload: { company_id: companyTwoId },
    });

    // Re-sync must preserve company_id and protected_self
    await app.inject({
      method: 'POST',
      url: '/api/paas/connectors/prod_coolify/sync',
      headers: admin,
    });
    const apiRow = await db('paas_workloads').where({ id: apiWorkload.id }).first();
    const tenantRow = await db('paas_workloads').where({ id: tenantWorkload.id }).first();
    expect(Boolean(apiRow.protected_self)).toBe(true);
    expect(Number(tenantRow.company_id)).toBe(companyTwoId);

    // Anti-self-lockout guard rejects stop on protected workload
    const stopProtected = await app.inject({
      method: 'POST',
      url: `/api/paas/workloads/${apiWorkload.id}/actions`,
      headers: admin,
      payload: { action: 'stop' },
    });
    expect(stopProtected.statusCode).toBe(409);

    // Deploy allowed even when protected_self is true (anti-self-lockout only blocks stop).
    // Production deploy now requires second-actor approval (M18.12), so it returns 202 pending.
    // Assign apiWorkload to a real company so the workflow FK resolves (company_id null -> 0 fails FK).
    await app.inject({
      method: 'PATCH',
      url: `/api/paas/workloads/${apiWorkload.id}`,
      headers: admin,
      payload: { company_id: 1 },
    });
    const deployProtected = await app.inject({
      method: 'POST',
      url: `/api/paas/workloads/${apiWorkload.id}/actions`,
      headers: admin,
      payload: { action: 'deploy' },
    });
    expect(deployProtected.statusCode).toBe(202);
    expect(deployProtected.json().success).toBe(true);
    expect(deployProtected.json().data.pending).toBe(true);
    expect(deployProtected.json().data.reference).toMatch(/^paas-approval-\d+$/);

    // Logs redact sensitive bearer token
    const logsRes = await app.inject({
      method: 'GET',
      url: `/api/paas/workloads/${apiWorkload.id}/logs?lines=50`,
      headers: admin,
    });
    expect(logsRes.statusCode).toBe(200);
    expect(logsRes.json().data.raw).not.toContain('super-secret-raw-token');
    expect(logsRes.json().data.raw).toContain('Bearer [REDACTED]');

    // Envs mask value on read and upsert cleanly
    const envGet = await app.inject({
      method: 'GET',
      url: `/api/paas/workloads/${apiWorkload.id}/envs`,
      headers: admin,
    });
    expect(envGet.statusCode).toBe(200);
    expect(JSON.stringify(envGet.json())).not.toContain('postgres://secret');

    const envPost = await app.inject({
      method: 'POST',
      url: `/api/paas/workloads/${apiWorkload.id}/envs`,
      headers: admin,
      payload: { key: 'PAAS_FEATURE', value: 'very-secret-env-val' },
    });
    expect(envPost.statusCode).toBe(200);
    expect(
      (await db('paas_action_logs').where({ action: 'env_upsert' }).first())?.summary
    ).not.toContain('very-secret-env-val');

    // Tenant isolation: user2 sees tenantWorkload and can restart it; user1 sees apiWorkload (same company id 1).
    const user1List = await app.inject({
      method: 'GET',
      url: '/api/paas/workloads',
      headers: user1,
    });
    expect(user1List.json().data.total).toBe(1);

    const user1Restart = await app.inject({
      method: 'POST',
      url: `/api/paas/workloads/${tenantWorkload.id}/actions`,
      headers: user1,
      payload: { action: 'restart' },
    });
    expect(user1Restart.statusCode).toBe(403);

    const user2List = await app.inject({
      method: 'GET',
      url: '/api/paas/workloads',
      headers: user2,
    });
    expect(user2List.json().data.total).toBe(1);

    const user2Restart = await app.inject({
      method: 'POST',
      url: `/api/paas/workloads/${tenantWorkload.id}/actions`,
      headers: user2,
      payload: { action: 'restart' },
    });
    // restart is a destructive action -> requires approval (M18.12), returns 202 pending
    expect(user2Restart.statusCode).toBe(202);
    expect(user2Restart.json().data.pending).toBe(true);
  });

  it('supports secret_ref resolution and cloud_agent stub returns 501 cleanly', async () => {
    const createAgent = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors',
      headers: admin,
      payload: {
        code: 'isp_agent_1',
        label: 'ISP Cloud-Agent Edge',
        driver: 'cloud_agent',
        scheme: 'http',
        endpoint_host: '127.0.0.1',
        endpoint_port: 9090,
        endpoint_path: '/',
        retention: 'loopback',
        secret_ref: 'MW_PAAS_SECRET_COOLIFY_REF',
        enabled: true,
      },
    });
    expect(createAgent.statusCode).toBe(201);

    const testAgent = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors/isp_agent_1/test',
      headers: admin,
    });
    expect(testAgent.statusCode).toBe(501);
  });

  it('lists the blueprint catalog, provisions a stack idempotently, and gates provisioning to superadmin', async () => {
    const catalog = await app.inject({
      method: 'GET',
      url: '/api/paas/blueprints',
      headers: user1,
    });
    expect(catalog.statusCode).toBe(200);
    const slugs = (catalog.json().data.items as Array<{ slug: string }>).map((item) => item.slug);
    expect(slugs).toEqual(['fastify-postgres', 'garage-s3', 'gowa-whatsapp', 'nextjs-app']);
    expect(catalog.json().data.items[0]).not.toHaveProperty('templateSpec');

    const single = await app.inject({
      method: 'GET',
      url: '/api/paas/blueprints/gowa-whatsapp',
      headers: user1,
    });
    expect(single.statusCode).toBe(200);
    expect(single.json().data.parameters).toEqual([
      { key: 'gowa_password', is_secret: true },
      { key: 'gowa_phone_number', is_secret: false },
    ]);

    const missing = await app.inject({
      method: 'GET',
      url: '/api/paas/blueprints/does-not-exist',
      headers: user1,
    });
    expect(missing.statusCode).toBe(404);

    await app.inject({
      method: 'POST',
      url: '/api/paas/connectors',
      headers: admin,
      payload: {
        code: 'provision_target',
        label: 'Provision target',
        driver: 'coolify',
        scheme: 'http',
        endpoint_host: '10.10.0.5',
        endpoint_port: 8000,
        endpoint_path: '/api/v1',
        retention: 'private_network',
        credential: 'provision-token-value-xyz',
        enabled: true,
      },
    });

    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors/provision_target/provision',
      headers: user1,
      payload: { blueprint_slug: 'nextjs-app', target_project: 'p', target_environment: 'dev' },
    });
    expect(forbidden.statusCode).toBe(403);

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors/provision_target/provision',
      headers: admin,
      payload: { blueprint_slug: 'nextjs-app' },
    });
    expect(invalid.statusCode).toBe(400);

    const emptySecret = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors/provision_target/provision',
      headers: admin,
      payload: {
        blueprint_slug: 'nextjs-app',
        target_project: 'moonwitness',
        target_environment: 'staging',
        parameters: { app_database_url: '' },
      },
    });
    expect(emptySecret.statusCode).toBe(400);
    expect(emptySecret.json().error).toMatch(/missing declared secret|must not be empty/iu);

    const provisionPayload = {
      blueprint_slug: 'nextjs-app',
      target_project: 'moonwitness',
      target_environment: 'staging',
      name: 'mw-catalog-app',
      parameters: { app_database_url: 'postgres://app:sup3r-secret@db:5432/app' },
    };
    const provisioned = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors/provision_target/provision',
      headers: admin,
      payload: provisionPayload,
    });
    expect(provisioned.statusCode).toBe(201);
    expect(provisioned.json().data.status).toBe('succeeded');
    expect(JSON.stringify(provisioned.json())).not.toContain('sup3r-secret');

    const upstream = capturedRequests.filter(
      (r) => r.method === 'POST' && r.url.endsWith('/services')
    );
    expect(upstream).toHaveLength(1);
    expect(upstream[0]!.body).toContain('docker_compose_raw');

    const replay = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors/provision_target/provision',
      headers: admin,
      payload: provisionPayload,
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.json().data.command_id).toBe(provisioned.json().data.command_id);
    expect(
      capturedRequests.filter((r) => r.method === 'POST' && r.url.endsWith('/services'))
    ).toHaveLength(1);

    const jobRow = await db('paas_provision_jobs').first();
    expect(JSON.stringify(jobRow)).not.toContain('sup3r-secret');
    const auditRows = await db('paas_action_logs').select('summary');
    expect(JSON.stringify(auditRows)).not.toContain('sup3r-secret');

    const jobs = await app.inject({
      method: 'GET',
      url: '/api/paas/provision-jobs?blueprint=nextjs-app',
      headers: admin,
    });
    expect(jobs.statusCode).toBe(200);
    expect(jobs.json().data.total).toBe(1);
    expect(jobs.json().data.items[0].blueprint_slug).toBe('nextjs-app');

    const jobById = await app.inject({
      method: 'GET',
      url: `/api/paas/provision-jobs/${provisioned.json().data.id}`,
      headers: admin,
    });
    expect(jobById.statusCode).toBe(200);

    const noJob = await app.inject({
      method: 'GET',
      url: '/api/paas/provision-jobs/99999',
      headers: admin,
    });
    expect(noJob.statusCode).toBe(404);
  });

  it('fails and audits a provision job when connector credentials cannot be resolved', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/paas/connectors',
      headers: admin,
      payload: {
        code: 'provision_no_credential',
        label: 'Provision target without credential',
        driver: 'coolify',
        scheme: 'http',
        endpoint_host: '10.10.0.5',
        endpoint_port: 8000,
        endpoint_path: '/api/v1',
        retention: 'private_network',
        enabled: true,
      },
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/paas/connectors/provision_no_credential/provision',
      headers: admin,
      payload: {
        blueprint_slug: 'nextjs-app',
        target_project: 'moonwitness',
        target_environment: 'staging',
        parameters: { app_database_url: 'postgres://app:secret@db:5432/app' },
      },
    });
    expect(response.statusCode).toBe(502);
    expect(response.json().error).toMatch(/no resolved credential/iu);

    const job = await db('paas_provision_jobs').first();
    expect(job).toMatchObject({ status: 'failed', connector_id: expect.any(Number) });
    expect(job.error_summary).toMatch(/no resolved credential/iu);
    expect(job.completed_at).not.toBeNull();

    const audit = await db('paas_action_logs').where({ action: 'deploy' }).first();
    expect(audit).toMatchObject({ outcome: 'failed' });
    expect(audit.summary).toMatch(/no resolved credential/iu);
    expect(JSON.stringify(audit)).not.toContain('secret');
    expect(capturedRequests).toHaveLength(0);
  });
});
