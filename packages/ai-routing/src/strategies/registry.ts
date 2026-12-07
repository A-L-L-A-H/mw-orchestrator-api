import type { Seat } from './seat.js';
import type { Strategy } from './strategy.js';

/**
 * The strategy registry: a routing name to the strategy serving it.
 *
 * Registering a name twice stacks: the last one serves until it is removed.
 * That mirrors Magpie's own registry, where a plugin may take over a routing
 * name the core already serves and hand it back when it unloads.
 *
 * Reference: `internal/routes/routes.go:161` in `github.com/yetone/magpie` (MIT).
 */
export type { Seat } from './seat.js';

export type { Strategy } from './strategy.js';

/** One global registry mapping routing names to their strategies. */
const registry = new Map<string, Strategy[]>();

/** Registers the strategy serving `routing`. Returns a function that removes it again. */
export function registerStrategy(routing: string, strategy: Strategy): () => void {
  const stack = registry.get(routing);
  if (stack) {
    stack.push(strategy);
  } else {
    registry.set(routing, [strategy]);
  }
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const current = registry.get(routing);
    if (!current) return;
    const index = current.lastIndexOf(strategy);
    if (index >= 0) current.splice(index, 1);
    if (current.length === 0) registry.delete(routing);
  };
}

/** The strategy serving `routing`, if any. The last one registered serves. */
export function findStrategy(routing: string): Strategy | undefined {
  const stack = registry.get(routing);
  if (!stack || stack.length === 0) return undefined;
  return stack[stack.length - 1];
}

/** Whether a routing name is served now. */
export function isStrategyServed(routing: string): boolean {
  return findStrategy(routing) !== undefined;
}

/**
 * The order a strategy gives a pool, checked.
 *
 * An order that is not a permutation of the seats' indexes, or a strategy
 * that throws, leaves them in their listed order. A strategy only orders, so
 * failing it fails open: every route is still tried.
 */
export function applyStrategy(
  strategy: Strategy,
  pool: string,
  seats: readonly Seat[]
): readonly number[] {
  const identity = seats.map((_, index) => index);
  let order: readonly number[];
  try {
    order = strategy.order(pool, seats);
  } catch {
    return identity;
  }
  if (!Array.isArray(order) || order.length !== seats.length) return identity;
  const seen = new Set<number>();
  for (const index of order) {
    if (!Number.isInteger(index) || index < 0 || index >= seats.length || seen.has(index)) {
      return identity;
    }
    seen.add(index);
  }
  return order;
}
