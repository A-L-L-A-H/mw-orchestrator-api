import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { AiUsageEvent } from '../src/models.js';
import { manifest as usageManifest } from '../src/manifest.js';

describe('cost consolidation upgrade', () => {
  let db: Knex;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await installAddons(db, [baseManifest, gatewayManifest, usageManifest]);
  });

  afterEach(async () => {
    await db.destroy();
  });

  it('backfills cost_micros from cost_unit on upgrade from 0.2.0', async () => {
    // Simulate v0.2.0 data: cost_unit = 5, cost_micros = 0
    await db('ai_usage_events').insert([
      {
        company_id: 1,
        provider_slug: 'openai',
        model_key: 'gpt-4',
        outcome: 'generated',
        duration_ms: 100,
        cost_unit: 5,
        cost_micros: 0,
        request_id: 'req-1',
        request_digest: 'a'.repeat(64),
        usage_missing: false,
      },
      {
        company_id: 1,
        provider_slug: 'anthropic',
        model_key: 'claude-3',
        outcome: 'generated',
        duration_ms: 200,
        cost_unit: 0,
        cost_micros: 2500000,
        request_id: 'req-2',
        request_digest: 'b'.repeat(64),
        usage_missing: false,
      },
      {
        company_id: 1,
        provider_slug: 'openai',
        model_key: 'gpt-3.5',
        outcome: 'generated',
        duration_ms: 50,
        cost_unit: 0,
        cost_micros: 0,
        request_id: 'req-3',
        request_digest: 'c'.repeat(64),
        usage_missing: false,
      },
    ]);

    // Import and run the upgrade hook
    const upgradeHook = usageManifest.upgrade?.['0.2.0'];
    expect(upgradeHook).toBeDefined();
    await db.transaction((trx) => upgradeHook!(trx));

    // Verify backfill
    const rows = await db('ai_usage_events').select('cost_unit', 'cost_micros').orderBy('id');
    expect(rows[0].cost_micros).toBe(5_000_000); // 5 * 1_000_000
    expect(rows[1].cost_micros).toBe(2_500_000); // unchanged (already had cost_micros)
    expect(rows[2].cost_micros).toBe(0); // unchanged (both zero)
  });

  it('gateway writes cost_micros only (cost_unit = 0)', async () => {
    await db('ai_usage_events').insert({
      company_id: 1,
      provider_slug: 'openai',
      model_key: 'gpt-4',
      outcome: 'generated',
      duration_ms: 100,
      cost_unit: 0,
      cost_micros: 1_234_567,
      request_id: 'req-gateway',
      request_digest: 'd'.repeat(64),
      usage_missing: false,
    });

    const row = await db('ai_usage_events').where({ request_id: 'req-gateway' }).first();
    expect(row!.cost_micros).toBe(1_234_567);
    expect(row!.cost_unit).toBe(0);
  });
});
