import knex, { type Knex } from 'knex';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { manifest as usageManifest } from '@moonwitness/orm-ai-usage';
import { aiGatewayDashboardRoutes } from '../src/routes/ai-gateway-dashboard.routes.js';

describe('billing admin gateway dashboard', () => {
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
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Dash Co' })).id);
    otherId = Number((await Company.query(db).insertAndFetch({ name: 'Other Co' })).id);
    const key = await db('ai_api_keys')
      .insert({
        company_id: companyId,
        name: 'key',
        prefix: 'mw_live_abcd',
        hash: 'a'.repeat(64),
        scopes: '',
      })
      .returning('id');
    await db('ai_usage_events').insert([
      {
        company_id: companyId,
        api_key_id: Number(key[0]?.id),
        provider_slug: 'alpha',
        model_key: 'm1',
        outcome: 'generated',
        duration_ms: 10,
        cost_unit: 0,
        cost_micros: 25,
        prompt_tokens: 10,
        completion_tokens: 5,
        create_date: new Date().toISOString(),
      },
      {
        company_id: companyId,
        provider_slug: 'beta',
        model_key: 'm2',
        outcome: 'generated',
        duration_ms: 10,
        cost_unit: 0,
        cost_micros: 11,
        prompt_tokens: 2,
        completion_tokens: 1,
        create_date: new Date().toISOString(),
      },
      {
        company_id: otherId,
        provider_slug: 'alpha',
        model_key: 'm1',
        outcome: 'generated',
        duration_ms: 10,
        cost_unit: 0,
        cost_micros: 999,
        create_date: new Date().toISOString(),
      },
    ]);
    app = Fastify();
    app.decorate('db', db);
    app.decorateRequest('auth', null);
    app.addHook('onRequest', async (request) => {
      const raw = request.headers['x-role'];
      const role = Array.isArray(raw) ? raw[0] : raw;
      if (role === undefined) return;
      request.auth = {
        userId: 1,
        companyId,
        role: role === 'billing_admin' || role === 'superadmin' ? role : 'user',
        groupPermissions: [],
      };
    });
    await app.register(aiGatewayDashboardRoutes);
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  const admin = { 'x-role': 'billing_admin' };

  it('requires billing admin', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/dashboard/summary',
      headers: { 'x-role': 'user' },
    });
    expect(response.statusCode).toBe(403);
  });

  it('reports the same totals as the cost view and export, with breakdowns', async () => {
    const summary = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/dashboard/summary',
      headers: admin,
    });
    expect(summary.statusCode).toBe(200);
    expect(summary.json()).toMatchObject({
      total_cost_micros: 36,
      total_requests: 2,
      prompt_tokens: 12,
      completion_tokens: 6,
      window_days: 30,
    });

    const byModel = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/dashboard/by-model',
      headers: admin,
    });
    expect(byModel.json().models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider_code: 'alpha', model: 'm1', cost_micros: 25 }),
        expect.objectContaining({ provider_code: 'beta', model: 'm2', cost_micros: 11 }),
      ])
    );

    const byDay = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/dashboard/by-day?days=2',
      headers: admin,
    });
    const days = byDay.json().days;
    expect(days).toHaveLength(2);
    expect(
      days.reduce((sum: number, day: { cost_micros: number }) => sum + day.cost_micros, 0)
    ).toBe(36);

    const byKey = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/dashboard/by-key',
      headers: admin,
    });
    expect(byKey.json().keys).toMatchObject([
      { key_prefix: 'mw_live_abcd', requests: 1, cost_micros: 25 },
      { api_key_id: null, requests: 1, cost_micros: 11 },
    ]);
  });

  it('rejects an invalid window', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/dashboard/by-model?days=0',
      headers: admin,
    });
    expect(response.statusCode).toBe(400);
  });
});
