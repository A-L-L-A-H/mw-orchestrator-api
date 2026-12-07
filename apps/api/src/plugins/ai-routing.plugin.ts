import type { FastifyBaseLogger } from 'fastify';
import {
  createRoutedRuntime,
  type AiRoutingConfig,
  type ProviderConfig,
  type ProviderStats,
  type RouteEvent,
  type RoutedRequest,
  type RoutedResult,
  type RoutedRuntime,
  type RoutedStreamResult,
} from '@moonwitness/ai-routing';
import {
  needsAllowlist,
  providerConfigFromRow,
  type AiProviderRow,
} from '@moonwitness/orm-ai-routing';
import type { AiRoutingEnvConfig } from '../config/ai-routing.js';

/** The columns the runtime needs; the plugin never reads anything else from the table. */
/**
 * The columns the catalog reads.
 *
 * This list is the one place a column must be added to reach the runtime, and forgetting to do
 * so fails silently: the field is simply absent from the row, so a provider configured with a
 * `secret_ref` goes out unauthenticated and a `moonwitness` provider is called with the OpenAI
 * shape. Both read like provider faults, not wiring faults. Keep it in step with the model.
 */
export const AI_PROVIDER_COLUMNS = [
  'code',
  'label',
  'company_id',
  'retention',
  'endpoint_host',
  'endpoint_port',
  'endpoint_path',
  'dialect',
  'model',
  'response_limit',
  'priority',
  'cost_per_request',
  'secret_ref',
  'enabled',
] as const;

export interface AiProviderQuery {
  /** Returns the catalog rows visible to one company, global rows included. */
  rows(companyId: number | null): Promise<readonly AiProviderRow[]>;
}

export interface AiRuntimeStatus {
  readonly mode: 'disabled' | 'routed';
  readonly egress: AiRoutingEnvConfig['egress'];
  readonly strategy: AiRoutingEnvConfig['strategy'];
  /** Provider entries across every scope that currently has a runtime. */
  readonly providerCount: number;
  /** Configurations rejected since start; a non-zero value means the catalog needs review. */
  readonly rejectedConfigurations: number;
  /** Why the last rebuild produced no runtime, if it did. */
  readonly lastError?: string;
  /** Per-provider totals for the global scope. */
  readonly providers: readonly ProviderStats[];
}

/**
 * What the plugin exposes as `fastify.ai`. `generate` answers the same call the local runtime
 * answers, so any caller written against `LocalAiRuntime` can take either one.
 */
export interface RoutedAiRuntime {
  generate(request: RoutedRequest): Promise<RoutedResult>;
  /** Generates inside one company's scope, so breakers and budgets stay per tenant. */
  generateForCompany(companyId: number, request: RoutedRequest): Promise<RoutedResult>;
  /** Streams inside one company's scope; per-request cancellation arrives via `options.signal`. */
  generateStreamForCompany(
    companyId: number,
    request: RoutedRequest,
    options?: { readonly signal?: AbortSignal }
  ): Promise<RoutedStreamResult>;
  stats(companyId?: number | null): readonly ProviderStats[];
  status(): AiRuntimeStatus;
  /** Re-reads the catalog for the global scope and every company already in use. */
  refresh(): Promise<void>;
}

export interface AiRuntimeOptions {
  readonly config: AiRoutingEnvConfig;
  /** Base routing mode from `AI_ROUTING_MODE`; `disabled` never queries the catalog. */
  readonly mode: 'disabled' | 'routed';
  /** Null when routing is disabled: the catalog is then never queried. */
  readonly providers: AiProviderQuery | null;
  /**
   * Environment used to resolve each row's `secret_ref`. Defaults to `process.env`.
   *
   * Injected so a test can prove a key reaches the header without touching the real process
   * environment, and so the resolver is never given more scope than it needs.
   */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /**
   * Creates the usage recorder for one tenant. Returning null skips persistence — the global
   * scope has no company row, and a deployment without the usage add-on still routes normally.
   * Called once per scope at rebuild time so queued writes share one ordered chain.
   */
  readonly usage?: (
    companyId: number,
    rows: readonly AiProviderRow[]
  ) => { readonly record: (event: RouteEvent) => void } | null;
  /**
   * Creates the opt-in request-log recorder for one tenant, resolved once per rebuild.
   *
   * Unlike `usage`, this recorder is for operators (prompt-free attempt metadata) and is gated
   * by a per-company setting, so the resolver returns null while logging stays off. Events that
   * carry a `requestId` are gateway traffic; the recorder stores it so a client-visible request
   * id can be traced to the attempts behind it.
   */
  readonly requestLogs?: (
    companyId: number
  ) =>
    | Promise<{ readonly record: (event: RouteEvent) => void } | null>
    | { readonly record: (event: RouteEvent) => void }
    | null;
  readonly logger?: Pick<FastifyBaseLogger, 'warn' | 'error'>;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
}

