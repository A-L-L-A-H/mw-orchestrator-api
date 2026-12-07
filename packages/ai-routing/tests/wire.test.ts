import { describe, expect, it } from 'vitest';
import {
  createRoutedRuntime,
  describeCredential,
  dialectExtract,
  dialectRequest,
  dialectRequestUrl,
  promptDigest,
  type AiRoutingConfig,
  type RouteEvent,
} from '../src/index.js';

describe('dialect request composition', () => {
  it('appends the dialect path to the endpoint origin, not to a stored path', () => {
    // A row storing `/v1/generate` must still reach `/v1/chat/completions` for an OpenAI
    // provider; naive concatenation would produce `/v1/generate/v1/chat/completions`.
    const endpoint = new URL('http://127.0.0.1:11434/v1/generate');
    expect(dialectRequestUrl(endpoint, 'openai').pathname).toBe('/v1/chat/completions');
    expect(dialectRequestUrl(endpoint, 'moonwitness').pathname).toBe('/v1/generate');
  });

  it('does not double-slash when the endpoint has a trailing slash', () => {
    const url = dialectRequestUrl(new URL('https://api.example.test/'), 'openai');
    expect(url.href).toBe('https://api.example.test/v1/chat/completions');
  });

  it('builds a chat-completions body with messages, model, and an explicit stream flag', () => {
    const { body } = dialectRequest(
      'openai',
      { prompt: 'halo', model: 'gpt-x', apiKey: 'sk-secret' },
      { maxTokens: 64 }
    );
    expect(body).toEqual({
      messages: [{ role: 'user', content: 'halo' }],
      stream: false,
      model: 'gpt-x',
      max_tokens: 64,
    });
  });

  it('omits model and max_tokens rather than sending empty values', () => {
    const { body } = dialectRequest('openai', { prompt: 'halo', model: '' }, {});
    expect(body).toEqual({ messages: [{ role: 'user', content: 'halo' }], stream: false });
  });

  it('builds the local shape unchanged', () => {
    const { body } = dialectRequest('moonwitness', { prompt: 'halo', model: 'm' }, {});
    expect(body).toEqual({ prompt: 'halo', model: 'm' });
  });

  it('sets the bearer header only when a key exists', () => {
    expect(dialectRequest('openai', { prompt: 'x' }, {}).headers).not.toHaveProperty(
      'authorization'
    );
    expect(
      dialectRequest('openai', { prompt: 'x', apiKey: 'sk-1' }, {}).headers.authorization
    ).toBe('Bearer sk-1');
    expect(dialectRequest('openai', { prompt: 'x', apiKey: '' }, {}).headers).not.toHaveProperty(
      'authorization'
    );
  });
});

