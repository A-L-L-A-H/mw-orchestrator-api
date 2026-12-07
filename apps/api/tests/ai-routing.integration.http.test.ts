import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { jobsManifest } from '@moonwitness/jobs';
import { manifest as notificationManifest } from '@moonwitness/orm-notification';
import { manifest as aiRoutingManifest } from '@moonwitness/orm-ai-routing';
import knex, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import aiRoutingPlugin from '../src/plugins/ai-routing.fastify.js';
import { aiProviderRoutes } from '../src/routes/ai-provider.routes.js';
import { createCatalogProviderQuery } from '../src/ai/catalog.js';
import { readAiRoutingConfig } from '../src/config/ai-routing.js';
import Fastify from 'fastify';

/**
 * Proves the whole chain with nothing stubbed in the middle:
 *
 *   SQL row in `ai_providers`
 *     -> catalog query -> catalog row -> routing config -> provider config
 *     -> a real HTTP request over a real socket
 *     -> response parsed back into the contract
 *
 * The other suites each stop at one boundary and use a fake at the next. That leaves one
 * question they cannot answer: does a row an operator inserted actually reach a provider? These
 * tests answer only that, which is why they exist alongside the faster unit tests.
 */

interface Received {
  path: string;
  headers: NodeJS.Dict<string | string[]>;
  body: unknown;
}

function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      resolve(raw.length === 0 ? null : (JSON.parse(raw) as unknown));
    });
    request.on('error', reject);
  });
}

interface Harness {
  readonly server: Server;
  readonly received: Received[];
  readonly port: number;
}

function startProvider(
  handler: (received: Received) => { status: number; body: unknown }
): Promise<Harness> {
  const received: Received[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const entry: Received = {
        path: request.url ?? '',
        headers: request.headers,
        body: await readBody(request),
      };
      received.push(entry);
      const { status, body } = handler(entry);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    })();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      resolve({ server, received, port: address.port });
    });
  });
}

function close(harness: Harness): Promise<void> {
  return new Promise((resolve, reject) =>
    harness.server.close((error) => (error ? reject(error) : resolve()))
  );
}

describe('a catalog row reaches a real provider over a real socket', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let provider: Harness;
  let failing: Harness;

  const environment = { MW_AI_SECRET_TEST_ACCOUNT: 'sk-integration' };

  beforeAll(async () => {
    provider = await startProvider(({ path, headers, body }) => {
      if (path !== '/v1/chat/completions') return { status: 404, body: { error: 'wrong path' } };
      const record = body as { messages?: { content: string }[]; model?: string };
      return {
        status: 200,
        body: {
          choices: [
            {
              message: {
                role: 'assistant',
                content: `${record.model ?? '?'}:${record.messages?.[0]?.content ?? ''}:${
                  headers.authorization ?? 'anonymous'
                }`,
              },
            },
          ],
        },
      };
    });
    failing = await startProvider(() => ({ status: 503, body: { error: 'overloaded' } }));
  });

  afterAll(async () => {
    await Promise.all([close(provider), close(failing)]);
  });

  beforeEach(async () => {
    provider.received.length = 0;
    failing.received.length = 0;
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, jobsManifest, notificationManifest, aiRoutingManifest]);

    app = Fastify();
    app.decorateRequest('auth', null);
    app.decorate('db', db);
    app.addHook('onRequest', async (request) => {
      if (!request.headers.authorization) return;
      request.auth = { userId: 1, companyId: 1, role: 'superadmin', groupPermissions: [] };
    });
    const config = readAiRoutingConfig({ AI_ROUTING_MODE: 'routed' } as NodeJS.ProcessEnv);
    // The plugin is registered with the same option name `app.ts` passes, so this also proves the
    // new `aiRoutingEnvironment` seam is the one production uses rather than a parallel path.
    await app.register(aiRoutingPlugin, {
      config,
      mode: 'routed',
      providers: createCatalogProviderQuery(db),
      environment,
    });
    await app.register(aiProviderRoutes, {
      egress: config.egress,
      allowedHosts: config.allowedHosts,
    });
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  /** Inserts a row the way an operator would, then lets the runtime pick it up. */
  async function seedRow(values: Record<string, unknown>): Promise<void> {
    await db('ai_providers').insert({
      active: true,
      label: 'Integration provider',
      retention: 'loopback',
      endpoint_host: '127.0.0.1',
      endpoint_port: provider.port,
      endpoint_path: '/',
      dialect: 'openai',
      model: 'test-model',
      response_limit: null,
      priority: 10,
      cost_per_request: 0,
      secret_ref: null,
      enabled: true,
      review_notes: null,
      company_id: null,
      ...values,
    });
    await app.ai.refresh();
  }

  it('sends a prompt from a SQL row to the provider and returns its text', async () => {
    await seedRow({ code: 'integration_one', secret_ref: 'MW_AI_SECRET_TEST_ACCOUNT' });

    await expect(app.ai.generate({ prompt: 'halo dari katalog' })).resolves.toMatchObject({
      status: 'generated',
      text: 'test-model:halo dari katalog:Bearer sk-integration',
    });

    expect(provider.received).toHaveLength(1);
    expect(provider.received[0]?.path).toBe('/v1/chat/completions');
    expect(provider.received[0]?.body).toMatchObject({
      model: 'test-model',
      messages: [{ role: 'user', content: 'halo dari katalog' }],
    });
  });

  it('sends no Authorization header when the row names no secret_ref', async () => {
    await seedRow({ code: 'integration_anon' });
    const result = await app.ai.generate({ prompt: 'x' });
    expect(result.status).toBe('generated');
    expect(provider.received[0]?.headers.authorization).toBeUndefined();
  });

  it('reports the failure to an operator through the status endpoint', async () => {
    await seedRow({
      code: 'integration_failing',
      endpoint_port: failing.port,
      priority: 1,
    });
    await expect(app.ai.generate({ prompt: 'x' })).resolves.toEqual({
      status: 'unavailable',
      reason: 'provider_unreachable',
    });

    const response = await app.inject({
      method: 'GET',
      url: '/api/ai/providers',
      headers: { authorization: 'Bearer test' },
    });
    const body = response.json();
    expect(body.data.runtime.providerCount).toBe(1);
    // One provider configured means one real attempt, not `maxAttempts` attempts against the
    // same unreachable host: retrying a host that just failed only multiplies the wait.
    expect(body.data.runtime.providers[0]).toMatchObject({
      providerId: 'integration_failing',
      requests: 1,
      failures: 1,
    });
    // The credential value never appears in the management response.
    expect(response.body).not.toContain('sk-integration');
  });

  it('picks up an operator change without a restart', async () => {
    await seedRow({ code: 'integration_toggle', enabled: false });
    // Disabled rows build no runtime, so the call reports disabled until the row is enabled.
    await expect(app.ai.generate({ prompt: 'x' })).resolves.toEqual({ status: 'disabled' });

    await db('ai_providers').where({ code: 'integration_toggle' }).update({ enabled: true });
    await app.ai.refresh();

    await expect(app.ai.generate({ prompt: 'y' })).resolves.toMatchObject({
      status: 'generated',
    });
    expect(provider.received).toHaveLength(1);
  });
});
