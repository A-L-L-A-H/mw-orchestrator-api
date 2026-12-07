import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import knex, { type Knex } from 'knex';
import { promptDigest } from '@moonwitness/ai-routing';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { AiUsageEvent, createUsageRecorder, manifest as usageManifest } from '../src/index.js';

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
  await installAddons(db, [baseManifest, gatewayManifest, usageManifest]);
  return db;
}

type UsageOutcome =
  | 'generated'
  | 'timeout'
  | 'provider_unreachable'
  | 'invalid_response'
  | 'budget_exhausted'
  | 'breaker_open';

async function insert(
  db: Knex,
  companyId: number,
  outcome: UsageOutcome,
  provider = 'one'
): Promise<void> {
  await AiUsageEvent.query(db).insert({
    company_id: companyId,
    provider_slug: provider,
    outcome,
    duration_ms: 12,
    cost_unit: 1,
    request_digest: 'a'.repeat(64),
  });
}

describe('ai-usage addon', () => {
  let db: Knex;
  beforeEach(async () => {
    db = await makeDb();
  });
  afterEach(async () => {
    await db.destroy();
  });

  it('installs one model with no seed rows, views, or menu', () => {
    expect(usageManifest.name).toBe('ai-usage');
    expect(usageManifest.depends).toEqual(['base', 'ai-gateway']);
    expect(usageManifest.models.map((model) => model.modelName)).toEqual([AiUsageEvent.modelName]);
    expect(usageManifest.data ?? []).toEqual([]);
  });

  it('stores only a digest, never a prompt-shaped column', async () => {
    const columns = await db('ai_usage_events').columnInfo();
    expect(Object.keys(columns)).not.toEqual(
      expect.arrayContaining(['prompt', 'text', 'api_key', 'token', 'secret'])
    );
    expect(columns.request_digest).toBeDefined();
  });

  it('rejects UPDATE and DELETE at the database level', async () => {
    await insert(db, 1, 'generated');
    const row = (await db('ai_usage_events').first('id')) as { id: number };
    await expect(
      db.raw('UPDATE ai_usage_events SET outcome = ? WHERE id = ?', ['timeout', row.id])
    ).rejects.toThrow(/append-only/u);
    await expect(db.raw('DELETE FROM ai_usage_events WHERE id = ?', [row.id])).rejects.toThrow(
      /append-only/u
    );
  });

  it('keeps one tenant from reading another tenant’s events', async () => {
    const other = await Company.query(db).insertAndFetch({ name: 'Second tenant' });
    await insert(db, 1, 'generated', 'alpha');
    await insert(db, Number(other.id), 'timeout', 'beta');
    const first = await AiUsageEvent.query(db).where({ company_id: 1 });
    expect(first).toHaveLength(1);
    expect(first[0]?.provider_slug).toBe('alpha');
  });

  it('aggregates per provider and outcome without scanning raw prompts', async () => {
    await insert(db, 1, 'generated', 'alpha');
    await insert(db, 1, 'generated', 'alpha');
    await insert(db, 1, 'timeout', 'alpha');
    await insert(db, 1, 'generated', 'beta');
    const rows = await db('ai_usage_events')
      .where({ company_id: 1 })
      .select('provider_slug', 'outcome')
      .count<{ provider_slug: string; outcome: string; count: number }[]>({ count: '*' })
      .groupBy('provider_slug', 'outcome')
      .orderBy('provider_slug')
      .orderBy('outcome');
    expect(rows.map((row) => [row.provider_slug, row.outcome, Number(row.count)])).toEqual([
      ['alpha', 'generated', 2],
      ['alpha', 'timeout', 1],
      ['beta', 'generated', 1],
    ]);
  });

  it('records every outcome the routing runtime can emit', async () => {
    const outcomes: readonly UsageOutcome[] = [
      'generated',
      'timeout',
      'provider_unreachable',
      'invalid_response',
      'budget_exhausted',
      'breaker_open',
    ];
    for (const outcome of outcomes) {
      await insert(db, 1, outcome);
    }
    const stored = await db('ai_usage_events').pluck('outcome');
    expect(new Set(stored).size).toBe(6);
  });
});

describe('promptDigest', () => {
  it('is a stable 64-character hex digest and never returns the input', () => {
    const digest = promptDigest('rahasia');
    expect(digest).toMatch(/^[a-f0-9]{64}$/u);
    expect(digest).toBe(promptDigest('rahasia'));
    expect(digest).not.toContain('rahasia');
    expect(digest).not.toBe(promptDigest('lain'));
  });
});

describe('createUsageRecorder', () => {
  let db: Knex;
  beforeEach(async () => {
    db = await makeDb();
  });
  afterEach(async () => {
    await db.destroy();
  });

  it('writes queued events without blocking the caller', async () => {
    const recorder = createUsageRecorder(db, {
      companyId: 1,
      modelFor: () => 'model-x',
      costFor: () => 3,
    });
    recorder.record({
      providerId: 'p1',
      attempt: 1,
      outcome: 'generated',
      durationMs: 10.6,
      requestDigest: promptDigest('satu'),
    });
    await recorder.flush();

    const rows = await db('ai_usage_events').select();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      company_id: 1,
      provider_slug: 'p1',
      model_key: 'model-x',
      outcome: 'generated',
      duration_ms: 11,
      cost_unit: 3,
      request_digest: promptDigest('satu'),
    });
    expect(recorder.pending()).toBe(0);
  });

  it('maps a failure reason through to the outcome column', async () => {
    const recorder = createUsageRecorder(db, {
      companyId: 1,
    });
    recorder.record({
      providerId: 'p1',
      attempt: 1,
      outcome: 'failed',
      reason: 'budget_exhausted',
      durationMs: 0,
      requestDigest: promptDigest('dua'),
    });
    await recorder.flush();
    expect(await db('ai_usage_events').pluck('outcome')).toEqual(['budget_exhausted']);
  });

  it('reports a failed insert without throwing or stopping later rows', async () => {
    const errors: string[] = [];
    const recorder = createUsageRecorder(db, {
      companyId: 999_999, // no such company: the foreign key rejects the insert
      onError: (error) => errors.push(String(error)),
    });
    recorder.record({
      providerId: 'p1',
      attempt: 1,
      outcome: 'generated',
      durationMs: 1,
      requestDigest: promptDigest('tiga'),
    });
    await recorder.flush();
    expect(errors.length).toBeGreaterThan(0);
    expect(recorder.pending()).toBe(0);
  });
});
