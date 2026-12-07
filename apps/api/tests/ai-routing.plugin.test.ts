import { describe, expect, it, vi } from 'vitest';
import type { AiProviderRow } from '@moonwitness/orm-ai-routing';
import { buildRoutingConfig, createRoutedAiRuntime } from '../src/plugins/ai-routing.plugin.js';
import { mergeCatalogRows } from '../src/ai/catalog.js';
import type { AiRoutingEnvConfig } from '../src/config/ai-routing.js';

function row(overrides: Partial<AiProviderRow> = {}): AiProviderRow {
  return {
    code: 'local_loopback',
    label: 'Loopback runner',
    retention: 'loopback',
    endpoint_host: '127.0.0.1',
    endpoint_port: 11434,
    endpoint_path: '/',
    // Pinned rather than inherited: the default dialect is `openai`, and a test that silently
    // followed the default would stop checking the local runner's shape without failing.
    dialect: 'moonwitness',
    model: null,
    priority: 100,
    cost_per_request: 0,
    enabled: true,
    ...overrides,
  };
}

function config(overrides: Partial<AiRoutingEnvConfig> = {}): AiRoutingEnvConfig {
  return {
    source: 'catalog',
    egress: 'loopback',
    allowedHosts: [],
    strategy: 'priority',
    timeoutMs: 5_000,
    maxAttempts: 2,
    agentPath: '/v1/generate',
    ...overrides,
  };
}

describe('routing configuration from catalog rows', () => {
  it('returns null instead of a providerless routed config when every row is disabled', () => {
    expect(buildRoutingConfig({ config: config() }, [row({ enabled: false })])).toBeNull();
    expect(buildRoutingConfig({ config: config() }, [])).toBeNull();
  });

  it('omits allowedHosts under loopback egress so the runtime rejects a stray allowlist', () => {
    const built = buildRoutingConfig({ config: config() }, [row()]);
    expect(built).not.toBeNull();
    expect(built).not.toHaveProperty('allowedHosts');
    expect(built?.egress).toBe('loopback');
    expect(built?.providers).toHaveLength(1);
  });

  it('passes the operator allowlist through under allowlist egress', () => {
    const built = buildRoutingConfig(
      { config: config({ egress: 'allowlist', allowedHosts: ['api.example.test'] }) },
      [row({ retention: 'third_party', endpoint_host: 'api.example.test', endpoint_port: 443 })]
    );
    expect(built?.egress).toBe('allowlist');
    expect(built?.allowedHosts).toEqual(['api.example.test']);
  });

  it('refuses to reach a third-party provider while egress is loopback', () => {
    expect(() =>
      buildRoutingConfig({ config: config() }, [
        row({ retention: 'third_party', endpoint_host: 'api.example.test', endpoint_port: 443 }),
      ])
    ).toThrow(/third_party retention is enabled while AI_ROUTING_EGRESS is loopback/u);
  });

  it('ignores a third-party row that is disabled, so it cannot block the loopback config', () => {
    const built = buildRoutingConfig({ config: config() }, [
      row(),
      row({
        code: 'remote',
        retention: 'third_party',
        endpoint_host: 'api.example.test',
        endpoint_port: 443,
        enabled: false,
      }),
    ]);
    expect(built?.providers.map(({ id }) => id)).toEqual(['local_loopback']);
  });
});

