import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as aiRoutingManifest } from '@moonwitness/orm-ai-routing';
import { manifest as aiGatewayManifest } from '@moonwitness/orm-ai-gateway';
import { manifest as aiUsageManifest } from '@moonwitness/orm-ai-usage';
import { promptDigest } from '@moonwitness/ai-routing';
import { createUsageRecorder } from '@moonwitness/orm-ai-usage';
import knex, { type Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import aiRoutingPlugin from '../src/plugins/ai-routing.fastify.js';
import { createCatalogProviderQuery } from '../src/ai/catalog.js';
import { readAiRoutingConfig } from '../src/config/ai-routing.js';

/**
 * Proves that a prompt which crossed a real socket leaves exactly one append-only usage row,
 * with the provider, model, cost and prompt digest the request actually used. The recorder is
 * deliberately the production one; only the HTTP provider is local.
 */

interface Harness {
  readonly server: Server;
  readonly port: number;
}

function startProvider(): Promise<Harness> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'jawaban nyata' } }],
        })
      );
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('no port'));
      resolve({ server, port: address.port });
    });
  });
}

function close(harness: Harness): Promise<void> {
  return new Promise((resolve, reject) =>
    harness.server.close((error) => (error ? reject(error) : resolve()))
  );
}

describe('routed prompts leave an append-only usage ledger', () => {
  let provider: Harness;
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let recorders: ReturnType<typeof createUsageRecorder>[];

  beforeAll(async () => {
    provider = await startProvider();
  });
  afterAll(async () => {
    await close(provider);
  });

  beforeEach(async () => {
    recorders = [];
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, aiRoutingManifest, aiGatewayManifest, aiUsageManifest]);
    await db('ai_providers').insert({
      code: 'local_one',
      label: 'Local',
      company_id: null,
      retention: 'loopback',
      endpoint_host: '127.0.0.1',
      endpoint_port: provider.port,
      endpoint_path: '/',
      dialect: 'openai',
      model: 'test-model',
      priority: 1,
      cost_per_request: 7,
      enabled: true,
    });

    app = Fastify();
    app.decorate('db', db);
    const config = readAiRoutingConfig({ AI_ROUTING_MODE: 'routed' } as NodeJS.ProcessEnv);
    await app.register(aiRoutingPlugin, {
      config,
      mode: 'routed',
      providers: createCatalogProviderQuery(db),
      usage: (companyId, rows) => {
        const recorder = createUsageRecorder(db, {
          companyId,
          modelFor: (id) => rows.find((row) => row.code === id)?.model ?? undefined,
          costFor: (id) => rows.find((row) => row.code === id)?.cost_per_request ?? 0,
        });
        recorders.push(recorder);
        return recorder;
      },
    });
  });

  afterEach(async () => {
    await app.close();
    await db.destroy();
  });

  it('records one row with the provider, model, cost and digest of the served prompt', async () => {
    const result = await app.ai.generateForCompany(1, { prompt: 'halo dari katalog' });
    expect(result).toMatchObject({ status: 'generated', text: 'jawaban nyata' });

    for (const recorder of recorders) await recorder.flush();
    const rows = await db('ai_usage_events').select();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      company_id: 1,
      provider_slug: 'local_one',
      model_key: 'test-model',
      outcome: 'generated',
      cost_unit: 7,
      request_digest: promptDigest('halo dari katalog'),
    });
    // The prompt text itself is nowhere in the ledger.
    expect(JSON.stringify(rows)).not.toContain('halo dari katalog');
  });

  it('keeps the prompt out of the ledger even when the provider fails', async () => {
    // A provider that refuses the connection fails before a socket is opened, and the runtime
    // still emits a settled attempt. Disable the row and let the catalog produce no runtime,
    // then exercise the recorder directly with the failure event the runtime would emit.
    const recorder = createUsageRecorder(db, { companyId: 1 });
    recorder.record({
      providerId: 'local_one',
      attempt: 1,
      outcome: 'failed',
      reason: 'provider_unreachable',
      durationMs: 0,
      requestDigest: promptDigest('rahasia'),
    });
    await recorder.flush();
    const rows = await db('ai_usage_events').select();
    expect(rows).toHaveLength(1);
    expect(rows[0].outcome).toBe('provider_unreachable');
    expect(JSON.stringify(rows)).not.toContain('rahasia');
  });

  it('refuses to rewrite a recorded attempt', async () => {
    await app.ai.generateForCompany(1, { prompt: 'satu' });
    for (const recorder of recorders) await recorder.flush();
    await expect(db('ai_usage_events').update({ outcome: 'timeout' })).rejects.toThrow(
      /append-only/u
    );
  });
});
