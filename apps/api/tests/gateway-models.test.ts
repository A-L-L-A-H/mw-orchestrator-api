import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { AiProvider, manifest as routingManifest } from '@moonwitness/orm-ai-routing';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import gatewayAuthPlugin from '../src/plugins/gateway-auth.plugin.js';
import { gatewayModelsRoutes } from '../src/routes/gateway-models.routes.js';
import { issueGatewayKey } from '../src/ai/gateway-keys.js';

describe('GET /v1/models', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;
  let otherCompanyId: number;

  async function provider(overrides: Record<string, unknown> = {}) {
    return AiProvider.query(db).insertAndFetch({
      code: 'alpha',
      label: 'Alpha',
      retention: 'third_party',
      endpoint_host: 'api.example.com',
      endpoint_port: 443,
      endpoint_path: '/v1/chat/completions',
      dialect: 'openai',
      model: 'alpha-1',
      priority: 100,
      cost_per_request: 0,
      enabled: true,
      ...overrides,
    });
  }

  async function key(company: number, scopes?: string[]) {
    const { issued } = await issueGatewayKey(
      db,
      { companyId: company, userId: 1 },
      { name: 'Client', scopes }
    );
    return issued.key;
  }

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, routingManifest, gatewayManifest]);
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);
    otherCompanyId = Number((await Company.query(db).insertAndFetch({ name: 'Globex' })).id);

    app = Fastify();
    app.decorate('db', db);
    await app.register(gatewayAuthPlugin);
    await app.register(gatewayModelsRoutes);
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  it('requires a gateway key', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/models' });
    expect(response.statusCode).toBe(401);
  });

  it('returns the OpenAI list shape with provider codes as ids', async () => {
    await provider({ code: 'alpha' });
    await provider({ code: 'beta', endpoint_host: 'beta.example.com' });
    const raw = await key(companyId);

    const response = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${raw}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      object: 'list',
      data: [
        { id: 'alpha', object: 'model', created: 0, owned_by: 'moonwitness' },
        { id: 'beta', object: 'model', created: 0, owned_by: 'moonwitness' },
      ],
    });
    expect(response.headers['cache-control']).toContain('no-store');
  });

  it('excludes disabled providers and exposes no operator details', async () => {
    await provider({ code: 'alpha' });
    await provider({ code: 'hidden', enabled: false, endpoint_host: 'hidden.example.com' });
    const raw = await key(companyId);

    const response = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${raw}` },
    });
    const body = JSON.stringify(response.json());
    expect(body).toContain('alpha');
    expect(body).not.toContain('hidden');
    for (const leak of [
      'example.com',
      'MW_AI_SECRET',
      'review_notes',
      'endpoint_host',
      'alpha-1',
    ]) {
      expect(body, leak).not.toContain(leak);
    }
  });

  it('narrows the list to the key scopes', async () => {
    await provider({ code: 'alpha' });
    await provider({ code: 'beta', endpoint_host: 'beta.example.com' });
    const scoped = await key(companyId, ['beta']);

    const response = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${scoped}` },
    });
    expect(response.json().data.map((item: { id: string }) => item.id)).toEqual(['beta']);
  });

  it('applies the company override rule without leaking the global row', async () => {
    await provider({ code: 'alpha', model: 'global-model' });
    await provider({
      code: 'alpha',
      company_id: companyId,
      model: 'company-model',
      endpoint_host: 'private.example.com',
      priority: 100,
    });
    const raw = await key(companyId);

    const response = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${raw}` },
    });
    expect(response.json().data.map((item: { id: string }) => item.id)).toEqual(['alpha']);
  });

  it('does not show another company’s private provider', async () => {
    await provider({ code: 'alpha' });
    await provider({
      code: 'globex_only',
      label: 'Globex only',
      company_id: otherCompanyId,
      endpoint_host: 'private.example.com',
    });
    const raw = await key(companyId);

    const response = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${raw}` },
    });
    expect(response.json().data.map((item: { id: string }) => item.id)).toEqual(['alpha']);
  });
});
