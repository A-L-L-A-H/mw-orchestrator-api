import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { manifest as usageManifest } from '@moonwitness/orm-ai-usage';
import { aiUsageExportRoutes } from '../src/routes/ai-usage-export.routes.js';

describe('GET /api/ai/gateway/usage/export.csv', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, gatewayManifest, usageManifest]);
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);
    const other = Number((await Company.query(db).insertAndFetch({ name: 'Globex' })).id);

    await db('ai_api_keys').insert({
      company_id: companyId,
      name: 'Client',
      prefix: 'mw_live_abcd',
      hash: 'a'.repeat(64),
    });
    const key = await db('ai_api_keys').where({ company_id: companyId }).first('id');

    const insert = (company: number, requestId: string, created: string, cost: number) =>
      db('ai_usage_events').insert({
        company_id: company,
        provider_slug: 'alpha',
        outcome: 'generated',
        duration_ms: 10,
        cost_unit: 0,
        cost_micros: cost,
        api_key_id: company === companyId ? key.id : null,
        request_id: requestId,
        prompt_tokens: 10,
        completion_tokens: 5,
        create_date: created,
      });

    await insert(companyId, 'req_1', '2026-11-15T10:00:00.000Z', 100);
    await insert(companyId, 'req_2', '2026-12-03T10:00:00.000Z', 250);
    await insert(other, 'req_other', '2026-12-03T10:00:00.000Z', 999);

    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.addHook('onRequest', async (request) => {
      const header = request.headers['x-company'];
      const raw = Array.isArray(header) ? header[0] : header;
      if (raw === undefined) return;
      request.auth = {
        userId: 1,
        companyId: Number(raw),
        role: 'superadmin',
        groupPermissions: [],
      };
    });
    await app.register(aiUsageExportRoutes);
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  const headers = () => ({ 'x-company': String(companyId) });

  it('requires an authenticated company session', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/ai/gateway/usage/export.csv' });
    expect(response.statusCode).toBe(401);
  });

  it('emits the documented header order and returns only this company', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/usage/export.csv',
      headers: headers(),
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/csv');
    expect(response.headers['content-disposition']).toContain('attachment');

    const lines = response.body.trim().split('\r\n');
    expect(lines[0]).toBe(
      'request_id,created_at,api_key_prefix,provider_code,model,prompt_tokens,completion_tokens,cost_micros,outcome'
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('req_1');
    expect(lines[2]).toContain('req_2');
    expect(response.body).not.toContain('req_other');
  });

  it('filters by period using half-open bounds', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/usage/export.csv?from=2026-12-01T00:00:00.000Z&to=2027-01-01T00:00:00.000Z',
      headers: headers(),
    });
    const lines = response.body.trim().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('req_2');
  });

  it('escapes commas and quotes per RFC 4180', async () => {
    await db('ai_usage_events').insert({
      company_id: companyId,
      provider_slug: 'alpha, "quoted"',
      outcome: 'generated',
      duration_ms: 1,
      cost_unit: 0,
      cost_micros: 0,
      request_id: 'req_comma',
    });
    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/usage/export.csv',
      headers: headers(),
    });
    expect(response.body).toContain('"alpha, ""quoted"""');
  });

  it('never includes a digest, key hash or full key', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/usage/export.csv',
      headers: headers(),
    });
    expect(response.body).not.toContain('a'.repeat(64));
    expect(response.body).not.toContain('request_digest');
    // The 12-character prefix is exported on purpose so support can identify a key. The raw key
    // is 43 characters after the scheme and must never appear.
    expect(response.body).toContain('mw_live_abcd');
    expect(response.body).not.toMatch(/mw_live_[A-Za-z0-9_-]{20,}/u);
  });

  it('rejects a malformed period', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/gateway/usage/export.csv?from=not-a-date',
      headers: headers(),
    });
    expect(response.statusCode).toBe(400);
  });
});
