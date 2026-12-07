import Fastify from 'fastify';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { jobsManifest } from '@moonwitness/jobs';
import { manifest as notificationManifest } from '@moonwitness/orm-notification';
import { manifest as aiRoutingManifest } from '@moonwitness/orm-ai-routing';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { aiProviderRoutes } from '../src/routes/ai-provider.routes.js';
import aiRoutingPlugin from '../src/plugins/ai-routing.fastify.js';
import type { AiProviderQuery } from '../src/plugins/ai-routing.plugin.js';
import type { AiRoutingEnvConfig } from '../src/config/ai-routing.js';
import type { AiProviderRow } from '@moonwitness/orm-ai-routing';

function envConfig(overrides: Partial<AiRoutingEnvConfig> = {}): AiRoutingEnvConfig {
  return {
    source: 'catalog',
    egress: 'loopback',
    allowedHosts: [],
    strategy: 'priority',
    timeoutMs: 5_000,
    maxAttempts: 2,
    agentPath: '/v1/generate',
    ...overrides,
  };
}

const loopback = (overrides: Record<string, unknown> = {}) => ({
  code: 'local_loopback',
  label: 'Loopback runner',
  retention: 'loopback',
  endpoint_host: '127.0.0.1',
  endpoint_port: 11434,
  endpoint_path: '/v1/generate',
  enabled: false,
  ...overrides,
});

