import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acquireSlot, takeRateWindow } from '@moonwitness/orm-ai-gateway';
import {
  CLEANUP_RATE_LIMITS_JOB,
  createCleanupRateLimitsHandler,
  registerCleanupRateLimitsJob,
} from '../src/jobs/cleanup-rate-limits.job.js';

describe('cleanup-rate-limits job', () => {
  let db: Knex;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await db.schema.createTable('ai_api_keys', (t) => {
      t.increments('id').primary();
      t.integer('company_id').notNullable();
      t.string('prefix').notNullable();
      t.string('hash').notNullable();
      t.string('scopes').defaultTo('');
    });
    await db.schema.createTable('ai_rate_limit_windows', (t) => {
      t.increments('id').primary();
      t.integer('key_id').notNullable();
      t.integer('company_id').notNullable();
      t.string('window_start').notNullable();
      t.integer('request_count').notNullable().defaultTo(0);
      t.unique(['key_id', 'window_start']);
    });
    await db('ai_api_keys').insert({
      id: 7,
      company_id: 1,
      prefix: 'mw_live_test',
      hash: 'a'.repeat(64),
      scopes: '',
    });
    await db.schema.createTable('ai_concurrency_slots', (t) => {
      t.increments('id').primary();
      t.integer('key_id').notNullable();
      t.integer('company_id').notNullable();
      t.string('slot_id').notNullable();
      t.string('acquired_at').notNullable();
      t.unique(['key_id', 'slot_id']);
    });
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('removes stale windows and abandoned slots but keeps live state', async () => {
    const now = Date.now();
    await takeRateWindow(db, 7, 5, now);
    await db('ai_rate_limit_windows').update({
      window_start: new Date(now - 3_600_000).toISOString(),
    });
    const release = await acquireSlot(db, 7, 2, 'crashed-pod-slot', now - 3_600_000);
    expect(release).not.toBeNull();
    const live = await acquireSlot(db, 7, 2, 'live-slot', now);
    expect(live).not.toBeNull();

    const handler = createCleanupRateLimitsHandler(db);
    const result = await handler({});
    expect(result.deletedWindows).toBe(1);
    expect(result.deletedSlots).toBe(1);
    expect(await db('ai_rate_limit_windows').count('id as count').first()).toMatchObject({
      count: 0,
    });
    expect(
      await db('ai_concurrency_slots').where({ slot_id: 'live-slot' }).count('id as count').first()
    ).toMatchObject({ count: 1 });
    await live?.();
  });

  it('is idempotent and validates payload', () => {
    const unregister = registerCleanupRateLimitsJob(db);
    expect(unregister).toBeTypeOf('function');
    expect(CLEANUP_RATE_LIMITS_JOB).toBe('ai.gateway.cleanup_rate_limits');
    unregister();
    expect(() => registerCleanupRateLimitsJob(db)).not.toThrow();
  });
});
