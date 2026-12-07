import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createRoutedRuntime,
  promptDigest,
  type AiRoutingConfig,
  type RouteEvent,
} from '../src/index.js';

/**
 * End-to-end proof over real HTTP.
 *
 * Every other test in this package stubs `fetch`, which proves the code passes its own arguments
 * where it meant to. That is not the same as proving a real provider answers. These tests bind
 * two loopback servers that speak the two dialects, then drive the runtime against them: the
 * request actually travels, the header actually arrives, and the body actually parses.
 */

interface Received {
  method: string;
  path: string;
  headers: NodeJS.Dict<string | string[]>;
  body: unknown;
}

function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.length === 0 ? null : (JSON.parse(raw) as unknown));
      } catch (error) {
        reject(error instanceof Error ? error : new Error('unreadable body'));
      }
    });
    request.on('error', reject);
  });
}

interface Harness {
  readonly server: Server;
  readonly received: Received[];
  readonly port: number;
}

function start(
  handler: (received: Received) => { status: number; body: unknown } | Promise<never>
): Promise<Harness> {
  const received: Received[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const entry: Received = {
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body: await readBody(request),
      };
      received.push(entry);
      try {
        const { status, body } = handler(entry);
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      } catch (error) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: String(error) }));
      }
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

describe('routing against real loopback servers', () => {
  let openai: Harness;
  let local: Harness;
  let openaiShouldFail = false;

  beforeAll(async () => {
    openai = await start(({ path, headers, body }) => {
      if (openaiShouldFail) return { status: 503, body: { error: 'overloaded' } };
      if (path !== '/v1/chat/completions') return { status: 404, body: { error: 'wrong path' } };
      const record = body as { messages?: { role: string; content: string }[]; model?: string };
      if (!Array.isArray(record.messages) || record.messages.length === 0) {
        return { status: 400, body: { error: 'messages required' } };
      }
      // Echo the bearer token back so the test observes what actually crossed the socket.
      return {
        status: 200,
        body: {
          choices: [
            {
              message: {
                role: 'assistant',
                content: `${record.model ?? 'no-model'}|${record.messages[0]?.content ?? ''}|${
                  headers.authorization ?? 'anonymous'
                }`,
              },
            },
          ],
        },
      };
    });

    local = await start(({ path, body }) => {
      if (path !== '/v1/generate') return { status: 404, body: { error: 'wrong path' } };
      const record = body as { prompt?: string };
      return { status: 200, body: { text: `local:${record.prompt ?? ''}` } };
    });
  });

  afterAll(async () => {
    await Promise.all([close(openai), close(local)]);
  });

  function config(overrides: Partial<AiRoutingConfig> = {}): AiRoutingConfig {
    return {
      mode: 'routed',
      egress: 'loopback',
      timeoutMs: 5_000,
      maxAttempts: 2,
      providers: [],
      ...overrides,
    };
  }

  it('speaks chat-completions to an OpenAI-style provider, with the key attached', async () => {
    openai.received.length = 0;
    openaiShouldFail = false;
    const runtime = createRoutedRuntime(
      config({
        providers: [
          {
            id: 'openai_style',
            endpoint: new URL(`http://127.0.0.1:${openai.port}`),
            dialect: 'openai',
            model: 'test-model',
            apiKey: 'sk-from-env',
          },
        ],
      })
    );

    await expect(runtime.generate({ prompt: 'halo dunia' })).resolves.toEqual({
      status: 'generated',
      text: 'test-model|halo dunia|Bearer sk-from-env',
      providerId: 'openai_style',
      requestDigest: promptDigest('halo dunia'),
    });

    expect(openai.received).toHaveLength(1);
    const [call] = openai.received;
    expect(call?.method).toBe('POST');
    expect(call?.path).toBe('/v1/chat/completions');
    expect(call?.headers['content-type']).toBe('application/json');
    expect(call?.body).toMatchObject({
      model: 'test-model',
      stream: false,
      messages: [{ role: 'user', content: 'halo dunia' }],
    });
  });

  it('speaks the local generate shape to a moonwitness provider, without a bearer header', async () => {
    local.received.length = 0;
    const runtime = createRoutedRuntime(
      config({
        providers: [
          {
            id: 'local',
            endpoint: new URL(`http://127.0.0.1:${local.port}`),
            dialect: 'moonwitness',
          },
        ],
      })
    );

    await expect(runtime.generate({ prompt: 'halo' })).resolves.toEqual({
      status: 'generated',
      text: 'local:halo',
      providerId: 'local',
      requestDigest: promptDigest('halo'),
    });

    expect(local.received[0]?.path).toBe('/v1/generate');
    expect(local.received[0]?.body).toEqual({ prompt: 'halo' });
    expect(local.received[0]?.headers.authorization).toBeUndefined();
  });

  it('falls back to the second provider when the first returns a real 503', async () => {
    openai.received.length = 0;
    local.received.length = 0;
    openaiShouldFail = true;
    const events: RouteEvent[] = [];
    const runtime = createRoutedRuntime(
      config({
        onRoute: (event) => events.push(event),
        providers: [
          {
            id: 'primary',
            endpoint: new URL(`http://127.0.0.1:${openai.port}`),
            dialect: 'openai',
            priority: 1,
          },
          {
            id: 'secondary',
            endpoint: new URL(`http://127.0.0.1:${local.port}`),
            dialect: 'moonwitness',
            priority: 2,
          },
        ],
      })
    );

    await expect(runtime.generate({ prompt: 'fallback' })).resolves.toEqual({
      status: 'generated',
      text: 'local:fallback',
      providerId: 'secondary',
      requestDigest: promptDigest('fallback'),
    });
    expect(events.map(({ providerId, outcome }) => `${providerId}:${outcome}`)).toEqual([
      'primary:failed',
      'secondary:generated',
    ]);
    // The failing provider really was contacted, so this proves a network failure, not a shortcut.
    expect(openai.received).toHaveLength(1);
    expect(local.received).toHaveLength(1);
    openaiShouldFail = false;
  });

  it('reports a real connection refusal as provider_unreachable', async () => {
    // Bind then immediately free a port so the address is almost certainly closed.
    const probe = await start(() => ({ status: 200, body: {} }));
    const deadPort = probe.port;
    await close(probe);

    const runtime = createRoutedRuntime(
      config({
        maxAttempts: 1,
        providers: [
          {
            id: 'dead',
            endpoint: new URL(`http://127.0.0.1:${deadPort}`),
            dialect: 'openai',
          },
        ],
      })
    );
    await expect(runtime.generate({ prompt: 'x' })).resolves.toEqual({
      status: 'unavailable',
      reason: 'provider_unreachable',
    });
  });

  it('rejects a malformed provider body as invalid_response rather than throwing', async () => {
    const broken = await start(() => ({ status: 200, body: { not: 'a completion' } }));
    try {
      const runtime = createRoutedRuntime(
        config({
          maxAttempts: 1,
          providers: [
            {
              id: 'broken',
              endpoint: new URL(`http://127.0.0.1:${broken.port}`),
              dialect: 'openai',
            },
          ],
        })
      );
      await expect(runtime.generate({ prompt: 'x' })).resolves.toEqual({
        status: 'unavailable',
        reason: 'invalid_response',
      });
    } finally {
      await close(broken);
    }
  });
});
