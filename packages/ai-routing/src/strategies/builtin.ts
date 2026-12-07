import type { Seat } from './seat.js';
import type { Strategy } from './strategy.js';
import { registerStrategy } from './registry.js';

/** The default priority a seat has when it names none. */
const DEFAULT_PRIORITY = 100;

/**
 * `priority` — the order the seats were listed in, with the lowest priority number first.
 *
 * Ties break by the seat's key so the order is stable across requests.
 */
export const orderedStrategy: Strategy = {
  order: (_pool, seats) =>
    seats
      .map((seat, index) => ({ seat, index }))
      .sort(
        (left, right) =>
          (left.seat.priority ?? DEFAULT_PRIORITY) - (right.seat.priority ?? DEFAULT_PRIORITY) ||
          left.seat.key.localeCompare(right.seat.key)
      )
      .map((entry) => entry.index),
};

/**
 * `cheapest` — the lowest cost per request first, then by priority, then by key.
 *
 * A seat with no known cost sorts as 0, matching the runtime's own ledger,
 * which charges an unpriced provider nothing.
 */
export const cheapestStrategy: Strategy = {
  byPrice: true,
  order: (_pool, seats) =>
    seats
      .map((seat, index) => ({ seat, index }))
      .sort(
        (left, right) =>
          (left.seat.costPerRequest ?? 0) - (right.seat.costPerRequest ?? 0) ||
          (left.seat.priority ?? DEFAULT_PRIORITY) - (right.seat.priority ?? DEFAULT_PRIORITY) ||
          left.seat.key.localeCompare(right.seat.key)
      )
      .map((entry) => entry.index),
};

/**
 * `round_robin` — the seats are rotated by the runtime's cursor.
 *
 * The rotation itself lives in the runtime, which owns the cursor; this
 * strategy only says that the pool is rotated rather than sorted.
 */
export const roundStrategy: Strategy = {
  order: (_pool, seats) => seats.map((_, index) => index),
};

/** The strategies MoonWitness serves by name. */
export const BUILTIN_STRATEGIES: Readonly<Record<string, Strategy>> = {
  priority: orderedStrategy,
  cheapest: cheapestStrategy,
  round_robin: roundStrategy,
};

/** Registers the built-in strategies. Called once when the package loads. */
export function registerBuiltinStrategies(): void {
  for (const [name, strategy] of Object.entries(BUILTIN_STRATEGIES)) {
    registerStrategy(name, strategy);
  }
}
