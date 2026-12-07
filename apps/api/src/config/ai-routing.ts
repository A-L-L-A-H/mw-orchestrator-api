import type { EgressMode, RoutingStrategy } from '@moonwitness/ai-routing';

/**
 * Operator-facing AI routing configuration, read once at startup.
 *
 * Two independent switches gate everything:
 * - `AI_ROUTING_MODE` decides whether the routed runtime is used at all.
 * - `AI_ROUTING_EGRESS` decides which endpoints a provider may use.
 *
 * Both default to the safest value, so an installation that sets neither has no working route:
 * a prompt returns `{ status: 'disabled' }` and never leaves the process.
 */
export interface AiRoutingEnvConfig {
  /** `catalog` reads providers from the `ai.providers` table; `environment` reads JSON. */
  readonly source: 'catalog' | 'environment';
  readonly egress: EgressMode;
  readonly allowedHosts: readonly string[];
  readonly strategy: RoutingStrategy;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
}

const STRATEGIES: readonly RoutingStrategy[] = ['priority', 'round_robin', 'cheapest'];
const EGRESS_MODES: readonly EgressMode[] = ['loopback', 'allowlist'];
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_ATTEMPTS = 3;

function parseInteger(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value)) throw new Error(`${name} must be an integer`);
  return value;
}

/**
 * Rejects an allowlist entry that could not appear in a parsed URL host. Keeping this strict is
 * what makes `allowedHosts` a real boundary: `api.example.com:8443` or `https://api.example.com`
 * would silently never match, and an operator would believe egress was allowed when it was not.
 */
function readAllowedHosts(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const hosts = raw
    .split(',')
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host.length > 0);
  for (const host of hosts) {
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(host)) {
      throw new Error(
        `AI_ROUTING_ALLOWED_HOSTS contains '${host}'; entries must be bare lowercase host names`
      );
    }
  }
  return [...new Set(hosts)].sort();
}

export function readAiRoutingConfig(
  environment: Readonly<Record<string, string | undefined>>
): AiRoutingEnvConfig {
  const sourceValue = environment.AI_ROUTING_SOURCE ?? 'catalog';
  if (sourceValue !== 'catalog' && sourceValue !== 'environment') {
    throw new Error('AI_ROUTING_SOURCE must be catalog or environment');
  }

  const egressValue = environment.AI_ROUTING_EGRESS ?? 'loopback';
  if (!EGRESS_MODES.includes(egressValue as EgressMode)) {
    throw new Error('AI_ROUTING_EGRESS must be loopback or allowlist');
  }
  const egress = egressValue as EgressMode;

  const strategyValue = environment.AI_ROUTING_STRATEGY ?? 'priority';
  if (!STRATEGIES.includes(strategyValue as RoutingStrategy)) {
    throw new Error('AI_ROUTING_STRATEGY must be priority, round_robin, or cheapest');
  }

  const allowedHosts = readAllowedHosts(environment.AI_ROUTING_ALLOWED_HOSTS);
  if (egress === 'allowlist' && allowedHosts.length === 0) {
    throw new Error('AI_ROUTING_ALLOWED_HOSTS is required when AI_ROUTING_EGRESS=allowlist');
  }

  const timeoutMs = parseInteger(
    'AI_ROUTING_TIMEOUT_MS',
    environment.AI_ROUTING_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS
  );
  if (timeoutMs < 100 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`AI_ROUTING_TIMEOUT_MS must be an integer from 100 to ${MAX_TIMEOUT_MS}`);
  }
  const maxAttempts = parseInteger(
    'AI_ROUTING_MAX_ATTEMPTS',
    environment.AI_ROUTING_MAX_ATTEMPTS,
    DEFAULT_MAX_ATTEMPTS
  );
  if (maxAttempts < 1) throw new Error('AI_ROUTING_MAX_ATTEMPTS must be a positive integer');

  return {
    source: sourceValue,
    egress,
    allowedHosts,
    strategy: strategyValue as RoutingStrategy,
    timeoutMs,
    maxAttempts,
  };
}

/** True when the routed runtime should build providers from the database catalog. */
export function isCatalogRouted(
  environment: Readonly<Record<string, string | undefined>>
): boolean {
  return readAiRoutingMode(environment) === 'routed';
}

export function readAiRoutingMode(
  environment: Readonly<Record<string, string | undefined>>
): 'disabled' | 'routed' {
  const value = environment.AI_ROUTING_MODE ?? 'disabled';
  if (value !== 'disabled' && value !== 'routed') {
    throw new Error('AI_ROUTING_MODE must be disabled or routed');
  }
  return value;
}