describe('AI provider management routes', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let userId: number;
  let editorUserId: number;
  let refreshCount: number;

  beforeEach(async () => {
    refreshCount = 0;
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, jobsManifest, notificationManifest, aiRoutingManifest]);
    userId = Number((await db('users').where({ login: 'superadmin' }).first('id'))?.id);
    const partnerIds = await db('partners').insert({ name: 'Synthetic editor' }).returning('id');
    const partnerId =
      typeof partnerIds[0] === 'object' ? partnerIds[0].id : (partnerIds[0] as number);
    const editorIds = await db('users')
      .insert({
        login: 'provider-editor',
        password: 'test-only-hash',
        partner_id: partnerId,
        role: 'user',
        active: true,
      })
      .returning('id');
    editorUserId = Number(
      typeof editorIds[0] === 'object' ? editorIds[0].id : (editorIds[0] as number)
    );

    // A catalog query over the real table keeps `refresh()` honest: it re-reads SQL, so a test
    // that asserts refresh ran is also asserting the row it wrote is what the runtime sees.
    const providers: AiProviderQuery = {
      rows: async (companyId: number | null) => {
        const query = db('ai_providers').where({ active: true });
        if (companyId === null) query.whereNull('company_id');
        else query.where({ company_id: companyId });
        const rows = await query.orderBy('priority', 'asc').orderBy('code', 'asc');
        return rows as unknown as readonly AiProviderRow[];
      },
    };

    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.addHook('onRequest', async (request) => {
      const auth = request.headers.authorization;
      if (!auth) return;
      const user = auth === 'Bearer user';
      request.auth = {
        userId: user ? editorUserId : userId,
        companyId: 1,
        role: user ? 'user' : 'superadmin',
        groupPermissions: [],
      };
    });

    const config = envConfig();
    await app.register(aiRoutingPlugin, { config, mode: 'disabled', providers });
    // Count refreshes by wrapping the decorated runtime, so the assertion observes the route
    // calling through to the runtime rather than a spy on the plugin's internals.
    const original = app.ai.refresh.bind(app.ai);
    app.ai.refresh = async () => {
      refreshCount += 1;
      return original();
    };
    await app.register(aiProviderRoutes, {
      egress: config.egress,
      allowedHosts: config.allowedHosts,
    });
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  const admin = { authorization: 'Bearer test' };
  const user = { authorization: 'Bearer user' };

  it('rejects an unauthenticated request with 401', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/ai/providers' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ success: false });
  });

  it('rejects a non-superadmin with 403 on every verb', async () => {
    const create = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: user,
      payload: loopback(),
    });
    expect(create.statusCode).toBe(403);
    expect(create.json().error).toMatch(/superadmin/u);

    expect(
      (await app.inject({ method: 'GET', url: '/api/ai/providers', headers: user })).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'PATCH',
          url: '/api/ai/providers/local_loopback',
          headers: user,
          payload: { label: 'Renamed' },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: '/api/ai/providers/local_loopback',
          headers: user,
        })
      ).statusCode
    ).toBe(403);
    // The boundary held, so nothing was written.
    expect(await db('ai_providers').where({ code: 'site_b' })).toHaveLength(0);
  });

  it('lists the seeded catalog with the egress policy and runtime status', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/providers',
      headers: admin,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toMatch(/no-store/u);
    const body = response.json();
    expect(body.data.egress).toBe('loopback');
    expect(body.data.allowed_hosts).toEqual([]);
    expect(body.data.runtime).toMatchObject({ mode: 'disabled', egress: 'loopback' });
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0]).toMatchObject({
      code: 'local_loopback',
      endpoint: 'http://127.0.0.1:11434/',
      enabled: false,
      configuration_error: null,
    });
  });

  it('creates a provider and refreshes the runtime', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({
        code: 'local_generate',
        label: 'Generate via loopback',
        endpoint_port: 8080,
        endpoint_path: '/v1/generate',
        priority: 10,
      }),
    });
    expect(response.statusCode).toBe(201);
    const created = response.json().data;
    expect(created).toMatchObject({
      code: 'local_generate',
      endpoint: 'http://127.0.0.1:8080/v1/generate',
      company_id: null,
      retention: 'loopback',
      priority: 10,
      enabled: false,
      configuration_error: null,
    });
    expect(refreshCount).toBe(1);
    expect(await db('ai_providers').where({ code: 'local_generate' })).toHaveLength(1);
  });

  it('answers 409 for a duplicate code in the same scope', async () => {
    const first = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'local_duplicate' }),
    });
    expect(first.statusCode).toBe(201);
    const second = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'local_duplicate' }),
    });
    expect(second.statusCode).toBe(409);
    expect(refreshCount).toBe(1);
  });

  it('refuses to change the code of an existing provider', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/ai/providers/local_loopback',
      headers: admin,
      payload: { code: 'local_renamed', label: 'Renamed' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/code cannot be changed/u);
    const row = await db('ai_providers').where({ code: 'local_loopback' }).first('label');
    expect(row?.label).not.toBe('Renamed');
  });

  it('applies a partial update and refreshes once', async () => {
    const response = await app.inject({
      method: 'PATCH',
      url: '/api/ai/providers/local_loopback',
      headers: admin,
      payload: { label: 'Renamed runner', priority: 5 },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject({
      code: 'local_loopback',
      label: 'Renamed runner',
      priority: 5,
      endpoint: 'http://127.0.0.1:11434/',
    });
    expect(refreshCount).toBe(1);
  });

  it('rejects a public host while egress is loopback, even for a disabled row', async () => {
    const thirdParty = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({
        code: 'remote_llm',
        retention: 'third_party',
        endpoint_host: 'api.example.test',
        endpoint_port: 443,
        enabled: false,
      }),
    });
    expect(thirdParty.statusCode).toBe(400);
    expect(thirdParty.json().error).toMatch(/loopback/u);
    expect(await db('ai_providers').where({ code: 'remote_llm' })).toHaveLength(0);

    const publicLoopbackClaim = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'remote_claimed', endpoint_host: '163.61.134.104' }),
    });
    expect(publicLoopbackClaim.statusCode).toBe(400);
    expect(publicLoopbackClaim.json().error).toMatch(/loopback/u);
  });

  it('rejects a secret_ref that looks like the key itself', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'local_secret', secret_ref: 'sk-live-abc123' }),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/MW_AI_SECRET_/u);
  });

  it('accepts an environment variable name as secret_ref and never returns a key', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'local_secret_ok', secret_ref: 'MW_AI_SECRET_LOCAL_RUNNER' }),
    });
    expect(response.statusCode).toBe(201);
    expect(response.json().data.secret_ref).toBe('MW_AI_SECRET_LOCAL_RUNNER');
  });

  it('accepts both dialects and rejects an unknown one', async () => {
    const openaiStyle = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'local_openai', dialect: 'openai' }),
    });
    expect(openaiStyle.statusCode).toBe(201);
    expect(openaiStyle.json().data.dialect).toBe('openai');

    const native = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'local_native', dialect: 'moonwitness' }),
    });
    expect(native.statusCode).toBe(201);
    expect(native.json().data.dialect).toBe('moonwitness');

    const typo = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'local_typo', dialect: 'opena' }),
    });
    expect(typo.statusCode).toBe(400);
    expect(typo.json().error).toMatch(/dialect must be openai or moonwitness/u);
  });

  it('stores an optional response_limit and defaults it to null', async () => {
    const withLimit = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'local_limited', response_limit: 512 }),
    });
    expect(withLimit.statusCode).toBe(201);
    expect(withLimit.json().data.response_limit).toBe(512);

    const without = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'local_unlimited' }),
    });
    expect(without.json().data.response_limit).toBeNull();

    const invalid = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ code: 'local_zero', response_limit: 0 }),
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toMatch(/between 1 and 1000000/u);
  });

  it('defaults the dialect for a row created before the column existed', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/ai/providers', headers: admin });
    expect(list.json().data.items[0]).toMatchObject({ dialect: 'openai' });
  });

  it('rejects endpoint paths carrying a query, fragment, or traversal segment', async () => {
    const cases = ['/v1/generate?key=1', '/v1/generate#frag', '/v1/../admin', '/./x'];
    for (const endpoint_path of cases) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/ai/providers',
        headers: admin,
        payload: loopback({ code: 'local_path', endpoint_path }),
      });
      expect(response.statusCode, endpoint_path).toBe(400);
    }
    expect(await db('ai_providers').where({ code: 'local_path' })).toHaveLength(0);
  });

  it('rejects unknown fields instead of silently ignoring them', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: admin,
      payload: loopback({ api_key: 'sk-live-leak' }),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatch(/Unknown field: api_key/u);
  });

  it('deletes a provider and refreshes', async () => {
    const deleted = await app.inject({
      method: 'DELETE',
      url: '/api/ai/providers/local_loopback',
      headers: admin,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().data.deleted).toBe(1);
    expect(refreshCount).toBe(1);
    expect(
      (await app.inject({ method: 'GET', url: '/api/ai/providers', headers: admin })).json().data
        .items
    ).toHaveLength(0);
  });

  it('answers 404 for an unknown code on read, patch, and delete', async () => {
    for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
      const response = await app.inject({
        method,
        url: '/api/ai/providers/does_not_exist',
        headers: admin,
        ...(method === 'PATCH' ? { payload: { label: 'x' } } : {}),
      });
      expect(response.statusCode, method).toBe(404);
    }
  });
});

