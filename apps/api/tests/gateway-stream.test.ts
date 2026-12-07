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

const config: AiRoutingEnvConfig = {
  source: 'catalog',
  egress: 'allowlist',
  allowedHosts: ['provider.test'],
  strategy: 'priority',
  timeoutMs: 5_000,
  maxAttempts: 1,
};

describe('client disconnect cancels the upstream stream', () => {
  let db: Knex;
  let companyId: number;
  let upstreamSignal: AbortSignal | undefined;
  let requestRaw: NodeJS.EventEmitter | undefined;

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
      priority: 100,
      cost_per_request: 0,
      enabled: true,
    });
    await AiModelPrice.query(db).insertAndFetch({
      provider_code: 'alpha',
      model: 'alpha',
      input_micros_per_1k: 1_000,
      output_micros_per_1k: 2_000,
      markup_bps: 0,
      effective_from: '2020-01-01T00:00:00.000Z',
    });
    await setLimit(db, { companyId }, 1_000_000);

    upstreamSignal = undefined;
    // The mock resolves `read()` only when the provider's signal aborts. No timer is involved:
    // completion is driven entirely by the abort we are testing.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const signal = init.signal ?? undefined;
        upstreamSignal = signal;
        const encoder = new TextEncoder();
        return {
          ok: true,
          status: 200,
          body: {
            getReader() {
              let sent = false;
              return {
                read(): Promise<{ done: boolean; value?: Uint8Array }> {
                  if (sent) {
                    return new Promise((resolve) => {
                      signal?.addEventListener(
                        'abort',
                        () => resolve({ done: true, value: undefined }),
                        { once: true }
                      );
                    });
                  }
                  sent = true;
                  return Promise.resolve({
                    done: false,
                    value: encoder.encode(
                      'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
                    ),
                  });
                },
              };
            },
          },
        };
      })
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await db.destroy();
  });

  it('aborts the provider signal when the request emits close', async () => {
    const { issued } = await issueGatewayKey(db, { companyId, userId: 1 }, { name: 'Client' });

    const app = Fastify();
    app.decorate('db', db);
    await app.register(gatewayAuthPlugin);
    await app.register(aiRoutingPlugin, {
      config,
      mode: 'routed',
      fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
    });
    app.addHook('onRequest', async (request) => {
      requestRaw = request.raw as unknown as NodeJS.EventEmitter;
    });
    await app.register(gatewayChatRoutes, { config });
    await app.ready();

    const responsePromise = app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: `Bearer ${issued.key}` },
      payload: { model: 'alpha', messages: [{ role: 'user', content: 'halo' }], stream: true },
    });

    // Wait until the route has called the provider. Poll on the signal, not on wall-clock time.
    await new Promise<void>((resolve, reject) => {
      let attempts = 0;
      const check = (): void => {
        if (upstreamSignal) return resolve();
        if (++attempts > 50_000) return reject(new Error('provider was never called'));
        setImmediate(check);
      };
      check();
    });

    expect(upstreamSignal?.aborted).toBe(false);
    // `close` is the only signal Fastify guarantees when a client goes away mid-stream.
    (requestRaw as NodeJS.EventEmitter).emit('aborted');
    const response = await responsePromise;
    expect(response.statusCode).toBe(200);
    expect(upstreamSignal?.aborted).toBe(true);

    await app.close();
  });
});
