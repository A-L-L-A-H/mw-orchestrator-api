import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '../src/index.js';
import { correct, reserve, setLimit } from '../src/quota.js';

const NOW = new Date('2026-12-15T10:00:00.000Z');

describe('gateway quota', () => {
  let db: Knex;
  let companyId: number;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, gatewayManifest]);
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);
  });
  afterEach(async () => {
    await db.destroy();
  });

  it('creates one period for the current month', async () => {
    const scope = { companyId };
    await setLimit(db, scope, 10_000, NOW);
    const rows = await db('ai_quota_periods').where({ company_id: companyId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      period_start: '2026-12-01T00:00:00.000Z',
      period_end: '2027-01-01T00:00:00.000Z',
      limit_micros: 10_000,
      state: 'open',
    });
  });

  it('raises reserved before dispatch and leaves used untouched', async () => {
    const scope = { companyId };
    await setLimit(db, scope, 10_000, NOW);

    const held = await reserve(db, scope, 1_500, NOW);
    expect(held).toMatchObject({ reservedMicros: 1_500, remainingMicros: 8_500 });
    const row = await db('ai_quota_periods').where({ company_id: companyId }).first();
    expect(row).toMatchObject({ reserved_micros: 1_500, used_micros: 0 });
  });

  it('moves the actual cost from reserved into used on correction', async () => {
    const scope = { companyId };
    await setLimit(db, scope, 10_000, NOW);
    const held = await reserve(db, scope, 2_000, NOW);
    expect(held).not.toBeNull();

    await correct(db, { ...scope, periodId: held?.periodId ?? 0 }, 2_000, 1_250, NOW);
    const row = await db('ai_quota_periods').where({ company_id: companyId }).first();
    expect(row).toMatchObject({ reserved_micros: 0, used_micros: 1_250, state: 'open' });
  });

  it('refuses a reserve when the remaining budget is too small', async () => {
    const scope = { companyId };
    await setLimit(db, scope, 1_000, NOW);

    expect(await reserve(db, scope, 600, NOW)).not.toBeNull();
    // 400 left: a second 600 reserve must not push the period over the cap.
    expect(await reserve(db, scope, 600, NOW)).toBeNull();
    const row = await db('ai_quota_periods').where({ company_id: companyId }).first();
    expect(row?.reserved_micros).toBe(600);
  });

  it('marks a period exhausted when used reaches the limit', async () => {
    const scope = { companyId };
    await setLimit(db, scope, 1_000, NOW);
    const held = await reserve(db, scope, 1_000, NOW);

    await correct(db, { ...scope, periodId: held?.periodId ?? 0 }, 1_000, 1_000, NOW);
    const row = await db('ai_quota_periods').where({ company_id: companyId }).first();
    expect(row?.state).toBe('exhausted');
    expect(await reserve(db, scope, 1, NOW)).toBeNull();
  });

  it('never leaves a negative reserve', async () => {
    const scope = { companyId };
    await setLimit(db, scope, 5_000, NOW);
    const held = await reserve(db, scope, 500, NOW);
    // A correction for a larger reservation than was made must clamp, not go negative.
    await correct(db, { ...scope, periodId: held?.periodId ?? 0 }, 900, 100, NOW);
    const row = await db('ai_quota_periods').where({ company_id: companyId }).first();
    expect(row?.reserved_micros).toBeGreaterThanOrEqual(0);
  });

  it('reserves nothing on an unfunded period', async () => {
    expect(await reserve(db, { companyId }, 1, NOW)).toBeNull();
    const row = await db('ai_quota_periods').where({ company_id: companyId }).first();
    expect(row?.reserved_micros).toBe(0);
  });

  it('rejects invalid amounts', async () => {
    const scope = { companyId };
    await expect(reserve(db, scope, -1, NOW)).rejects.toThrow(/non-negative/u);
    await expect(reserve(db, scope, 1.5, NOW)).rejects.toThrow(/integer/u);
    await expect(correct(db, { ...scope, periodId: 1 }, -1, 0, NOW)).rejects.toThrow(
      /non-negative/u
    );
  });
});