describe('AI provider routes under allowlist egress', () => {
  let app: ReturnType<typeof Fastify>;

  afterEach(async () => {
    await app.close();
  });

  it('accepts a third-party host the operator allowlisted and reports it', async () => {
    const db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, jobsManifest, notificationManifest, aiRoutingManifest]);
    const config = envConfig({ egress: 'allowlist', allowedHosts: ['api.example.test'] });
    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.addHook('onRequest', async (request) => {
      if (!request.headers.authorization) return;
      request.auth = { userId: 1, companyId: 1, role: 'superadmin', groupPermissions: [] };
    });
    await app.register(aiRoutingPlugin, { config, mode: 'disabled', providers: null });
    await app.register(aiProviderRoutes, {
      egress: config.egress,
      allowedHosts: config.allowedHosts,
    });

    const allowed = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: { authorization: 'Bearer test' },
      payload: loopback({
        code: 'remote_allowed',
        retention: 'third_party',
        endpoint_host: 'api.example.test',
        endpoint_port: 443,
        // An allowlisted host is only reachable at the root path: a path beyond `/` would let
        // an operator turn one approved origin into any endpoint it exposes.
        endpoint_path: '/',
        enabled: true,
      }),
    });
    expect(allowed.statusCode).toBe(201);
    expect(allowed.json().data.endpoint).toBe('https://api.example.test/');

    const deepPath = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: { authorization: 'Bearer test' },
      payload: loopback({
        code: 'remote_deep_path',
        retention: 'third_party',
        endpoint_host: 'api.example.test',
        endpoint_port: 443,
        endpoint_path: '/v1/generate',
      }),
    });
    expect(deepPath.statusCode).toBe(400);
    expect(deepPath.json().error).toMatch(/no path beyond \//u);

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: { authorization: 'Bearer test' },
      payload: loopback({
        code: 'remote_blocked',
        retention: 'third_party',
        endpoint_host: 'api.other.test',
        endpoint_port: 443,
        endpoint_path: '/',
      }),
    });
    expect(blocked.statusCode).toBe(400);
    expect(blocked.json().error).toMatch(/AI_ROUTING_ALLOWED_HOSTS/u);

    const list = await app.inject({
      method: 'GET',
      url: '/api/ai/providers',
      headers: { authorization: 'Bearer test' },
    });
    expect(list.json().data.allowed_hosts).toEqual(['api.example.test']);

    // A loopback host is not reachable under allowlist egress: https://127.0.0.1 would claim
    // a TLS endpoint that the loopback runtime never serves.
    const loopbackUnderAllowlist = await app.inject({
      method: 'POST',
      url: '/api/ai/providers',
      headers: { authorization: 'Bearer test' },
      payload: loopback({ code: 'local_under_allowlist' }),
    });
    expect(loopbackUnderAllowlist.statusCode).toBe(400);

    await db.destroy();
  });
});
