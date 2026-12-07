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

const config: AiRoutingEnvConfig = {
  source: 'catalog',
  egress: 'allowlist',
  allowedHosts: ['provider.test'],
  strategy: 'priority',
  timeoutMs: 2_000,
  maxAttempts: 1,
};

describe('POST /v1/chat/completions', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;
  let fetchMock: ReturnType<typeof vi.fn>;

  async function provider(code = 'alpha', overrides: Record<string, unknown> = {}) {
    return AiProvider.query(db).insertAndFetch({
      code,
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
      ...overrides,
    });
  }

  async function key(scopes?: string[]) {
    const { issued } = await issueGatewayKey(
      db,
      { companyId, userId: 1 },
      { name: 'Client', scopes }
    );
    return issued.key;
  }

  function chat(raw: string, body: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${raw}` },
      payload: body,
    });
  }

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, routingManifest, gatewayManifest, usageManifest]);
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);

    fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        object: 'chat.completion',
        choices: [{ message: { role: 'assistant', content: 'Halo dari provider' } }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }),
    }));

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
    await app.close();
    await db.destroy();
  });

  it('rejects a request without a key', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: { model: 'alpha', messages: [{ role: 'user', content: 'halo' }] },
    });
    expect(response.statusCode).toBe(401);
  });

  it('returns provider text and copies the usage block', async () => {
    // The route builds its own runtime; control the global fetch that the runtime uses.
    vi.stubGlobal('fetch', fetchMock);
    await provider();
    await AiModelPrice.query(db).insertAndFetch({
      provider_code: 'alpha',
      model: 'upstream-model',
      input_micros_per_1k: 1_000,
      output_micros_per_1k: 2_000,
      markup_bps: 0,
      effective_from: '2020-01-01T00:00:00.000Z',
    });
    await setLimit(db, { companyId }, 1_000_000);
    const raw = await key();

    const response = await chat(raw, {
      model: 'alpha',
      messages: [{ role: 'user', content: 'halo' }],
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.object).toBe('chat.completion');
    expect(body.id).toMatch(/^chatcmpl-/u);
    expect(body.model).toBe('alpha');
    expect(body.choices[0].message.content).toBe('Halo dari provider');
    expect(body.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
    expect(response.headers['x-mw-provider']).toBe('alpha');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('streams SSE frames with proxy-safe headers and a DONE sentinel', async () => {
    const encoder = new TextEncoder();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        body: {
          getReader() {
            const chunks = [
              'data: {"choices":[{"delta":{"content":"Halo"}}]}\n\n',
              'data: {"choices":[{"delta":{"content":" dunia"}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
              'data: [DONE]\n\n',
            ];
            let index = 0;
            return {
              async read() {
                if (index >= chunks.length) return { done: true, value: undefined };
                return { done: false, value: encoder.encode(chunks[index++] as string) };
              },
            };
          },
        },
      }))
    );
    await provider();
    await AiModelPrice.query(db).insertAndFetch({
      provider_code: 'alpha',
      model: 'upstream-model',
      input_micros_per_1k: 1_000,
      output_micros_per_1k: 2_000,
      markup_bps: 0,
      effective_from: '2020-01-01T00:00:00.000Z',
    });
    await setLimit(db, { companyId }, 1_000_000);
    const raw = await key();

    const response = await chat(raw, {
      model: 'alpha',
      messages: [{ role: 'user', content: 'halo' }],
      stream: true,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-accel-buffering']).toBe('no');
    expect(response.headers['x-mw-provider']).toBe('alpha');
    const body = String(response.body ?? '');
    expect(body).toContain('"content":"Halo"');
    expect(body).toContain('"content":" dunia"');
    expect(body).toContain('data: {"object":"usage"');
    expect(body.trimEnd()).toMatch(/data: \[DONE\]$/u);
    vi.unstubAllGlobals();
  });

  it('rejects an unknown or disabled model with 400', async () => {
    await provider();
    await provider('hidden', { enabled: false, endpoint_host: 'other.test' });
    const raw = await key();

    const unknown = await chat(raw, {
      model: 'does_not_exist',
      messages: [{ role: 'user', content: 'halo' }],
    });
    expect(unknown.statusCode).toBe(400);

    const disabled = await chat(raw, {
      model: 'hidden',
      messages: [{ role: 'user', content: 'halo' }],
    });
    expect(disabled.statusCode).toBe(400);
  });

  it('rejects a model outside the key scopes', async () => {
    await provider();
    const raw = await key(['beta']);
    const response = await chat(raw, {
      model: 'alpha',
      messages: [{ role: 'user', content: 'halo' }],
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe('model is not allowed for this key');
  });

  it('validates request shape', async () => {
    await provider();
    const raw = await key();
    for (const body of [
      {},
      { model: 'BAD', messages: [{ role: 'user', content: 'x' }] },
      { model: 'alpha' },
      { model: 'alpha', messages: [] },
      { model: 'alpha', messages: [{ role: 'system', content: 'x' }] },
    ]) {
      const response = await chat(raw, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
    }
  });

  it('maps an upstream failure to the status from gateway-errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }))
    );
    await provider();
    await AiModelPrice.query(db).insertAndFetch({
      provider_code: 'alpha',
      model: 'upstream-model',
      input_micros_per_1k: 1_000,
      output_micros_per_1k: 2_000,
      markup_bps: 0,
      effective_from: '2020-01-01T00:00:00.000Z',
    });
    await setLimit(db, { companyId }, 1_000_000);
    const raw = await key();

    const response = await chat(raw, {
      model: 'alpha',
      messages: [{ role: 'user', content: 'halo' }],
    });
    expect(response.statusCode).toBe(502);
    expect(response.json().error.code).toBe('upstream_error');
    vi.unstubAllGlobals();
  });

  it('adds X-MW-Cost-Micros and settles the quota with the reported usage', async () => {
    vi.stubGlobal('fetch', fetchMock);
    await provider();
    await AiModelPrice.query(db).insertAndFetch({
      provider_code: 'alpha',
      model: 'upstream-model',
      input_micros_per_1k: 1_000,
      output_micros_per_1k: 2_000,
      markup_bps: 0,
      effective_from: '2020-01-01T00:00:00.000Z',
    });
    await setLimit(db, { companyId }, 1_000_000);
    const raw = await key();

    const response = await chat(raw, {
      model: 'alpha',
      messages: [{ role: 'user', content: 'halo' }],
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-mw-cost-micros']).toBe('25'); // 11*1000/1000 + 7*2000/1000

    const row = await db('ai_quota_periods').where({ company_id: companyId }).first();
    expect(row).toMatchObject({ used_micros: 25, reserved_micros: 0 });
    vi.unstubAllGlobals();
  });

  it('refuses the call before dispatch when the quota is exhausted', async () => {
    const blockedFetch = vi.fn(async () => {
      throw new Error('provider must not be called');
    });
    vi.stubGlobal('fetch', blockedFetch);
    await provider();
    await AiModelPrice.query(db).insertAndFetch({
      provider_code: 'alpha',
      model: 'upstream-model',
      input_micros_per_1k: 1_000,
      output_micros_per_1k: 2_000,
      markup_bps: 0,
      effective_from: '2020-01-01T00:00:00.000Z',
    });
    await setLimit(db, { companyId }, 1);
    const raw = await key();

    const response = await chat(raw, {
      model: 'alpha',
      messages: [{ role: 'user', content: 'halo' }],
    });
    expect(response.statusCode).toBe(402);
    expect(response.json().error.code).toBe('quota_exceeded');
    expect(blockedFetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('fails closed with 400 pricing_unavailable when no price is configured and records usage event', async () => {
    const blockedFetch = vi.fn(async () => {
      throw new Error('provider must not be called');
    });
    vi.stubGlobal('fetch', blockedFetch);
    await provider(); // provider exists but NO AiModelPrice inserted
    await setLimit(db, { companyId }, 1_000_000);
    const raw = await key();

    const response = await chat(raw, {
      model: 'alpha',
      messages: [{ role: 'user', content: 'halo' }],
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('pricing_unavailable');
    expect(blockedFetch).not.toHaveBeenCalled();

    const usageEvent = await db('ai_usage_events').where({ company_id: companyId }).first();
    expect(usageEvent).toBeDefined();
    expect(usageEvent.outcome).toBe('pricing_unavailable');
    expect(usageEvent.cost_micros).toBe(0);
    vi.unstubAllGlobals();
  });
});
