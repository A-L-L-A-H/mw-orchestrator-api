import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { aiGatewayKeyRoutes } from '../src/routes/ai-gateway-key.routes.js';
import { verifyGatewayKey } from '../src/ai/gateway-keys.js';

describe('gateway key administration routes', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;
  let otherCompanyId: number;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, gatewayManifest]);
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);
    otherCompanyId = Number((await Company.query(db).insertAndFetch({ name: 'Globex' })).id);

    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.addHook('onRequest', async (request) => {
      const header = request.headers['x-company'];
      const raw = Array.isArray(header) ? header[0] : header;
      if (raw === undefined) return;
      request.auth = {
        userId: 11,
        companyId: Number(raw),
        role: 'superadmin',
        groupPermissions: [],
      };
    });
    await app.register(aiGatewayKeyRoutes);
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  // Functions, not constants: the ids are assigned in beforeEach, so a module-scope object would
  // capture 0 and every request would land on a company that does not exist.
  const mine = () => ({ 'x-company': String(companyId) });
  const theirs = () => ({ 'x-company': String(otherCompanyId) });

  async function create(headers: Record<string, string>, body: Record<string, unknown> = {}) {
    return app.inject({
      method: 'POST',
      url: '/api/ai/gateway/keys',
      headers,
      payload: { name: 'Production', ...body },
    });
  }

  it('requires authentication and a company context', async () => {
    const anonymous = await app.inject({ method: 'GET', url: '/api/ai/gateway/keys' });
    expect(anonymous.statusCode).toBe(401);

    const createAnonymous = await app.inject({
      method: 'POST',
      url: '/api/ai/gateway/keys',
      payload: { name: 'x' },
    });
    expect(createAnonymous.statusCode).toBe(401);
  });

  it('creates a key and returns the raw value exactly once', async () => {
    const created = await create(mine(), { scopes: ['openai'], rate_limit_rpm: 60 });
    expect(created.statusCode).toBe(201);
    const data = created.json().data as Record<string, unknown>;

    expect(data.key).toMatch(/^mw_live_/u);
    expect(data.prefix).toBe(String(data.key).slice(0, 12));
    expect(data.scopes).toEqual(['openai']);
    expect(data.rate_limit_rpm).toBe(60);
    expect(data).not.toHaveProperty('hash');

    // The raw value works against the verifier, so the route and the runtime agree.
    const verified = await verifyGatewayKey(db, String(data.key));
    expect(verified).toMatchObject({ companyId, scopes: ['openai'] });

    // Listing never returns the secret or the hash.
    const list = await app.inject({ method: 'GET', url: '/api/ai/gateway/keys', headers: mine() });
    expect(list.statusCode).toBe(200);
    const items = list.json().data as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]).not.toHaveProperty('key');
    expect(items[0]).not.toHaveProperty('hash');
    expect(items[0]?.prefix).toBe(data.prefix);
  });

  it('rejects malformed creation input', async () => {
    for (const payload of [
      {},
      { name: '' },
      { name: 'x'.repeat(81) },
      { name: 'ok', scopes: 'openai' },
      { name: 'ok', scopes: ['Not A Code'] },
      { name: 'ok', expires_at: 'soon' },
      { name: 'ok', rate_limit_rpm: 0 },
      { name: 'ok', concurrency_limit: -2 },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/ai/gateway/keys',
        headers: mine(),
        payload,
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it('normalises an expiry to ISO-8601 UTC', async () => {
    const created = await create(mine(), { expires_at: '2030-05-01T10:00:00+07:00' });
    expect(created.statusCode).toBe(201);
    expect(created.json().data.expires_at).toBe('2030-05-01T03:00:00.000Z');
  });

  it('revokes a key so it stops verifying', async () => {
    const created = await create(mine());
    const { id, key } = created.json().data as { id: number; key: string };

    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/ai/gateway/keys/${id}`,
      headers: mine(),
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json()).toMatchObject({ success: true, data: { id, revoked: true } });

    expect(await verifyGatewayKey(db, key)).toBeNull();
    const row = await db('ai_api_keys').where({ id }).first();
    expect(row.revoked_at).toBeTruthy();
    // Revocation is not deletion: the row and its hash remain for audit.
    expect(row.hash).toBeTruthy();
  });

  it('cannot revoke another company’s key', async () => {
    const created = await create(mine());
    const { id } = created.json().data as { id: number };

    const attempt = await app.inject({
      method: 'DELETE',
      url: `/api/ai/gateway/keys/${id}`,
      headers: theirs(),
    });
    expect(attempt.statusCode).toBe(404);

    const row = await db('ai_api_keys').where({ id }).first();
    expect(row.revoked_at).toBeNull();
  });

  it('scopes the list to the caller’s company', async () => {
    await create(mine(), { name: 'Mine' });
    await create(theirs(), { name: 'Theirs' });

    const list = await app.inject({ method: 'GET', url: '/api/ai/gateway/keys', headers: mine() });
    const items = list.json().data as { name: string }[];
    expect(items.map((item) => item.name)).toEqual(['Mine']);
  });
});