describe('dialect response extraction', () => {
  it('reads the first chat choice', () => {
    expect(
      dialectExtract('openai', { choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    ).toEqual({ text: 'ok' });
  });

  it('reads the local text field', () => {
    expect(dialectExtract('moonwitness', { text: 'ok' })).toEqual({ text: 'ok' });
  });

  it('reports a reason instead of throwing for every malformed shape', () => {
    const cases: [unknown, RegExp][] = [
      [null, /not a JSON object/u],
      [[], /not a JSON object/u],
      [{}, /no choices/u],
      [{ choices: [] }, /no choices/u],
      [{ choices: [null] }, /choice is not an object/u],
      [{ choices: [{}] }, /no message/u],
      [{ choices: [{ message: { content: 42 } }] }, /content is not text/u],
    ];
    for (const [body, pattern] of cases) {
      const result = dialectExtract('openai', body);
      expect('error' in result ? result.error : 'threw').toMatch(pattern);
    }
    expect(dialectExtract('moonwitness', {})).toEqual({ error: 'provider response has no text' });
  });

  it('rejects empty and oversized text', () => {
    expect(dialectExtract('moonwitness', { text: '' })).toEqual({
      error: 'provider returned empty text',
    });
    expect(dialectExtract('moonwitness', { text: 'x'.repeat(100_001) })).toEqual({
      error: 'provider response exceeded the limit',
    });
  });
});

describe('credentials on the wire', () => {
  const base: AiRoutingConfig = {
    mode: 'routed',
    egress: 'loopback',
    timeoutMs: 1000,
    providers: [],
  };

  function capture() {
    const requests: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: new URL(typeof input === 'string' ? input : input.toString()).href,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')) as unknown,
      });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    return { requests, fetchImpl };
  }

  it('sends the provider key as a bearer header, and uses its own dialect path', async () => {
    const { requests, fetchImpl } = capture();
    const runtime = createRoutedRuntime(
      {
        ...base,
        providers: [
          {
            id: 'remote',
            endpoint: new URL('http://127.0.0.1:9201'),
            dialect: 'openai',
            apiKey: 'sk-provider-one',
            model: 'm1',
          },
        ],
      },
      { fetch: fetchImpl }
    );
    await expect(runtime.generate({ prompt: 'halo' })).resolves.toEqual({
      status: 'generated',
      text: 'ok',
      providerId: 'remote',
      requestDigest: promptDigest('halo'),
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe('http://127.0.0.1:9201/v1/chat/completions');
    expect(requests[0]?.headers.authorization).toBe('Bearer sk-provider-one');
  });

  it('gives each provider its own key, so two accounts can coexist', async () => {
    const seen: (string | undefined)[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const port = new URL(String(_input)).port;
      seen.push(headers.authorization);
      if (port === '9202') return new Response('nope', { status: 500 });
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const runtime = createRoutedRuntime(
      {
        ...base,
        providers: [
          {
            id: 'first',
            endpoint: new URL('http://127.0.0.1:9202'),
            dialect: 'openai',
            apiKey: 'sk-first',
            priority: 1,
          },
          {
            id: 'second',
            endpoint: new URL('http://127.0.0.1:9203'),
            dialect: 'openai',
            apiKey: 'sk-second',
            priority: 2,
          },
        ],
      },
      { fetch: fetchImpl }
    );
    await runtime.generate({ prompt: 'halo' });
    expect(seen).toEqual(['Bearer sk-first', 'Bearer sk-second']);
  });

  it('keeps the key out of telemetry events', async () => {
    const events: RouteEvent[] = [];
    const { fetchImpl } = capture();
    const runtime = createRoutedRuntime(
      {
        ...base,
        onRoute: (event) => events.push(event),
        providers: [
          {
            id: 'remote',
            endpoint: new URL('http://127.0.0.1:9201'),
            dialect: 'openai',
            apiKey: 'sk-must-not-leak',
          },
        ],
      },
      { fetch: fetchImpl }
    );
    await runtime.generate({ prompt: 'halo' });
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('sk-must-not-leak');
    expect(JSON.stringify(runtime.stats())).not.toContain('sk-must-not-leak');
  });

  it('refuses an empty or multi-line key at construction instead of on the wire', () => {
    const make = (apiKey: string) => () =>
      createRoutedRuntime({
        ...base,
        providers: [
          { id: 'bad', endpoint: new URL('http://127.0.0.1:9201'), dialect: 'openai', apiKey },
        ],
      });
    expect(make('   ')).toThrow(/omitted rather than empty/u);
    expect(make('sk-a\nsk-b')).toThrow(/must not contain line breaks/u);
  });

  it('refuses an unknown dialect and a non-positive maxTokens', () => {
    expect(() =>
      createRoutedRuntime({
        ...base,
        providers: [
          {
            id: 'typo',
            endpoint: new URL('http://127.0.0.1:9201'),
            dialect: 'opena' as never,
          },
        ],
      })
    ).toThrow(/dialect must be one of/u);
    expect(() =>
      createRoutedRuntime({
        ...base,
        providers: [
          {
            id: 'budget',
            endpoint: new URL('http://127.0.0.1:9201'),
            dialect: 'openai',
            maxTokens: 0,
          },
        ],
      })
    ).toThrow(/maxTokens must be a positive integer/u);
  });

  it('describes a credential without revealing it', () => {
    expect(describeCredential(undefined)).toBe('no credential');
    expect(describeCredential('')).toBe('no credential');
    expect(describeCredential('sk-live-abc')).toBe('credential configured');
  });
});
