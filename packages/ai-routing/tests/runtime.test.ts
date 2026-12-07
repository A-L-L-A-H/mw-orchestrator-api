import { describe, expect, it } from 'vitest';
import {
  createRoutedRuntime,
  promptDigest,
  type AiRoutingConfig,
  type ProviderConfig,
  type RouteEvent,
} from '../src/index.js';

/**
 * The default dialect is `openai` (hosted providers are the common case), but these tests were
 * written against the `moonwitness` shape this repository serves. They opt into it explicitly
 * rather than relying on a default that no longer matches, so a change to the default cannot
 * quietly turn a passing routing test into a test of something else.
 */
function provider(id: string, port: number, extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    endpoint: new URL(`http://127.0.0.1:${port}`),
    dialect: 'moonwitness',
    ...extra,
  };
}

function config(overrides: Partial<AiRoutingConfig> = {}): AiRoutingConfig {
  return {
    mode: 'routed',
    egress: 'loopback',
    providers: [provider('primary', 9101), provider('secondary', 9102)],
    timeoutMs: 1000,
    ...overrides,
  };
}

function ok(text: string): Response {
  return new Response(JSON.stringify({ text }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function failing(status = 503): Response {
  return new Response(JSON.stringify({ error: 'nope' }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface RecordedCall {
  readonly port: string;
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly headers: Record<string, string>;
}

function recordFetch(handlers: Record<string, () => Response | Promise<Response>>) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      port: url.port,
      path: url.pathname,
      body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      headers,
    });
    const handler = handlers[url.port];
    if (!handler) throw new Error(`unexpected port ${url.port}`);
    return handler();
  }) as typeof fetch;
  return { calls, fetchImpl };
}

describe('routed runtime', () => {
  it('returns disabled without touching the network', async () => {
    const { calls, fetchImpl } = recordFetch({});
    const runtime = createRoutedRuntime(config({ mode: 'disabled', providers: [] }), {
      fetch: fetchImpl,
    });
    await expect(runtime.generate({ prompt: 'halo' })).resolves.toEqual({ status: 'disabled' });
    expect(calls).toHaveLength(0);
  });

  it('rejects empty prompts and invalid configs', async () => {
    const runtime = createRoutedRuntime(config(), { fetch: recordFetch({}).fetchImpl });
    await expect(runtime.generate({ prompt: '   ' })).rejects.toThrow(TypeError);
    expect(() => createRoutedRuntime(config({ providers: [] }))).toThrow(TypeError);
    expect(() =>
      createRoutedRuntime(
        config({
          providers: [provider('remote', 9103, { endpoint: new URL('http://example.com') })],
        })
      )
    ).toThrow(TypeError);
  });

  it('falls back to the next provider and reports stats', async () => {
    const { calls, fetchImpl } = recordFetch({
      '9101': () => failing(503),
      '9102': () => ok('dari secondary'),
    });
    const runtime = createRoutedRuntime(config(), { fetch: fetchImpl });

    await expect(runtime.generate({ prompt: 'halo' })).resolves.toEqual({
      status: 'generated',
      text: 'dari secondary',
      providerId: 'secondary',
      requestDigest: promptDigest('halo'),
    });
    expect(calls.map((call) => call.port)).toEqual(['9101', '9102']);
    expect(calls[0]?.body).toEqual({ prompt: 'halo' });

    const stats = runtime.stats();
    expect(stats.find((entry) => entry.providerId === 'primary')).toMatchObject({
      requests: 1,
      failures: 1,
    });
    expect(stats.find((entry) => entry.providerId === 'secondary')).toMatchObject({
      requests: 1,
      failures: 0,
    });
  });

  it('maps timeouts and malformed payloads to typed reasons', async () => {
    const timeoutFetch = (async () => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    }) as unknown as typeof fetch;
    const timeoutRuntime = createRoutedRuntime(config({ providers: [provider('only', 9104)] }), {
      fetch: timeoutFetch,
    });
    await expect(timeoutRuntime.generate({ prompt: 'halo' })).resolves.toEqual({
      status: 'unavailable',
      reason: 'timeout',
    });

    const { fetchImpl } = recordFetch({ '9105': () => ok('') });
    const malformedFetch = (async () =>
      new Response(JSON.stringify({ nope: true }), { status: 200 })) as unknown as typeof fetch;
    const malformedRuntime = createRoutedRuntime(config({ providers: [provider('only', 9105)] }), {
      fetch: malformedFetch,
    });
    await expect(malformedRuntime.generate({ prompt: 'halo' })).resolves.toEqual({
      status: 'unavailable',
      reason: 'invalid_response',
    });
    expect(fetchImpl).toBeTypeOf('function');
  });

  it('opens the breaker after repeated failures and stops calling that provider', async () => {
    let clock = 1_000;
    const { calls, fetchImpl } = recordFetch({ '9106': () => failing(500) });
    const runtime = createRoutedRuntime(
      config({
        providers: [provider('flaky', 9106)],
        breaker: { failureThreshold: 2, cooldownMs: 5_000 },
      }),
      { fetch: fetchImpl, now: () => clock }
    );

    await runtime.generate({ prompt: 'satu' });
    await runtime.generate({ prompt: 'dua' });
    expect(calls).toHaveLength(2);
    expect(runtime.stats()[0]).toMatchObject({ consecutiveFailures: 2, openUntil: 6_000 });

    await expect(runtime.generate({ prompt: 'tiga' })).resolves.toEqual({
      status: 'unavailable',
      reason: 'provider_unreachable',
    });
    expect(calls).toHaveLength(2);

    clock = 6_001;
    await runtime.generate({ prompt: 'empat' });
    expect(calls).toHaveLength(3);
  });

  it('enforces the request budget before spending a provider call', async () => {
    const { calls, fetchImpl } = recordFetch({ '9107': () => ok('ok') });
    const runtime = createRoutedRuntime(
      config({ providers: [provider('only', 9107)], budget: { maxRequests: 1 } }),
      { fetch: fetchImpl }
    );

    await expect(runtime.generate({ prompt: 'satu' })).resolves.toEqual({
      status: 'generated',
      text: 'ok',
      providerId: 'only',
      requestDigest: promptDigest('satu'),
    });
    await expect(runtime.generate({ prompt: 'dua' })).resolves.toEqual({
      status: 'unavailable',
      reason: 'provider_unreachable',
    });
    expect(calls).toHaveLength(1);
  });

  it('honours cheapest and round_robin strategies', async () => {
    const cheap = provider('cheap', 9108, { costPerRequest: 1, priority: 5 });
    const dear = provider('dear', 9109, { costPerRequest: 9, priority: 1 });
    const handlers = { '9108': () => ok('cheap'), '9109': () => ok('dear') };

    const cheapest = createRoutedRuntime(
      config({ providers: [dear, cheap], strategy: 'cheapest' }),
      {
        fetch: recordFetch(handlers).fetchImpl,
      }
    );
    await expect(cheapest.generate({ prompt: 'halo' })).resolves.toEqual({
      status: 'generated',
      text: 'cheap',
      providerId: 'cheap',
      requestDigest: promptDigest('halo'),
    });

    const rotation = recordFetch(handlers);
    const roundRobin = createRoutedRuntime(
      config({ providers: [cheap, dear], strategy: 'round_robin' }),
      { fetch: rotation.fetchImpl }
    );
    await roundRobin.generate({ prompt: 'a' });
    await roundRobin.generate({ prompt: 'b' });
    expect(rotation.calls.map((call) => call.port)).toEqual(['9108', '9109']);
  });

  it('emits one route event per attempt', async () => {
    const events: RouteEvent[] = [];
    const { fetchImpl } = recordFetch({ '9101': () => failing(502), '9102': () => ok('ok') });
    const runtime = createRoutedRuntime(config({ onRoute: (event) => events.push(event) }), {
      fetch: fetchImpl,
    });

    await runtime.generate({ prompt: 'halo' });
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ providerId: 'primary', outcome: 'failed', attempt: 1 });
    expect(events[1]).toMatchObject({ providerId: 'secondary', outcome: 'generated', attempt: 2 });
  });

  it('reports a budget short-circuit as budget_exhausted, not as a provider fault', async () => {
    const events: RouteEvent[] = [];
    const { calls, fetchImpl } = recordFetch({ '9107': () => ok('ok') });
    const runtime = createRoutedRuntime(
      config({
        providers: [provider('only', 9107)],
        budget: { maxRequests: 1 },
        onRoute: (event) => events.push(event),
      }),
      { fetch: fetchImpl }
    );

    await runtime.generate({ prompt: 'satu' });
    events.length = 0;
    await expect(runtime.generate({ prompt: 'dua' })).resolves.toEqual({
      status: 'unavailable',
      reason: 'provider_unreachable',
    });
    // No socket was opened, so without this event the usage ledger would show nothing at all.
    expect(calls).toHaveLength(1);
    expect(events).toEqual([
      {
        providerId: 'only',
        attempt: 1,
        outcome: 'failed',
        reason: 'budget_exhausted',
        durationMs: 0,
        requestDigest: promptDigest('dua'),
      },
    ]);
  });

  it('reports an open circuit as breaker_open for every affected provider', async () => {
    const events: RouteEvent[] = [];
    const { fetchImpl } = recordFetch({ '9101': () => failing(502) });
    let clock = 0;
    const runtime = createRoutedRuntime(
      config({
        providers: [provider('primary', 9101)],
        breaker: { failureThreshold: 1, cooldownMs: 5_000 },
        onRoute: (event) => events.push(event),
      }),
      { fetch: fetchImpl, now: () => clock }
    );

    await runtime.generate({ prompt: 'satu' });
    clock = 1;
    events.length = 0;
    await runtime.generate({ prompt: 'dua' });
    expect(events).toEqual([
      {
        providerId: 'primary',
        attempt: 0,
        outcome: 'failed',
        reason: 'breaker_open',
        durationMs: 0,
        requestDigest: promptDigest('dua'),
      },
    ]);
  });

  // Regression: a throwing onRoute used to reject generate() after the provider had already
  // been called and billed, discarding a paid result and double-counting cost and requests.
  it('keeps the paid result when the telemetry callback throws', async () => {
    const { calls, fetchImpl } = recordFetch({ '9101': () => ok('paid answer') });
    const runtime = createRoutedRuntime(
      config({
        providers: [provider('primary', 9101, { costPerRequest: 0.02 })],
        onRoute: () => {
          throw new Error('telemetry exploded');
        },
      }),
      { fetch: fetchImpl }
    );

    await expect(runtime.generate({ prompt: 'halo' })).resolves.toEqual({
      status: 'generated',
      text: 'paid answer',
      providerId: 'primary',
      requestDigest: promptDigest('halo'),
    });
    expect(calls).toHaveLength(1);
    expect(runtime.stats()).toEqual([
      expect.objectContaining({ providerId: 'primary', requests: 1, failures: 0, cost: 0.02 }),
    ]);
  });

  // Regression: mode 'disabled' used to skip the whole egress/provider validation block, so a
  // misspelled egress value stayed hidden until routing was switched on elsewhere.
  it('validates egress even while routing is disabled', () => {
    expect(() =>
      createRoutedRuntime({
        mode: 'disabled',
        egress: 'bogus' as never,
        providers: [],
        timeoutMs: 1000,
      })
    ).toThrow(/egress/);
    expect(() =>
      createRoutedRuntime({ mode: 'disabled', egress: 'allowlist', providers: [], timeoutMs: 1000 })
    ).toThrow(/allowedHosts/);
  });

  it('accepts an empty provider list only while disabled', () => {
    expect(() =>
      createRoutedRuntime({ mode: 'disabled', egress: 'loopback', providers: [], timeoutMs: 1000 })
    ).not.toThrow();
    expect(() =>
      createRoutedRuntime({ mode: 'routed', egress: 'loopback', providers: [], timeoutMs: 1000 })
    ).toThrow(/at least one provider/);
  });

  // Regression: a string endpoint used to fail with an internal TypeError inside policy.ts.
  it('accepts string endpoints and names the provider when they are invalid', async () => {
    const { fetchImpl } = recordFetch({ '9101': () => ok('ok') });
    const runtime = createRoutedRuntime(
      config({
        providers: [{ id: 'as-string', endpoint: 'http://127.0.0.1:9101', dialect: 'moonwitness' }],
      }),
      { fetch: fetchImpl }
    );
    await expect(runtime.generate({ prompt: 'halo' })).resolves.toEqual({
      status: 'generated',
      text: 'ok',
      providerId: 'as-string',
      requestDigest: promptDigest('halo'),
    });

    expect(() =>
      createRoutedRuntime(config({ providers: [{ id: 'broken-endpoint', endpoint: 'nope' }] }), {
        fetch: fetchImpl,
      })
    ).toThrow(/broken-endpoint/);
  });
});
