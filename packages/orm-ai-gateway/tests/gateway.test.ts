import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import {
  AiApiKey,
  AiGatewaySetting,
  AiModelPrice,
  AiQuotaPeriod,
  AiRequestLog,
  manifest as gatewayManifest,
  views,
} from '../src/index.js';

const HASH = 'a'.repeat(64);

async function makeDb(): Promise<Knex> {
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
  await installAddons(db, [baseManifest, gatewayManifest]);
  return db;
}

function insertKey(db: Knex, companyId: number, hash: string, name = 'Laptop') {
  return AiApiKey.query(db).insert({
    company_id: companyId,
    name,
    prefix: 'mw_live_abcd',
    hash,
  });
}

function insertPeriod(db: Knex, companyId: number, start = '2026-12-01T00:00:00.000Z') {
  return AiQuotaPeriod.query(db).insert({
    company_id: companyId,
    period_start: start,
    period_end: '2027-01-01T00:00:00.000Z',
    limit_micros: 5_000_000,
  });
}

describe('ai-gateway addon', () => {
  let db: Knex;

  beforeEach(async () => {
    db = await makeDb();
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('installs the gateway models with no seed rows', () => {
    expect(gatewayManifest.name).toBe('ai-gateway');
    expect(gatewayManifest.depends).toEqual(['base']);
    expect(gatewayManifest.models.map((model) => model.modelName)).toEqual([
      AiApiKey.modelName,
      AiQuotaPeriod.modelName,
      AiModelPrice.modelName,
      AiGatewaySetting.modelName,
      AiRequestLog.modelName,
      'ai.rate_limit_window',
      'ai.concurrency_slot',
    ]);
    expect(gatewayManifest.data ?? []).toEqual([]);
  });

  it('creates the three billing tables with the declared columns', async () => {
    const keys = await db('ai_api_keys').columnInfo();
    expect(Object.keys(keys)).toEqual(
      expect.arrayContaining([
        'company_id',
        'name',
        'prefix',
        'hash',
        'scopes',
        'rate_limit_rpm',
        'concurrency_limit',
        'expires_at',
        'revoked_at',
        'last_used_at',
        'created_by',
      ])
    );

    const periods = await db('ai_quota_periods').columnInfo();
    expect(Object.keys(periods)).toEqual(
      expect.arrayContaining([
        'company_id',
        'period_start',
        'period_end',
        'limit_micros',
        'reserved_micros',
        'used_micros',
        'state',
      ])
    );

    const prices = await db('ai_model_prices').columnInfo();
    expect(Object.keys(prices)).toEqual(
      expect.arrayContaining([
        'provider_code',
        'model',
        'input_micros_per_1k',
        'output_micros_per_1k',
        'markup_bps',
        'effective_from',
      ])
    );
  });

  it('stores every money column as an integer', async () => {
    const columns = {
      ...(await db('ai_quota_periods').columnInfo()),
      ...(await db('ai_model_prices').columnInfo()),
    };
    for (const name of [
      'limit_micros',
      'reserved_micros',
      'used_micros',
      'input_micros_per_1k',
      'output_micros_per_1k',
      'markup_bps',
    ]) {
      expect(String(columns[name]?.type).toLowerCase()).toContain('int');
    }
  });

  it('rejects a second key with the same hash', async () => {
    await insertKey(db, 1, HASH);
    await expect(insertKey(db, 1, HASH, 'Duplicate')).rejects.toThrow(/UNIQUE constraint failed/iu);
  });

  it('allows one period per company and refuses a duplicate', async () => {
    const other = await Company.query(db).insertAndFetch({ name: 'Second tenant' });
    await insertPeriod(db, 1);
    await insertPeriod(db, Number(other.id));
    await expect(insertPeriod(db, 1)).rejects.toThrow(/UNIQUE constraint failed/iu);
  });

  it('never renders the key hash in a view', () => {
    expect(views.map((view) => view.model)).toEqual([
      AiApiKey.modelName,
      AiQuotaPeriod.modelName,
      AiModelPrice.modelName,
    ]);
    expect(JSON.stringify(views)).not.toContain('hash');
  });

  it('keeps keys scoped to their company', async () => {
    const other = await Company.query(db).insertAndFetch({ name: 'Third tenant' });
    await insertKey(db, 1, HASH, 'Mine');
    await insertKey(db, Number(other.id), 'b'.repeat(64), 'Theirs');
    const mine = await AiApiKey.query(db).where({ company_id: 1 });
    expect(mine).toHaveLength(1);
    expect(mine[0]?.name).toBe('Mine');
  });

  it('stores routing metadata without a prompt column', async () => {
    const columns = await db('ai_request_logs').columnInfo();
    expect(Object.keys(columns)).not.toContain('prompt');
    expect(Object.keys(columns)).not.toContain('response');
    await AiRequestLog.query(db).insertAndFetch({
      company_id: 1,
      request_digest: 'b'.repeat(64),
      provider_code: 'alpha',
      attempt: 2,
      outcome: 'failed',
      error_class: 'timeout',
      latency_ms: 321,
    });
    const row = await db('ai_request_logs').first('*');
    expect(row).toMatchObject({
      outcome: 'failed',
      error_class: 'timeout',
      latency_ms: 321,
    });
  });

  it('keeps one opt-in setting per company with a 30-day default', async () => {
    const row = await AiGatewaySetting.query(db).insertAndFetch({ company_id: 1 });
    expect(row.request_logs_enabled).toBe(false);
    expect(row.retention_days).toBe(30);
    await expect(AiGatewaySetting.query(db).insert({ company_id: 1 })).rejects.toThrow(
      /UNIQUE constraint failed/iu
    );
  });

  it('accepts ISO timestamps and keeps them as strings', async () => {
    await insertPeriod(db, 1);
    const row = await db('ai_quota_periods').first('period_start', 'period_end', 'state');
    expect(row.period_start).toBe('2026-12-01T00:00:00.000Z');
    expect(row.period_end).toBe('2027-01-01T00:00:00.000Z');
    expect(row.state).toBe('open');
  });
});
