/**
 * One candidate in a routing pool, as a strategy weighs it.
 *
 * A subset of Magpie's `Seat` — only the fields MoonWitness actually uses.
 * The rest of Magpie's allowance model (windows, pace, credits, lapsing,
 * etc.) is intentionally not ported; MoonWitness routes by priority, cost
 * and round-robin rotation alone.
 *
 * Reference: `internal/routes/routes.go:22` in `github.com/yetone/magpie` (MIT).
 */
export interface Seat {
  readonly key: string;
  /** At least 1. Defaults to 1 when absent. */
  readonly weight?: number;
  /** Share of allowance used, 0–100. */
  readonly used?: number;
  /** Rests after a failure. */
  readonly resting?: boolean;
  /** Rests because out of quota or credit. */
  readonly spent?: boolean;
  /** Tokens sent lately, decayed by an hour's half-life. */
  readonly tokens?: number;
  /** Cost per request, when known. */
  readonly costPerRequest?: number;
  readonly priority?: number;
  /** Decayed ms to first token lately. */
  readonly ttft?: number;
  /** Output tokens per second lately. */
  readonly tps?: number;
}
