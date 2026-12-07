import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { AiProvider, manifest as routingManifest } from '@moonwitness/orm-ai-routing';
import {
  AiModelPrice,
  AiGatewaySetting,
  setLimit,
  manifest as gatewayManifest,
} from '@moonwitness/orm-ai-gateway';
import gatewayAuthPlugin from '../src/plugins/gateway-auth.plugin.js';
import aiRoutingPlugin from '../src/plugins/ai-routing.fastify.js';
import { gatewayChatRoutes } from '../src/routes/gateway-chat.routes.js';
import { issueGatewayKey } from '../src/ai/gateway-keys.js';
import { createRouteEventLogger } from '../src/ai/gateway-observability.js';
import type { AiRoutingEnvConfig } from '../src/config/ai-routing.js';

const config: AiRoutingEnvConfig = {
  source: 'catalog',
  egress: 'allowlist',
  allowedHosts: ['provider.test'],
  strategy: 'priority',
  timeoutMs: 2_000,
  maxAttempts: 1,
};

describe('opt-in routing request logs', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, routingManifest, gatewayManifest]);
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
      requestLogs: (companyId) => createRouteEventLogger(db, companyId),
      fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
    });
    await app.register(gatewayChatRoutes, { config, providers: undefined });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
    await db.destroy();
  });

  async function chat(): Promise<number> {
    const { issued } = await issueGatewayKey(
      db,
      { companyId, userId: 1 },
      { name: 'Observability test' }
    );
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${issued.key}` },
      payload: { model: 'alpha', messages: [{ role: 'user', content: 'halo' }] },
    });
    return response.statusCode;
  }

  async function waitForRows(count: number): Promise<Record<string, unknown>[]> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const rows = await db('ai_request_logs').select('*');
      if (rows.length >= count) return rows;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return db('ai_request_logs').select('*');
  }

  it('writes no routing metadata while the tenant has not opted in', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { role: 'assistant', content: 'Halo' } }],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
      }))
    );

    expect(await chat()).toBe(200);
    expect(await waitForRows(0)).toHaveLength(0);
  });

  it('writes one metadata row per attempt after the tenant opts in', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { role: 'assistant', content: 'Halo' } }],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
      }))
    );
    await AiGatewaySetting.query(db).insertAndFetch({
      company_id: companyId,
      request_logs_enabled: true,
      retention_days: 30,
    });

    expect(await chat()).toBe(200);
    const rows = await waitForRows(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      company_id: companyId,
      provider_code: 'alpha',
      attempt: 1,
      outcome: 'generated',
      latency_ms: expect.any(Number),
    });
    expect(String(rows[0]?.request_digest)).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('records the failure class without storing the prompt', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }))
    );
    await AiGatewaySetting.query(db).insertAndFetch({
      company_id: companyId,
      request_logs_enabled: true,
      retention_days: 30,
    });

    expect(await chat()).toBe(502);
    const rows = await waitForRows(1);
    expect(rows[0]).toMatchObject({
      outcome: 'failed',
      error_class: 'provider_unreachable',
    });
    expect(JSON.stringify(rows[0])).not.toContain('halo');
  });
});
