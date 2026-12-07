import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { manifest as usageManifest } from '@moonwitness/orm-ai-usage';
import { gatewayCostsRoutes } from '../src/routes/gateway-costs.routes.js';

describe('per-company cost breakdown', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;
  let otherId: number;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, gatewayManifest, usageManifest]);
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);
    otherId = Number((await Company.query(db).insertAndFetch({ name: 'Globex' })).id);

    app = Fastify();
    app.decorate('db', db);
    app.decorateRequest('auth', null);
    app.addHook('onRequest', async (request) => {
      const raw = request.headers['x-company'];
      if (typeof raw === 'string') {
        request.auth = {
          userId: 1,
          companyId: Number(raw),
          role: 'member',
          groupPermissions: [],
        };
      }
    });
    await app.register(gatewayCostsRoutes);
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  async function addCost(company: number, provider: string, model: string, micros: number) {
    await db('ai_usage_events').insert({
      company_id: company,
      provider_slug: provider,
      model_key: model,
      outcome: 'generated',
      duration_ms: 10,
      cost_unit: 0,
      cost_micros: micros,
      prompt_tokens: 10,
      completion_tokens: 5,
    });
  }

  it('requires a company context', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/ai/gateway/costs' });
    expect(response.statusCode).toBe(401);
  });

  it('totals the ledger by provider and model for the caller company only', async () => {
    await addCost(companyId, 'alpha', 'm1', 25);
    await addCost(companyId, 'alpha', 'm1', 7);
    await addCost(companyId, 'beta', 'm2', 11);
    await addCost(otherId, 'alpha', 'm1', 999);

    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/costs',
      headers: { 'x-company': String(companyId) },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.total_cost_micros).toBe(43);
    expect(body.total_requests).toBe(3);
    expect(body.by_provider).toMatchObject({
      alpha: { cost_micros: 32 },
      beta: { cost_micros: 11 },
    });
    expect(body.by_model).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider_code: 'alpha',
          model: 'm1',
          requests: 2,
          cost_micros: 32,
          prompt_tokens: 20,
        }),
      ])
    );
  });

  it('rejects an out-of-range window', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/costs?days=0',
      headers: { 'x-company': String(companyId) },
    });
    expect(response.statusCode).toBe(400);
  });
});
