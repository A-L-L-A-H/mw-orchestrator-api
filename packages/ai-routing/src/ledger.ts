import type { BreakerConfig, BudgetConfig } from './types.js';
import { DEFAULT_COOLDOWN_MS, DEFAULT_FAILURE_THRESHOLD } from './types.js';

export interface Ledger {
  tryConsume(providerId: string, cost: number): boolean;
  totalRequests(): number;
  totalCost(): number;
}

export function createLedger(budget: BudgetConfig | undefined): Ledger {
  let requests = 0;
  let cost = 0;

  return {
    tryConsume(_providerId: string, amount: number): boolean {
      if (!budget) {
        requests += 1;
        cost += amount;
        return true;
      }
      if (requests + 1 > budget.maxRequests) return false;
      if (budget.maxCost !== undefined && cost + amount > budget.maxCost) return false;
      requests += 1;
      cost += amount;
      return true;
    },
    totalRequests: () => requests,
    totalCost: () => cost,
  };
}

export interface Breaker {
  allow(providerId: string): boolean;
  success(providerId: string): void;
  fail(providerId: string): void;
  consecutiveFailures(providerId: string): number;
  openUntil(providerId: string): number;
}

interface BreakerState {
  failures: number;
  openUntil: number;
}

export function createBreaker(config: BreakerConfig | undefined, now: () => number): Breaker {
  const threshold = config?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
  const cooldownMs = config?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  const states = new Map<string, BreakerState>();

  function state(providerId: string): BreakerState {
    const existing = states.get(providerId);
    if (existing) return existing;
    const created: BreakerState = { failures: 0, openUntil: 0 };
    states.set(providerId, created);
    return created;
  }

  return {
    allow(providerId: string): boolean {
      if (!config) return true;
      return state(providerId).openUntil <= now();
    },
    success(providerId: string): void {
      const entry = state(providerId);
      entry.failures = 0;
      entry.openUntil = 0;
    },
    fail(providerId: string): void {
      if (!config) return;
      const entry = state(providerId);
      entry.failures += 1;
      if (entry.failures >= threshold) entry.openUntil = now() + cooldownMs;
    },
    consecutiveFailures: (providerId: string) => state(providerId).failures,
    openUntil: (providerId: string) => state(providerId).openUntil,
  };
}