/**
 * Builds the routing configuration for one scope, or null when no provider can be used.
 *
 * Returning null instead of an empty-provider config matters: `createRoutedRuntime` treats
 * `mode: 'routed'` with no providers as a programming error, and an operator who disabled every
 * provider row has not made an error, they have turned routing off.
 */
export function buildRoutingConfig(
  options: Pick<AiRuntimeOptions, 'config'> & {
    /** Resolves a `secret_ref` name to its value; defaults to no credentials at all. */
    readonly resolveSecret?: (name: string) => string | undefined;
  },
  rows: readonly AiProviderRow[]
): AiRoutingConfig | null {
  const enabled = rows.filter((row) => row.enabled);
  if (enabled.length === 0) return null;
  // A row that leaves this machine is only reachable when an operator declared the allowlist.
  // Reaching it under loopback egress would make the switch meaningless.
  if (needsAllowlist(enabled) && options.config.egress !== 'allowlist') {
    throw new Error(
      'a provider with third_party retention is enabled while AI_ROUTING_EGRESS is loopback'
    );
  }
  const providers: ProviderConfig[] = enabled.map((row) => {
    const name = row.secret_ref ?? undefined;
    const secret =
      name === undefined || name.length === 0
        ? undefined
        : (() => {
            const value = options.resolveSecret?.(name);
            return value === undefined ? undefined : { apiKey: value };
          })();
    return providerConfigFromRow(row, secret);
  });
  return {
    mode: 'routed',
    egress: options.config.egress,
    ...(options.config.egress === 'allowlist' ? { allowedHosts: options.config.allowedHosts } : {}),
    providers,
    strategy: options.config.strategy,
    maxAttempts: options.config.maxAttempts,
    timeoutMs: options.config.timeoutMs,
  };
}

/**
 * Per-scope routed runtime cache.
 *
 * The scope is the company id, or null for the global catalog view. Keeping one runtime per scope
 * keeps round-robin cursors and circuit breakers independent: one tenant's failing provider must
 * not open the breaker for another tenant that happens to share a global row.
 */
