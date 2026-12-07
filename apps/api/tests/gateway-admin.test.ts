import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { aiGatewayKeyRoutes } from '../src/routes/ai-gateway-key.routes.js';
import { aiGatewayPricingRoutes } from '../src/routes/ai-gateway-pricing.routes.js';
import { aiGatewayQuotaRoutes } from '../src/routes/ai-gateway-quota.routes.js';

/**
 * The gateway's administrative surface: issuing a customer credential, publishing a price, and
 * funding a spend ceiling. Every one of those writes money or access, so none of them may be
 * reachable by an ordinary authenticated user. A plain `user` must get 403; `billing_admin` and
 * `superadmin` must succeed.
 */
describe('gateway admin routes role gate', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, gatewayManifest]);
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);

    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.addHook('onRequest', async (request) => {
      const roleHeader = request.headers['x-role'];
      const role = Array.isArray(roleHeader) ? roleHeader[0] : roleHeader;
      const companyHeader = request.headers['x-company'];
      const company = Array.isArray(companyHeader) ? companyHeader[0] : companyHeader;
      if (role === undefined && company === undefined) return;
      request.auth = {
        userId: 11,
        companyId: company === undefined ? companyId : Number(company),
        role: (role === 'billing_admin' || role === 'superadmin' || role === 'system'
          ? role
          : 'user') as 'user' | 'superadmin' | 'billing_admin' | 'system',
        groupPermissions: [],
      };
    });
    await app.register(aiGatewayKeyRoutes);
    await app.register(aiGatewayPricingRoutes);
    await app.register(aiGatewayQuotaRoutes);
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  const asUser = () => ({ 'x-role': 'user', 'x-company': String(companyId) });
  const asBilling = () => ({ 'x-role': 'billing_admin', 'x-company': String(companyId) });

  it('refuses key issuance for an ordinary user', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/keys',
      headers: asUser(),
      payload: { name: 'Sneaky' },
    });
    expect(response.statusCode).toBe(403);
    const rows = await db('ai_api_keys').where({ company_id: companyId });
    expect(rows).toHaveLength(0);
  });

  it('allows key issuance for a billing admin', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/keys',
      headers: asBilling(),
      payload: { name: 'Production' },
    });
    expect(response.statusCode).toBe(201);
    const rows = await db('ai_api_keys').where({ company_id: companyId });
    expect(rows).toHaveLength(1);
  });

  it('refuses key revocation for an ordinary user', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/keys',
      headers: asBilling(),
      payload: { name: 'Production' },
    });
    const id = (created.json().data as Record<string, unknown>).id;

    const response = await app.inject({
      method: 'DELETE',
      url: `/api/ai/gateway/keys/${String(id)}`,
      headers: asUser(),
    });
    expect(response.statusCode).toBe(403);
    const row = await db('ai_api_keys').where({ id }).first();
    expect(row?.revoked_at).toBeNull();
  });

  it('refuses price publication for an ordinary user', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/pricing',
      headers: asUser(),
      payload: {
        provider_code: 'openai',
        model_key: 'gpt-4o-mini',
        input_micros_per_1k: 100,
        output_micros_per_1k: 200,
      },
    });
    expect(response.statusCode).toBe(403);
    expect(await db('ai_model_prices')).toHaveLength(0);
  });

  it('publishes a price for a billing admin', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/pricing',
      headers: asBilling(),
      payload: {
        provider_code: 'openai',
        model_key: 'gpt-4o-mini',
        input_micros_per_1k: 100,
        output_micros_per_1k: 200,
      },
    });
    expect(response.statusCode).toBe(201);
    expect(await db('ai_model_prices')).toHaveLength(1);
  });

  it('refuses a quota change for an ordinary user', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/quota/setLimit',
      headers: asUser(),
      payload: { limit_micros: 1_000_000 },
    });
    expect(response.statusCode).toBe(403);
    expect(await db('ai_quota_periods')).toHaveLength(0);
  });

  it('funds a quota for a billing admin', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/quota/setLimit',
      headers: asBilling(),
      payload: { limit_micros: 1_000_000 },
    });
    expect(response.statusCode).toBe(200);
    const rows = await db('ai_quota_periods').where({ company_id: companyId });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]?.limit_micros)).toBe(1_000_000);
  });

  it('keeps key listing company-scoped', async () => {
    const other = Number((await Company.query(db).insertAndFetch({ name: 'Globex' })).id);
    await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/keys',
      headers: asBilling(),
      payload: { name: 'Mine' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/keys',
      headers: { 'x-role': 'billing_admin', 'x-company': String(other) },
      payload: { name: 'Theirs' },
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/keys',
      headers: asBilling(),
    });
    expect(response.statusCode).toBe(200);
    const data = response.json().data as Record<string, unknown>[];
    expect(data).toHaveLength(1);
    expect(data[0]?.name).toBe('Mine');
  });
});
