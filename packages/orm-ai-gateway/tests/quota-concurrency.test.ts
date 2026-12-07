import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '../src/index.js';
import { correct, reserve, setLimit } from '../src/quota.js';

/**
 * The reserve/correct pair runs on every gateway request, so its failure modes are the ones that
 * only appear under load: two requests reading the same remaining budget, two replicas creating
 * the same first period, or a request that spans a month boundary charging the wrong period.
 * These tests exercise those shapes directly rather than trusting a single-threaded pass.
 */
const NOW = new Date('2026-12-15T10:00:00.000Z');

describe('gateway quota concurrency', () => {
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

  it('never reserves past the cap under concurrent workers', async () => {
    const scope = { companyId };
    await setLimit(db, scope, 1_000_000, NOW);

    const results = await Promise.all(
      Array.from({ length: 20 }, () => reserve(db, scope, 50_000, NOW))
    );

    // Exactly twenty 50k reservations fit in 1,000,000 micros. None may fail, none may overshoot.
    expect(results.every((held) => held !== null)).toBe(true);
    const row = await db('ai_quota_periods').where({ company_id: companyId }).first();
    expect(Number(row?.reserved_micros)).toBe(1_000_000);
    expect(Number(row?.reserved_micros)).toBeLessThanOrEqual(Number(row?.limit_micros));
    expect(Number(row?.reserved_micros)).toBeGreaterThanOrEqual(0);
  });

  it('rejects the overflow instead of overshooting', async () => {
    const scope = { companyId };
    await setLimit(db, scope, 1_000_000, NOW);

    const results = await Promise.all(
      Array.from({ length: 25 }, () => reserve(db, scope, 50_000, NOW))
    );

    expect(results.filter((held) => held !== null)).toHaveLength(20);
    const row = await db('ai_quota_periods').where({ company_id: companyId }).first();
    expect(Number(row?.reserved_micros)).toBe(1_000_000);
  });

  it('creates one period when two workers race the first reservation', async () => {
    const scope = { companyId };
    await Promise.all([setLimit(db, scope, 10_000, NOW), setLimit(db, scope, 10_000, NOW)]);

    const rows = await db('ai_quota_periods').where({ company_id: companyId });
    expect(rows).toHaveLength(1);
  });

  it('charges the period that was reserved across a month boundary', async () => {
    const scope = { companyId };
    const lastSecond = new Date('2026-12-31T23:59:59.000Z');
    const nextSecond = new Date('2027-01-01T00:00:01.000Z');

    await setLimit(db, scope, 10_000, lastSecond);
    const held = await reserve(db, scope, 2_000, lastSecond);
    expect(held).not.toBeNull();

    // Correcting after midnight must settle the December reservation, not create January's.
    await correct(db, { ...scope, periodId: held?.periodId ?? 0 }, 2_000, 1_500, nextSecond);

    const december = await db('ai_quota_periods')
      .where({ company_id: companyId, period_start: '2026-12-01T00:00:00.000Z' })
      .first();
    expect(december).toMatchObject({ reserved_micros: 0, used_micros: 1_500 });
    const january = await db('ai_quota_periods')
      .where({ company_id: companyId, period_start: '2027-01-01T00:00:00.000Z' })
      .first();
    expect(january).toBeUndefined();
  });

  it('refuses a correction addressed to another company', async () => {
    const scope = { companyId };
    await setLimit(db, scope, 10_000, NOW);
    const held = await reserve(db, scope, 1_000, NOW);
    const other = Number((await Company.query(db).insertAndFetch({ name: 'Other' })).id);

    await expect(
      correct(db, { companyId: other, periodId: held?.periodId ?? 0 }, 1_000, 1_000, NOW)
    ).rejects.toThrow(/does not belong/u);
  });

  it('rejects a negative balance at the database level', async () => {
    await setLimit(db, { companyId }, 10_000, NOW);
    await expect(
      db('ai_quota_periods').where({ company_id: companyId }).update({ reserved_micros: -1 })
    ).rejects.toThrow(/non-negative/u);
  });
});
