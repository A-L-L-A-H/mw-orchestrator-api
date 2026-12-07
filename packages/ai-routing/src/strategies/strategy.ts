import type { Seat } from './seat.js';

/**
 * Orders a pool of seats.
 *
 * `order` returns the indexes of `seats` in the order they should be tried.
 * The flags say what the strategy weighs, so a caller (or a trace) can tell
 * why a seat was picked without re-deriving it.
 *
 * A strategy only orders. It never filters, never rejects and never talks to
 * the network — a strategy that throws leaves the pool in its listed order,
 * so every route is still tried.
 *
 * Reference: `internal/routes/routes.go:129` in `github.com/yetone/magpie` (MIT).
 */
export interface Strategy {
  readonly order: (pool: string, seats: readonly Seat[]) => readonly number[];
  /** Its order stands as it says. */
  readonly exact?: boolean;
  /** Weighs by `tokens` — the seats used lately go last. */
  readonly byUse?: boolean;
  /** Weighs by whether the model is free on that seat. */
  readonly byFree?: boolean;
  /** Weighs by `ttft` and `tps` — the quickest seat goes first. */
  readonly bySpeed?: boolean;
  /** Weighs by `costPerRequest` — the cheapest seat goes first. */
  readonly byPrice?: boolean;
}
