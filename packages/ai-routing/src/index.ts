import { registerBuiltinStrategies } from './strategies/builtin.js';

registerBuiltinStrategies();

export {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_PRIORITY,
  DEFAULT_STREAM_IDLE_MS,
  DEFAULT_STREAM_TOTAL_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_PROMPT_LENGTH,
  MAX_RESPONSE_LENGTH,
  MAX_STREAM_TOTAL_MS,
  MAX_TIMEOUT_MS,
  type AiRoutingConfig,
  type AiRoutingMode,
  type BreakerConfig,
  type BudgetConfig,
  type EgressMode,
  type ProviderConfig,
  type ProviderStats,
  type RouteEvent,
  type RoutedRequest,
  type RoutedResult,
  type RoutedRuntime,
  type RoutedStreamResult,
  type RoutingStrategy,
  type StreamEvent,
  type StreamUsage,
  type UnavailableReason,
  type WireDialect,
} from './types.js';
export {
  MagpieBundle,
  MagpieProvider,
  MagpieBackupError,
  openMagpieBackup,
} from './magpie-backup.js';
export {
  assertAllowedEndpoint,
  hasNoCredentials,
  isAllowedEndpoint,
  isLoopbackHost,
  toEndpoint,
} from './policy.js';
export {
  DIALECTS,
  describeCredential,
  dialectExtract,
  dialectRequest,
  dialectRequestUrl,
  extractUsage,
  type DialectName,
  type DialectRequestOptions,
  type ExtractedText,
  type RequestPayload,
} from './wire.js';
export {
  applyStrategy,
  findStrategy,
  isStrategyServed,
  registerStrategy,
  type Seat,
  type Strategy,
} from './strategies/registry.js';
export {
  BUILTIN_STRATEGIES,
  cheapestStrategy,
  orderedStrategy,
  registerBuiltinStrategies,
  roundStrategy,
} from './strategies/builtin.js';
export { createBreaker, createLedger, type Breaker, type Ledger } from './ledger.js';
export { promptDigest } from './digest.js';
export {
  encodeSseDone,
  encodeSseFrame,
  parseSseChunk,
  SSE_DONE,
  type ParsedChunk,
  type SseFrame,
} from './stream.js';
export {
  createRoutedRuntime,
  DEFAULT_DIALECT,
  routingDefaults,
  type RuntimeDeps,
} from './runtime.js';
