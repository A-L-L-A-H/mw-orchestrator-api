import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import gatewayAuthPlugin, { requireGatewayKey } from '../src/plugins/gateway-auth.plugin.js';
import { issueGatewayKey, revokeGatewayKey } from '../src/ai/gateway-keys.js';

describe('gateway auth plugin', () => {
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
    app.decorate('db', db);
    await app.register(gatewayAuthPlugin);
    // A probe route that reports what the guard resolved. Kept inside the test so the plugin
    // itself registers no routes: a guard that ships an endpoint is a guard that can be called.
    app.get('/v1/probe', async (request, reply) => {
      const key = await requireGatewayKey(request, reply);
      if (!key) return reply;
      return reply.send({ key });
    });
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  async function key(
    overrides: { expiresAt?: string; scopes?: string[]; rateLimitRpm?: number } = {}
  ) {
    const { issued, id } = await issueGatewayKey(
      db,
      { companyId, userId: 1 },
      { name: 'Test', ...overrides }
    );
    return { raw: issued.key, id };
  }

  it('rejects a request with no Authorization header', async () => {
    const response = await app.inject({ method: 'GET', url: '/v1/probe' });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toContain('Bearer');
    expect(response.json()).toMatchObject({ error: { code: 'invalid_api_key' } });
  });

  it('rejects a malformed Authorization header', async () => {
    for (const authorization of [
      'Basic abc',
      'Bearer',
      'Bearer  ',
      'token mw_live_x',
      'mw_live_x',
    ]) {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/probe',
        headers: { authorization },
      });
      expect(response.statusCode, authorization).toBe(401);
    }
  });

  it('rejects an unknown key', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/v1/probe',
      headers: { authorization: 'Bearer mw_live_doesnotexist0000000000000000000000000000' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('rejects a revoked key', async () => {
    const { raw, id } = await key();
    await revokeGatewayKey(db, companyId, id);
    const response = await app.inject({
      method: 'GET',
      url: '/v1/probe',
      headers: { authorization: `Bearer ${raw}` },
    });
    expect(response.statusCode).toBe(401);
  });

  it('rejects an expired key', async () => {
    const { raw } = await key({ expiresAt: '2020-01-01T00:00:00.000Z' });
    const response = await app.inject({
      method: 'GET',
      url: '/v1/probe',
      headers: { authorization: `Bearer ${raw}` },
    });
    expect(response.statusCode).toBe(401);
  });

  it('accepts a live key and reports the company and scopes', async () => {
    const { raw, id } = await key({ scopes: ['openai'] });
    const response = await app.inject({
      method: 'GET',
      url: '/v1/probe',
      headers: { authorization: `Bearer ${raw}` },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().key).toEqual({
      keyId: id,
      companyId,
      scopes: ['openai'],
      rateLimitRpm: null,
      concurrencyLimit: null,
    });
  });

  it('accepts a lower-case bearer scheme', async () => {
    const { raw } = await key();
    const response = await app.inject({
      method: 'GET',
      url: '/v1/probe',
      headers: { authorization: `bearer ${raw}` },
    });
    expect(response.statusCode).toBe(200);
  });

  it('rejects requests over the key RPM ceiling with Retry-After and limit headers', async () => {
    const { raw } = await key({ rateLimitRpm: 2 });
    const probe = () =>
      app.inject({
        method: 'GET',
        url: '/v1/probe',
        headers: { authorization: `Bearer ${raw}` },
      });

    expect((await probe()).statusCode).toBe(200);
    const second = await probe();
    expect(second.statusCode).toBe(200);
    expect(second.headers['x-ratelimit-limit']).toBe('2');
    expect(second.headers['x-ratelimit-remaining']).toBe('0');
    expect(second.headers['x-ratelimit-reset']).toMatch(/^\d+$/u);

    const third = await probe();
    expect(third.statusCode).toBe(429);
    expect(third.json()).toMatchObject({ error: { code: 'rate_limit_exceeded' } });
    expect(Number(third.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });

  it('leaves keys without a rate limit untouched', async () => {
    const { raw } = await key();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      statuses.push(
        (
          await app.inject({
            method: 'GET',
            url: '/v1/probe',
            headers: { authorization: `Bearer ${raw}` },
          })
        ).statusCode
      );
    }
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
  });

  it('registers no route of its own', async () => {
    // A second instance carrying only the plugin must expose nothing: a guard that ships an
    // endpoint is a guard that can be called without one.
    const bare = Fastify();
    bare.decorate('db', db);
    await bare.register(gatewayAuthPlugin);
    await bare.ready();
    expect(bare.printRoutes().trim()).toBe('(empty tree)');
    await bare.close();

    // And the probe above is the only /v1 route the test instance knows about.
    expect(app.printRoutes()).toContain('probe');
  });
});