export function createRoutedAiRuntime(options: AiRuntimeOptions): RoutedAiRuntime {
  const runtimes = new Map<number | null, RoutedRuntime>();
  const environment = options.environment ?? process.env;
  let rejectedConfigurations = 0;
  let lastError: string | undefined;
  const disabledResult: RoutedResult = { status: 'disabled' };

  function resolveSecret(name: string): string | undefined {
    const value = environment[name];
    return value === undefined || value.trim().length === 0 ? undefined : value;
  }

  /**
   * A row that names a variable the process does not define would send an unauthenticated
   * request and come back as an opaque 401, which reads like an outage. Naming the variable —
   * never a value — turns that into an actionable warning.
   */
  function warnMissingSecrets(companyId: number | null, rows: readonly AiProviderRow[]): void {
    for (const row of rows) {
      if (!row.enabled) continue;
      const name = row.secret_ref ?? undefined;
      if (name === undefined || name.length === 0) continue;
      if (resolveSecret(name) === undefined) {
        options.logger?.warn(
          { companyId, provider: row.code, variable: name },
          'AI provider names a credential variable that is not set; requests will be unauthenticated'
        );
      }
    }
  }

  function report(event: RouteEvent, companyId: number | null): void {
    // Routing detail is out of band: the response must not reveal which provider served a prompt.
    if (event.outcome === 'failed') {
      options.logger?.warn(
        { companyId, ...event },
        'AI provider attempt failed; falling back if another provider is available'
      );
    }
  }

  async function rebuild(companyId: number | null): Promise<void> {
    if (options.mode === 'disabled' || options.providers === null) {
      runtimes.delete(companyId);
      return;
    }
    let rows: readonly AiProviderRow[];
    try {
      rows = await options.providers.rows(companyId);
    } catch {
      lastError = 'provider catalog could not be read';
      options.logger?.error({ companyId }, 'AI provider catalog could not be read');
      runtimes.delete(companyId);
      return;
    }
    let config: AiRoutingConfig | null;
    try {
      warnMissingSecrets(companyId, rows);
      config = buildRoutingConfig({ ...options, resolveSecret }, rows);
    } catch (error) {
      // A misconfigured catalog disables routing rather than crashing the API: deterministic
      // workflows must keep working with AI unavailable.
      rejectedConfigurations += 1;
      lastError = error instanceof Error ? error.message : 'invalid provider configuration';
      options.logger?.error({ companyId }, 'AI provider configuration rejected; routing stays off');
      runtimes.delete(companyId);
      return;
    }
    if (config === null) {
      runtimes.delete(companyId);
      return;
    }
    // A failed usage write must not change the request outcome. The recorder swallows its own
    // insert errors, and the runtime already isolates reporter exceptions.
    const recorder = companyId === null ? null : (options.usage?.(companyId, rows) ?? null);
    let requestLogger: { readonly record: (event: RouteEvent) => void } | null = null;
    if (companyId !== null && options.requestLogs !== undefined) {
      try {
        requestLogger = (await options.requestLogs(companyId)) ?? null;
      } catch {
        // Observability is never allowed to take routing down with it.
        requestLogger = null;
      }
    }
    runtimes.set(
      companyId,
      createRoutedRuntime(
        {
          ...config,
          onRoute: (event) => {
            report(event, companyId);
            recorder?.record(event);
            requestLogger?.record(event);
          },
        },
        {
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          ...(options.now === undefined ? {} : { now: options.now }),
        }
      )
    );
  }

  async function generateScoped(
    companyId: number | null,
    request: RoutedRequest
  ): Promise<RoutedResult> {
    const runtime = runtimes.get(companyId);
    if (runtime) return runtime.generate(request);
    // The first call for a scope pays for one catalog read. That keeps startup cheap and means a
    // provider an operator just enabled is picked up without restarting the API.
    await rebuild(companyId);
    const rebuilt = runtimes.get(companyId);
    return rebuilt ? rebuilt.generate(request) : disabledResult;
  }

  async function generateStreamScoped(
    companyId: number | null,
    request: RoutedRequest,
    streamOptions: { readonly signal?: AbortSignal } | undefined
  ): Promise<RoutedStreamResult> {
    const runtime = runtimes.get(companyId);
    if (runtime) return runtime.generateStream(request, streamOptions);
    await rebuild(companyId);
    const rebuilt = runtimes.get(companyId);
    return rebuilt ? rebuilt.generateStream(request, streamOptions) : { status: 'disabled' };
  }

  return {
    generate(request) {
      return generateScoped(null, request);
    },
    generateForCompany(companyId, request) {
      return generateScoped(companyId, request);
    },
    generateStreamForCompany(companyId, request, streamOptions) {
      return generateStreamScoped(companyId, request, streamOptions);
    },
    stats(companyId = null) {
      return runtimes.get(companyId)?.stats() ?? [];
    },
    status() {
      const scopes = [...runtimes.keys()];
      let providerCount = 0;
      for (const scope of scopes) providerCount += runtimes.get(scope)?.stats().length ?? 0;
      return {
        mode: options.mode,
        egress: options.config.egress,
        strategy: options.config.strategy,
        providerCount,
        rejectedConfigurations,
        ...(lastError === undefined ? {} : { lastError }),
        providers: runtimes.get(null)?.stats() ?? [],
      };
    },
    async refresh() {
      const scopes: (number | null)[] = [null, ...runtimes.keys()];
      for (const scope of scopes) await rebuild(scope);
    },
  };
}
