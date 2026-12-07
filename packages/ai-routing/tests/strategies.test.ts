import { describe, expect, it } from 'vitest';
import {
  applyStrategy,
  BUILTIN_STRATEGIES,
  cheapestStrategy,
  findStrategy,
  isStrategyServed,
  orderedStrategy,
  registerStrategy,
  type Seat,
  type Strategy,
} from '../src/index.js';

const SEATS: readonly Seat[] = [
  { key: 'b', priority: 2, costPerRequest: 9 },
  { key: 'a', priority: 1, costPerRequest: 1 },
  { key: 'c', priority: 2, costPerRequest: 5 },
];

function keys(order: readonly number[]): string[] {
  return order.map((index) => SEATS[index]?.key ?? '?');
}

describe('built-in strategies', () => {
  it('orders by priority, breaking ties by key', () => {
    expect(keys(applyStrategy(orderedStrategy, 'providers', SEATS))).toEqual(['a', 'b', 'c']);
  });

  it('orders by cost per request, then priority, then key', () => {
    expect(keys(applyStrategy(cheapestStrategy, 'providers', SEATS))).toEqual(['a', 'c', 'b']);
  });

  it('is served under the three names the runtime knows', () => {
    for (const name of ['priority', 'cheapest', 'round_robin']) {
      expect(isStrategyServed(name)).toBe(true);
      expect(findStrategy(name)).toBe(BUILTIN_STRATEGIES[name]);
    }
  });
});

describe('applyStrategy', () => {
  it('leaves the pool in its listed order when the strategy throws', () => {
    const broken: Strategy = {
      order: () => {
        throw new Error('boom');
      },
    };
    expect(keys(applyStrategy(broken, 'providers', SEATS))).toEqual(['b', 'a', 'c']);
  });

  it('leaves the pool in its listed order when the order is not a permutation', () => {
    const duplicate: Strategy = { order: () => [0, 0, 1] };
    expect(keys(applyStrategy(duplicate, 'providers', SEATS))).toEqual(['b', 'a', 'c']);

    const short: Strategy = { order: () => [0] };
    expect(keys(applyStrategy(short, 'providers', SEATS))).toEqual(['b', 'a', 'c']);

    const outOfRange: Strategy = { order: () => [0, 1, 9] };
    expect(keys(applyStrategy(outOfRange, 'providers', SEATS))).toEqual(['b', 'a', 'c']);
  });
});

describe('registerStrategy', () => {
  it('lets the last registration serve a name, and removal hands it back', () => {
    const first: Strategy = { order: (_pool, seats) => seats.map((_, i) => i) };
    const second: Strategy = { order: (_pool, seats) => [...seats].map((_, i) => i).reverse() };

    const removeFirst = registerStrategy('test-stack', first);
    expect(findStrategy('test-stack')).toBe(first);

    const removeSecond = registerStrategy('test-stack', second);
    expect(findStrategy('test-stack')).toBe(second);

    removeSecond();
    expect(findStrategy('test-stack')).toBe(first);

    removeFirst();
    expect(findStrategy('test-stack')).toBeUndefined();
    expect(isStrategyServed('test-stack')).toBe(false);
  });

  it('ignores a second removal of the same registration', () => {
    const strategy: Strategy = { order: (_pool, seats) => seats.map((_, i) => i) };
    const remove = registerStrategy('test-once', strategy);
    remove();
    remove();
    expect(findStrategy('test-once')).toBeUndefined();
  });
});
