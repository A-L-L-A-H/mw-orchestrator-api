import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';

/**
 * The route unit tests register each gateway plugin by hand. Without this suite the production
 * app could lose every /v1 route and all 66 gateway tests would still pass, which is exactly the
 * gap that existed after P0. Assert against the assembled app, not against a test fixture.
 */
describe('production gateway route registration', () => {
  let db: Knex;
  let app: FastifyInstance;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    app = await buildApp({
      db,
      jwtSecret: 'test-secret-test-secret-test-secret-123',
      aiRoutingProviders: null,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('registers the public and billing routes on the assembled app', () => {
    expect(app.hasRoute({ method: 'GET', url: '/v1/models' })).toBe(true);
    expect(app.hasRoute({ method: 'POST', url: '/v1/chat/completions' })).toBe(true);
    expect(app.hasRoute({ method: 'GET', url: '/v1/usage' })).toBe(true);
    expect(app.hasRoute({ method: 'GET', url: '/api/ai/gateway/usage/export.csv' })).toBe(true);
  });

  it.each([
    ['GET', '/v1/models'],
    ['POST', '/v1/chat/completions'],
    ['GET', '/v1/usage'],
  ])('lets %s %s reach gateway key auth instead of the JWT guard', async (method, url) => {
    const response = await app.inject({
      method: method as 'GET' | 'POST',
      url,
      ...(method === 'POST' ? { payload: { model: 'alpha', messages: [] } } : {}),
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toContain('moonwitness-gateway');
  });
});
