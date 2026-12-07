import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { AiProvider, manifest as routingManifest } from '@moonwitness/orm-ai-routing';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { aiProviderHealthRoutes } from '../src/routes/ai-provider-health.routes.js';

describe('provider health endpoint', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, routingManifest, gatewayManifest]);
    const company = await Company.query(db).insertAndFetch({ name: 'Acme' });
    companyId = Number(company.id);
    for (const code of ['alpha', 'beta']) {
      await AiProvider.query(db).insertAndFetch({
        code,
        label: code,
        retention: 'loopback',
        endpoint_host: '127.0.0.1',
        endpoint_port: 11434,
        endpoint_path: '/',
        dialect: 'openai',
        priority: code === 'alpha' ? 100 : 200,
        cost_per_request: 0,
        enabled: true,
        company_id: companyId,
      });
    }

    app = Fastify();
    app.decorate('db', db);
    app.decorateRequest('auth', null);
    app.decorate('ai', {
      stats: () => [
        {
          providerId: 'alpha',
          requests: 2,
          failures: 2,
          consecutiveFailures: 2,
          openUntil: 1_800_000_000_000,
          cost: 0,
        },
      ],
      status: () => ({
        mode: 'routed',
        egress: 'loopback',
        strategy: 'priority',
        providerCount: 2,
        rejectedConfigurations: 0,
        providers: [],
      }),
    } as never);
    app.addHook('onRequest', async (request) => {
      const role = request.headers['x-role'];
      if (typeof role === 'string') {
        request.auth = {
          userId: 1,
          companyId: 1,
          role: role as 'superadmin',
          groupPermissions: [],
        };
      }
    });
    await app.register(aiProviderHealthRoutes);
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  it('rejects callers without the superadmin role', async () => {
    const anonymous = await app.inject({ method: 'GET', url: '/api/ai/providers/health' });
    expect(anonymous.statusCode).toBe(401);

    const member = await app.inject({
      method: 'GET',
      url: '/api/ai/providers/health',
      headers: { 'x-role': 'member' },
    });
    expect(member.statusCode).toBe(403);
  });

  it('shows breaker state and persisted attempts per provider', async () => {
    await db('ai_request_logs').insert([
      {
        company_id: companyId,
        request_digest: 'a'.repeat(64),
        provider_code: 'alpha',
        attempt: 1,
        outcome: 'failed',
        error_class: 'provider_unreachable',
        latency_ms: 100,
      },
      {
        company_id: companyId,
        request_digest: 'b'.repeat(64),
        provider_code: 'beta',
        attempt: 2,
        outcome: 'generated',
        latency_ms: 120,
      },
    ]);

    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/providers/health',
      headers: { 'x-role': 'superadmin' },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.providers.length).toBeGreaterThanOrEqual(2);
    const alpha = body.providers.find((entry: { code: string }) => entry.code === 'alpha');
    const beta = body.providers.find((entry: { code: string }) => entry.code === 'beta');
    expect(alpha).toMatchObject({
      failures: 2,
      consecutiveFailures: 2,
      openUntil: 1_800_000_000_000,
      recentFailed: 1,
      lastErrorClass: 'provider_unreachable',
    });
    expect(beta).toMatchObject({ recentGenerated: 1, recentFailed: 0, requests: 0 });
  });
});