describe('routed runtime lifecycle', () => {
  const answer = () =>
    new Response(JSON.stringify({ text: 'hello' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  it('answers disabled without reading the catalog when routing is off', async () => {
    const rows = vi.fn(async () => [row()]);
    const runtime = createRoutedAiRuntime({
      config: config(),
      mode: 'disabled',
      providers: { rows },
    });
    await expect(runtime.generate({ prompt: 'x' })).resolves.toEqual({ status: 'disabled' });
    expect(rows).not.toHaveBeenCalled();
  });

  it('answers disabled when the catalog has no enabled provider', async () => {
    const runtime = createRoutedAiRuntime({
      config: config(),
      mode: 'routed',
      providers: { rows: async () => [row({ enabled: false })] },
    });
    await expect(runtime.generate({ prompt: 'x' })).resolves.toEqual({ status: 'disabled' });
  });

  it('routes to a loopback provider and records one settled attempt', async () => {
    const fetchImpl = vi.fn(async () => answer());
    const runtime = createRoutedAiRuntime({
      config: config(),
      mode: 'routed',
      providers: { rows: async () => [row()] },
      fetch: fetchImpl,
    });
    await expect(runtime.generate({ prompt: 'x' })).resolves.toMatchObject({
      status: 'generated',
      text: 'hello',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url] = fetchImpl.mock.calls[0] as unknown as [URL];
    expect(String(url)).toBe('http://127.0.0.1:11434/v1/generate');
    expect(runtime.stats()).toEqual([
      {
        providerId: 'local_loopback',
        requests: 1,
        failures: 0,
        consecutiveFailures: 0,
        openUntil: 0,
        cost: 0,
      },
    ]);
  });

  it('resolves each row secret_ref from the environment and sends it on the wire', async () => {
    const fetchImpl = vi.fn(async () => answer());
    const runtime = createRoutedAiRuntime({
      config: config(),
      mode: 'routed',
      providers: {
        rows: async () => [
          row({
            code: 'remote_one',
            dialect: 'openai',
            secret_ref: 'MW_AI_SECRET_ONE',
            enabled: true,
          }),
        ],
      },
      environment: { MW_AI_SECRET_ONE: 'sk-one' },
      fetch: fetchImpl,
    });
    await runtime.generate({ prompt: 'x' });

    const [, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-one');
    // The default dialect reaches the chat-completions path, not the local generate path.
    expect(String((fetchImpl.mock.calls[0] as unknown as [URL])[0])).toBe(
      'http://127.0.0.1:11434/v1/chat/completions'
    );
  });

  it('never places the resolved key in status, stats, or logs', async () => {
    const record = vi.fn();
    const runtime = createRoutedAiRuntime({
      config: config(),
      mode: 'routed',
      providers: {
        rows: async () => [
          row({ code: 'remote_one', dialect: 'openai', secret_ref: 'MW_AI_SECRET_ONE' }),
        ],
      },
      environment: { MW_AI_SECRET_ONE: 'sk-must-not-leak' },
      // A failing provider forces the warn path to run with the row in scope.
      fetch: vi.fn(async () => new Response('nope', { status: 500 })),
      logger: { warn: record, error: record },
    });
    await runtime.generate({ prompt: 'x' });
    expect(record).toHaveBeenCalled();
    expect(JSON.stringify(record.mock.calls)).not.toContain('sk-must-not-leak');
    expect(JSON.stringify(runtime.status())).not.toContain('sk-must-not-leak');
    expect(JSON.stringify(runtime.stats())).not.toContain('sk-must-not-leak');
  });

  it('warns with the variable name, not a value, when a named secret is unset', async () => {
    const record = vi.fn();
    const runtime = createRoutedAiRuntime({
      config: config(),
      mode: 'routed',
      providers: {
        rows: async () => [
          row({ code: 'remote_one', dialect: 'openai', secret_ref: 'MW_AI_SECRET_MISSING' }),
        ],
      },
      environment: {},
      fetch: vi.fn(async () => answer()),
      logger: { warn: record, error: record },
    });
    await runtime.generate({ prompt: 'x' });
    const warning = record.mock.calls.find(([, message]) =>
      String(message).includes('credential variable')
    );
    expect(warning).toBeDefined();
    expect(warning?.[0]).toMatchObject({
      provider: 'remote_one',
      variable: 'MW_AI_SECRET_MISSING',
    });
  });

  it('disables routing instead of throwing when the catalog fails egress validation', async () => {
    const record = vi.fn();
    const runtime = createRoutedAiRuntime({
      config: config(),
      mode: 'routed',
      providers: {
        rows: async () => [
          row({ retention: 'third_party', endpoint_host: 'api.example.test', endpoint_port: 443 }),
        ],
      },
      logger: { warn: record, error: record },
    });
    await expect(runtime.generate({ prompt: 'x' })).resolves.toEqual({ status: 'disabled' });
    expect(runtime.status().rejectedConfigurations).toBe(1);
    expect(runtime.status().lastError).toMatch(/third_party retention/u);
    expect(record).toHaveBeenCalled();
  });

  it('picks up a newly enabled provider without a restart', async () => {
    let enabled = false;
    const runtime = createRoutedAiRuntime({
      config: config(),
      mode: 'routed',
      providers: { rows: async () => [row({ enabled })] },
      fetch: async () => answer(),
    });
    await expect(runtime.generate({ prompt: 'x' })).resolves.toEqual({ status: 'disabled' });
    enabled = true;
    await runtime.refresh();
    await expect(runtime.generate({ prompt: 'x' })).resolves.toMatchObject({
      status: 'generated',
      text: 'hello',
    });
  });

  it('keeps one cache entry per company so a tenant cannot inherit another', async () => {
    const seen: (number | null)[] = [];
    const runtime = createRoutedAiRuntime({
      config: config(),
      mode: 'routed',
      providers: {
        rows: async (companyId) => {
          seen.push(companyId);
          return companyId === 7 ? [row({ code: 'tenant_only', endpoint_port: 9000 })] : [row()];
        },
      },
      fetch: async () => answer(),
    });
    await runtime.generate({ prompt: 'x' });
    await runtime.generateForCompany(7, { prompt: 'x' });
    expect(seen).toEqual([null, 7]);
    expect(runtime.stats(7).map(({ providerId }) => providerId)).toEqual(['tenant_only']);
    expect(runtime.stats(null).map(({ providerId }) => providerId)).toEqual(['local_loopback']);
    expect(runtime.status().providerCount).toBe(2);
  });

  it('reports a catalog read failure as unavailable routing rather than a crash', async () => {
    const runtime = createRoutedAiRuntime({
      config: config(),
      mode: 'routed',
      providers: {
        rows: async () => {
          throw new Error('connection refused');
        },
      },
      logger: { warn: () => undefined, error: () => undefined },
    });
    await expect(runtime.generate({ prompt: 'x' })).resolves.toEqual({ status: 'disabled' });
    expect(runtime.status().lastError).toBe('provider catalog could not be read');
  });
});

describe('catalog override merge', () => {
  it('lets a company row replace the global row with the same code', () => {
    expect(
      mergeCatalogRows(
        [row({ code: 'a' }), row({ code: 'b' })],
        [row({ code: 'a', endpoint_port: 9000 })]
      ).map(({ code, endpoint_port }) => [code, endpoint_port])
    ).toEqual([
      ['b', 11434],
      ['a', 9000],
    ]);
  });

  it('returns the global rows when the company has none', () => {
    expect(mergeCatalogRows([row({ code: 'a' })], []).map(({ code }) => code)).toEqual(['a']);
  });
});
