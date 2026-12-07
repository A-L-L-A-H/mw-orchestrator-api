import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { AiProvider, manifest as routingManifest } from '@moonwitness/orm-ai-routing';
import { AiModelPrice, setLimit, manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { manifest as usageManifest } from '@moonwitness/orm-ai-usage';
import gatewayAuthPlugin from '../src/plugins/gateway-auth.plugin.js';
import aiRoutingPlugin from '../src/plugins/ai-routing.fastify.js';
import { gatewayChatRoutes } from '../src/routes/gateway-chat.routes.js';
import { issueGatewayKey } from '../src/ai/gateway-keys.js';
import type { AiRoutingEnvConfig } from '../src/config/ai-routing.js';

/**
 * The recorder unit tests write rows directly. This suite proves that a real gateway completion
 * is what writes them, because an invoice built from a ledger that requests never touch is not an
 * invoice.
 */
describe('gateway usage ledger from real completions', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;

  const config: AiRoutingEnvConfig = {
    source: 'catalog',
    egress: 'allowlist',
    allowedHosts: ['provider.test'],
    strategy: 'priority',
    timeoutMs: 2_000,
    maxAttempts: 1,
  };

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, routingManifest, gatewayManifest, usageManifest]);
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);
    await AiProvider.query(db).insertAndFetch({
      code: 'alpha',
      label: 'Alpha',
      retention: 'third_party',
      endpoint_host: 'provider.test',
      endpoint_port: 443,
      endpoint_path: '/',
      dialect: 'openai',
      model: 'upstream-model',
      priority: 100,
      cost_per_request: 0,
      enabled: true,
    });
    await AiModelPrice.query(db).insertAndFetch({
      provider_code: 'alpha',
      model: 'upstream-model',
      input_micros_per_1k: 1_000,
      output_micros_per_1k: 2_000,
      markup_bps: 0,
      effective_from: '2020-01-01T00:00:00.000Z',
    });
    await setLimit(db, { companyId }, 1_000_000);

    app = Fastify();
    app.decorate('db', db);
    await app.register(gatewayAuthPlugin);
    await app.register(aiRoutingPlugin, {
      config,
      mode: 'routed',
      fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
    });
    await app.register(gatewayChatRoutes, { config, providers: undefined });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
    await db.destroy();
  });

  async function rawKey(): Promise<string> {
    const { issued } = await issueGatewayKey(
      db,
      { companyId, userId: 1 },
      { name: 'Billing test' }
    );
    return issued.key;
  }

  it('writes one ledger row for a JSON completion with the reported tokens and cost', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          object: 'chat.completion',
          choices: [{ message: { role: 'assistant', content: 'Halo' } }],
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        }),
      }))
    );
    const key = await rawKey();

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${key}` },
      payload: { model: 'alpha', messages: [{ role: 'user', content: 'halo' }] },
    });

    expect(response.statusCode).toBe(200);
    const rows = await db('ai_usage_events').select('*');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      company_id: companyId,
      provider_slug: 'alpha',
      outcome: 'generated',
      prompt_tokens: 11,
      completion_tokens: 7,
      cost_micros: 25,
    });
    expect(rows[0]?.request_id).toBe(response.json().id);
    expect(rows[0]?.request_digest).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('writes one ledger row for an SSE completion', async () => {
    const encoder = new TextEncoder();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        body: {
          getReader() {
            const frames = [
              'data: {"choices":[{"delta":{"content":"Halo"}}]}\n\n',
              'data: {"choices":[{"delta":{"content":" dunia"}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
              'data: [DONE]\n\n',
            ];
            let index = 0;
            return {
              async read() {
                if (index >= frames.length) return { done: true, value: undefined };
                return { done: false, value: encoder.encode(frames[index++]) };
              },
              cancel() {
                return Promise.resolve();
              },
            };
          },
        },
      }))
    );
    const key = await rawKey();

    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${key}` },
      payload: { model: 'alpha', stream: true, messages: [{ role: 'user', content: 'halo' }] },
    });

    expect(response.statusCode).toBe(200);
    const rows = await db('ai_usage_events').select('*');
    expect(rows, response.payload).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider_slug: 'alpha',
      outcome: 'generated',
      prompt_tokens: 3,
      completion_tokens: 2,
      cost_micros: 7,
    });
  });
});
