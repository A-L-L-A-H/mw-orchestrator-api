import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { AiModelPrice, manifest as gatewayManifest } from '../src/index.js';
import { costMicros, resolvePrice } from '../src/pricing.js';

async function makeDb(): Promise<Knex> {
  const db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
  });
  await installAddons(db, [baseManifest, gatewayManifest]);
  return db;
}

async function price(
  db: Knex,
  effectiveFrom: string,
  input = 1_000,
  output = 2_000,
  markup = 0,
  providerCode = 'alpha',
  model = 'model-a'
) {
  await AiModelPrice.query(db).insert({
    provider_code: providerCode,
    model,
    input_micros_per_1k: input,
    output_micros_per_1k: output,
    markup_bps: markup,
    effective_from: effectiveFrom,
  });
}

describe('resolvePrice', () => {
  let db: Knex;
  beforeEach(async () => {
    db = await makeDb();
  });
  afterEach(async () => {
    await db.destroy();
  });

  it('returns the newest row not in the future', async () => {
    await price(db, '2026-01-01T00:00:00.000Z', 100, 200);
    await price(db, '2026-06-01T00:00:00.000Z', 300, 400);
    await price(db, '2026-12-01T00:00:00.000Z', 900, 900);

    const at = '2026-08-15T00:00:00.000Z';
    expect(await resolvePrice(db, { providerCode: 'alpha', model: 'model-a', at })).toEqual({
      inputMicrosPer1k: 300,
      outputMicrosPer1k: 400,
      markupBps: 0,
    });
  });

  it('returns null before the first row and for an unknown model', async () => {
    await price(db, '2026-06-01T00:00:00.000Z');
    expect(
      await resolvePrice(db, {
        providerCode: 'alpha',
        model: 'model-a',
        at: '2026-01-01T00:00:00.000Z',
      })
    ).toBeNull();
    expect(
      await resolvePrice(db, {
        providerCode: 'alpha',
        model: 'missing',
        at: '2026-08-01T00:00:00.000Z',
      })
    ).toBeNull();
  });

  it('keeps two models priced independently', async () => {
    await price(db, '2026-01-01T00:00:00.000Z', 100, 100, 0, 'alpha', 'model-a');
    await price(db, '2026-01-01T00:00:00.000Z', 500, 500, 0, 'alpha', 'model-b');
    const lookup = { providerCode: 'alpha', at: '2026-08-01T00:00:00.000Z' };
    expect((await resolvePrice(db, { ...lookup, model: 'model-a' }))?.inputMicrosPer1k).toBe(100);
    expect((await resolvePrice(db, { ...lookup, model: 'model-b' }))?.inputMicrosPer1k).toBe(500);
  });
});

describe('costMicros', () => {
  const base = { inputMicrosPer1k: 1_000, outputMicrosPer1k: 2_000, markupBps: 0 };

  it('is zero when no tokens were reported', () => {
    expect(costMicros(base, null, null)).toBe(0);
    expect(costMicros(base, undefined, undefined)).toBe(0);
  });

  it('rounds each component up, not the total', () => {
    // 1 token at 1000/1k = 1; 1 token at 2000/1k = 2.
    expect(costMicros(base, 1, 1)).toBe(3);
    // A fraction that would round down in a float: 1 token at 1/1k = 0.001 micros -> 1.
    expect(costMicros({ ...base, inputMicrosPer1k: 1 }, 1, 0)).toBe(1);
  });

  it('applies markup in basis points after rounding the provider cost', () => {
    // base = 1000 + 2000 = 3000; 10% (1000 bps) -> 3300.
    expect(costMicros({ ...base, markupBps: 1_000 }, 1_000, 1_000)).toBe(3_300);
    // A markup that produces a fraction also rounds up.
    expect(costMicros({ ...base, markupBps: 1 }, 1, 1)).toBe(4);
  });

  it('never returns a fractional or negative amount', () => {
    for (const tokens of [0, 1, 7, 1_000, 123_457]) {
      const value = costMicros(base, tokens, tokens);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
  });
});
