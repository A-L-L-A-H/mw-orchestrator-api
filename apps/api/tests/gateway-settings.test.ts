import knex from 'knex';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { aiGatewaySettingsRoutes } from '../src/routes/ai-gateway-settings.routes.js';

let companyId: number;

describe('billing admin gateway settings', () => {
  let db: ReturnType<typeof knex>;
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, gatewayManifest]);
    const inserted = await Company.query(db).insertAndFetch({ name: 'Settings Co' });
    companyId = Number(inserted.id);
    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.addHook('onRequest', async (request) => {
      const roleHeader = request.headers['x-role'];
      const role = Array.isArray(roleHeader) ? roleHeader[0] : roleHeader;
      if (role === undefined) return;
      request.auth = {
        userId: 11,
        companyId,
        role: (role === 'billing_admin' || role === 'superadmin' ? role : 'user') as
          'user' | 'billing_admin' | 'superadmin',
      };
    });
    await app.register(aiGatewaySettingsRoutes);
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  const headers = (role: 'user' | 'billing_admin') => ({ 'x-role': role });

  it('rejects ordinary users on GET and PATCH', async () => {
    const h = headers('user');
    expect(
      (await app.inject({ method: 'GET', url: '/api/ai/gateway/settings', headers: h })).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/api/ai/gateway/settings',
          headers: h,
          payload: {},
        })
      ).statusCode
    ).toBe(403);
  });

  it('returns defaults and updates settings with a billing admin key', async () => {
    const h = headers('billing_admin');
    const initial = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/settings',
      headers: h,
    });
    expect(initial.statusCode).toBe(200);
    expect(initial.json().data).toEqual({
      company_id: companyId,
      request_logs_enabled: false,
      retention_days: 30,
    });

    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/ai/gateway/settings',
      headers: h,
      payload: { request_logs_enabled: true, retention_days: 7 },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().data).toMatchObject({ request_logs_enabled: true, retention_days: 7 });
    expect(
      (await app.inject({ method: 'GET', url: '/api/ai/gateway/settings', headers: h })).json().data
    ).toMatchObject({ request_logs_enabled: true, retention_days: 7 });
  });

  it('validates retention_days bounds', async () => {
    const h = headers('billing_admin');
    for (const days of [0, 366, -1, '30']) {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/ai/gateway/settings',
        headers: h,
        payload: { retention_days: days },
      });
      expect(res.statusCode).toBe(400);
    }
  });
});
