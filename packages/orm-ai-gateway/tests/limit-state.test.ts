import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '../src/index.js';
import { acquireSlot, cleanupLimitState, takeRateWindow } from '../src/limit-state.js';

const NOW = new Date('2026-12-15T10:00:00.000Z').getTime();

describe('shared gateway limiter state', () => {
  let db: Knex;
  let keyId: number;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, gatewayManifest]);
    const company = await Company.query(db).insertAndFetch({ name: 'Limiter Co' });
    keyId = Number(
      (
        await db('ai_api_keys')
          .insert({
            company_id: Number(company.id),
            name: 'limiter',
            prefix: 'mw_live_abcd',
            hash: 'a'.repeat(64),
            scopes: '',
          })
          .returning('id')
      )[0]?.id ?? 1
    );
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('enforces a fixed window shared by every replica', async () => {
    const first = await takeRateWindow(db, keyId, 2, NOW);
    const second = await takeRateWindow(db, keyId, 2, NOW + 1_000);
    const third = await takeRateWindow(db, keyId, 2, NOW + 2_000);
    expect(first).toMatchObject({ allowed: true, remaining: 1 });
    expect(second).toMatchObject({ allowed: true, remaining: 0 });
    expect(third).toMatchObject({ allowed: false, remaining: 0 });

    const next = await takeRateWindow(db, keyId, 2, NOW + 60_000);
    expect(next.allowed).toBe(true);
  });

  it('enforces concurrency and releases slots exactly once', async () => {
    const first = await acquireSlot(db, keyId, 1, 'slot-a', NOW);
    const second = await acquireSlot(db, keyId, 1, 'slot-b', NOW);
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    await first?.();
    await first?.(); // one-shot: never deletes another key's row
    const third = await acquireSlot(db, keyId, 1, 'slot-c', NOW);
    expect(third).not.toBeNull();
    await third?.();
  });

  it('cleans stale state without touching live rows', async () => {
    await takeRateWindow(db, keyId, 5, NOW);
    await db('ai_rate_limit_windows').update({
      window_start: new Date(NOW - 3_600_000).toISOString(),
    });
    const stale = await acquireSlot(db, keyId, 2, 'stale', NOW - 3_600_000);
    expect(stale).not.toBeNull();
    const live = await acquireSlot(db, keyId, 2, 'live', NOW);
    expect(live).not.toBeNull();

    const result = await cleanupLimitState(db, 600_000, NOW);
    expect(result.deletedWindows).toBe(1);
    expect(result.deletedSlots).toBe(1);
    expect(await db('ai_concurrency_slots').where({ slot_id: 'live' }).first()).toBeDefined();
    await live?.();
  });
});
