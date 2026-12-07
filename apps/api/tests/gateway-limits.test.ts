import Fastify from 'fastify';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { AiProvider, manifest as routingManifest } from '@moonwitness/orm-ai-routing';
import { AiModelPrice, setLimit, manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import gatewayAuthPlugin from '../src/plugins/gateway-auth.plugin.js';
import aiRoutingPlugin from '../src/plugins/ai-routing.fastify.js';
import { gatewayChatRoutes } from '../src/routes/gateway-chat.routes.js';
import { issueGatewayKey } from '../src/ai/gateway-keys.js';
import type { AiRoutingEnvConfig } from '../src/config/ai-routing.js';

/** Captured before any test stubs the global; client calls must not hit the provider mock. */
const nativeFetch = globalThis.fetch;

const config: AiRoutingEnvConfig = {
  source: 'catalog',
  egress: 'allowlist',
  allowedHosts: ['provider.test'],
  strategy: 'priority',
  timeoutMs: 5_000,
  maxAttempts: 1,
};

/** Real sockets are used here because slot release is driven by the reply's finish/close events. */
describe('per-key concurrency limit', () => {
  let db: Knex;
  let app: ReturnType<typeof Fastify>;
  let companyId: number;
  let baseUrl: string;

  const okResponse = () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { role: 'assistant', content: 'Halo' } }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    }),
  });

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
      fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
    });
    await app.register(gatewayChatRoutes, { config, providers: undefined });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (typeof address !== 'object' || address === null) throw new Error('gateway did not bind');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
    await db.destroy();
  });

  async function issue(concurrencyLimit: number | null): Promise<string> {
    const { issued } = await issueGatewayKey(
      db,
      { companyId, userId: 1 },
      { name: 'Concurrency test', concurrencyLimit }
    );
    return issued.key;
  }

  function chat(raw: string, stream = false, signal?: AbortSignal): Promise<Response> {
    return nativeFetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${raw}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'alpha',
        ...(stream ? { stream: true } : {}),
        messages: [{ role: 'user', content: 'halo' }],
      }),
      ...(signal ? { signal } : {}),
    });
  }

  async function waitForFetch(mock: ReturnType<typeof vi.fn>): Promise<void> {
    for (let attempt = 0; attempt < 100 && mock.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(mock.mock.calls.length).toBe(1);
  }

  /** Waits until the in-flight concurrency slot is gone, bounding the wait. */
  async function waitForSlotRelease(keyId: number): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const remaining = await db('ai_concurrency_slots')
        .where({ key_id: keyId })
        .count<{ count: number }[]>('id as count');
      if (Number(remaining[0]?.count ?? 0) === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('concurrency slot was not released');
  }

  /** Resolves the stored id for a raw gateway key, for slot-row assertions. */
  async function keyIdOf(raw: string): Promise<number> {
    const { hashGatewayKey } = await import('../src/ai/gateway-keys.js');
    const row = await db('ai_api_keys')
      .where({ hash: hashGatewayKey(raw) })
      .first('id');
    if (!row) throw new Error('gateway key row not found');
    return Number(row.id);
  }

  it('rejects a second in-flight request over the ceiling and releases after JSON completion', async () => {
    let resolveFetch: ((value: unknown) => void) | null = null;
    let calls = 0;
    const fetchMock = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveFetch = resolve;
        });
      }
      return Promise.resolve(okResponse());
    });
    vi.stubGlobal('fetch', fetchMock);
    const raw = await issue(1);

    const first = chat(raw);
    await waitForFetch(fetchMock);

    const second = await chat(raw);
    expect(second.status).toBe(429);
    expect(await second.text()).toContain('concurrency_limit_exceeded');
    expect(second.headers.get('retry-after')).toBe('1');

    (resolveFetch as unknown as (value: unknown) => void)(okResponse());
    expect((await first).status).toBe(200);
    expect((await chat(raw)).status).toBe(200);
  });

  it('releases the slot after an SSE stream completes', async () => {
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
              'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\n',
              'data: [DONE]\n\n',
            ];
            let index = 0;
            return {
              async read() {
                if (index >= frames.length) return { done: true };
                return { done: false, value: encoder.encode(frames[index++]) };
              },
              cancel() {},
            };
          },
        },
      }))
    );
    const raw = await issue(1);

    const first = await chat(raw, true);
    await first.text();
    const second = await chat(raw, true);
    await second.text();
    expect([first.status, second.status]).toEqual([200, 200]);
  });

  it('releases the slot when the client disconnects mid-stream', async () => {
    let resolveFetch: ((value: unknown) => void) | null = null;
    let calls = 0;
    const fetchMock = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => {
          resolveFetch = resolve;
        });
      }
      return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
    });
    vi.stubGlobal('fetch', fetchMock);
    const raw = await issue(1);

    const controller = new AbortController();
    const first = chat(raw, true, controller.signal).catch(() => null);
    await waitForFetch(fetchMock);
    controller.abort();
    (resolveFetch as unknown as (value: unknown) => void)({
      ok: false,
      status: 503,
      json: async () => ({}),
    });
    await first;
    await waitForSlotRelease(await keyIdOf(raw));

    // A stuck slot would answer 429 here. A 502 means the request was admitted and reached the
    // provider, which is what this assertion checks.
    expect((await chat(raw)).status).toBe(502);
  });
});
