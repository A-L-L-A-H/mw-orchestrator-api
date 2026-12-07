import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest, setLimit } from '@moonwitness/orm-ai-gateway';
import gatewayAuthPlugin from '../src/plugins/gateway-auth.plugin.js';
import { gatewayUsageRoutes } from '../src/routes/gateway-usage.routes.js';
import { issueGatewayKey } from '../src/ai/gateway-keys.js';

describe('GET /v1/usage', () => {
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
    await installAddons(db, [baseManifest, gatewayManifest]);
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);
    otherId = Number((await Company.query(db).insertAndFetch({ name: 'Globex' })).id);

    app = Fastify();
    app.decorate('db', db);
    await app.register(gatewayAuthPlugin);
    await app.register(gatewayUsageRoutes);
  });
  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  async function key(company: number) {
    const { issued } = await issueGatewayKey(db, { companyId: company, userId: 1 }, { name: 'K' });
    return issued.key;
  }

  it('requires a gateway key', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/usage' });
    expect(response.statusCode).toBe(401);
  });

  it('returns zeros without creating a period', async () => {
    const raw = await key(companyId);
    const response = await app.inject({
      method: 'GET',
      url: '/v1/usage',
      headers: { authorization: `Bearer ${raw}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      period_start: null,
      period_end: null,
      limit_micros: 0,
      used_micros: 0,
      reserved_micros: 0,
      remaining_micros: 0,
    });
    expect(await db('ai_quota_periods').where({ company_id: companyId })).toHaveLength(0);
  });

  it('reports the open period of the key’s company', async () => {
    await setLimit(db, { companyId }, 10_000);
    await setLimit(db, { companyId: otherId }, 99_999);
    await db('ai_quota_periods')
      .where({ company_id: companyId })
      .update({ used_micros: 2_500, reserved_micros: 500 });
    const raw = await key(companyId);

    const response = await app.inject({
      method: 'GET',
      url: '/v1/usage',
      headers: { authorization: `Bearer ${raw}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      limit_micros: 10_000,
      used_micros: 2_500,
      reserved_micros: 500,
      remaining_micros: 7_000,
    });
    expect(JSON.stringify(response.json())).not.toContain('99999');
    expect(response.headers['cache-control']).toContain('no-store');
  });
});
