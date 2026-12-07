import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { AiUsageEvent, manifest as usageManifest } from '../src/index.js';

const enumValues = [
  'generated',
  'timeout',
  'provider_unreachable',
  'invalid_response',
  'budget_exhausted',
  'breaker_open',
  'pricing_unavailable',
];

async function makeDb(version: string = '0.2.0'): Promise<Knex> {
  const db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
    pool: {
      afterCreate(
        connection: { pragma(sql: string): unknown },
        done: (error: Error | null, connection: unknown) => void
      ) {
        connection.pragma('foreign_keys = ON');
        done(null, connection);
      },
    },
  });
  const manifests = [baseManifest, gatewayManifest];
  const usageManifestCopy = {
    ...usageManifest,
    version,
  };
  manifests.push(usageManifestCopy);
  await installAddons(db, manifests);
  return db;
}

async function seedCompany(db: Knex): Promise<number> {
  return Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);
}

async function insertUsage(db: Knex, companyId: number, outcome: string): Promise<void> {
  await db('ai_usage_events').insert({
    company_id: companyId,
    provider_slug: 'test',
    outcome,
    duration_ms: 12,
    cost_unit: 1,
    cost_micros: 1_000,
    request_digest: 'a'.repeat(64),
  });
}

describe('ai-usage outcome enum upgrade', () => {
  let db: Knex;

  afterEach(async () => {
    await db?.destroy();
  });

  it('fresh install at 0.2.0 accepts all 7 outcome values', async () => {
    db = await makeDb('0.2.0');
    const companyId = await seedCompany(db);

    for (const outcome of enumValues) {
      await expect(insertUsage(db, companyId, outcome)).resolves.toBeUndefined();
    }

    const rows = await db('ai_usage_events').where({ company_id: companyId });
    expect(rows).toHaveLength(enumValues.length);
  });

  it('upgrade from 0.1.0 to 0.2.0 accepts pricing_unavailable', async () => {
    // First install at 0.1.0 (without pricing_unavailable in the enum)
    db = await makeDb('0.1.0');
    const companyId = await seedCompany(db);

    // Insert some data with old outcomes
    await insertUsage(db, companyId, 'generated');
    await insertUsage(db, companyId, 'timeout');

    // Now upgrade to 0.2.0 by calling installAddons again on the SAME DB connection
    const upgradedManifest = { ...usageManifest, version: '0.2.0' };
    await installAddons(db, [baseManifest, gatewayManifest, upgradedManifest]);

    // The new value should now be accepted
    await expect(insertUsage(db, companyId, 'pricing_unavailable')).resolves.toBeUndefined();

    const rows = await db('ai_usage_events').where({ company_id: companyId });
    expect(rows).toHaveLength(3);
    expect(rows.some((r) => r.outcome === 'pricing_unavailable')).toBe(true);
  });

  it('upgrade is idempotent: running twice does not error', async () => {
    db = await makeDb('0.1.0');
    const companyId = await seedCompany(db);
    await insertUsage(db, companyId, 'generated');

    // First upgrade
    const upgradedManifest = { ...usageManifest, version: '0.2.0' };
    await installAddons(db, [baseManifest, gatewayManifest, upgradedManifest]);
    await insertUsage(db, companyId, 'pricing_unavailable');

    // Second upgrade (idempotent)
    await installAddons(db, [baseManifest, gatewayManifest, upgradedManifest]);
    await insertUsage(db, companyId, 'pricing_unavailable');

    const rows = await db('ai_usage_events').where({ company_id: companyId });
    expect(rows.filter((r) => r.outcome === 'pricing_unavailable')).toHaveLength(2);
  });

  it('manifest version is 0.3.0', () => {
    expect(usageManifest.version).toBe('0.3.0');
  });
});
