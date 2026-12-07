import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installAddons } from '@moonwitness/orm';
import { Company, manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as gatewayManifest } from '@moonwitness/orm-ai-gateway';
import { manifest as usageManifest } from '@moonwitness/orm-ai-usage';
import { createGatewayUsageRecorder, type GatewayUsageEvent } from '../src/ai/gateway-usage.js';
import { issueGatewayKey } from '../src/ai/gateway-keys.js';

async function makeDb(): Promise<Knex> {
  const db = knex({
    client: 'better-sqlite3',
    connection: { filename: ':memory:' },
    useNullAsDefault: true,
  });
  await installAddons(db, [baseManifest, gatewayManifest, usageManifest]);
  return db;
}

async function createTestKey(db: Knex, companyId: number): Promise<number> {
  const { issued, id } = await issueGatewayKey(db, { companyId, userId: 1 }, { name: 'Test key' });
  return id;
}

function event(overrides: Partial<GatewayUsageEvent> = {}): GatewayUsageEvent {
  return {
    apiKeyId: 7,
    requestId: 'req_abc',
    providerCode: 'alpha',
    model: 'model-x',
    promptTokens: 11,
    completionTokens: 7,
    costMicros: 1_500,
    outcome: 'generated',
    durationMs: 42,
    requestDigest: 'a'.repeat(64),
    ...overrides,
  };
}

describe('gateway usage recorder', () => {
  let db: Knex;
  let companyId: number;
  let keyId: number;

  beforeEach(async () => {
    db = await makeDb();
    companyId = Number((await Company.query(db).insertAndFetch({ name: 'Acme' })).id);
    keyId = await createTestKey(db, companyId);
  });
  afterEach(async () => {
    await db.destroy();
  });

  it('writes exactly one row per event with the gateway billing columns', async () => {
    const recorder = createGatewayUsageRecorder({ db, companyId });
    recorder.record(event({ apiKeyId: keyId }));
    await recorder.flush();

    const rows = await db('ai_usage_events').select();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      company_id: companyId,
      api_key_id: keyId,
      request_id: 'req_abc',
      provider_slug: 'alpha',
      model_key: 'model-x',
      prompt_tokens: 11,
      completion_tokens: 7,
      cost_micros: 1_500,
      outcome: 'generated',
      duration_ms: 42,
      request_digest: 'a'.repeat(64),
    });
  });

  it('writes null token counts and zero cost when the provider reported no usage', async () => {
    const recorder = createGatewayUsageRecorder({ db, companyId });
    recorder.record(
      event({ apiKeyId: keyId, promptTokens: null, completionTokens: null, costMicros: 0 })
    );
    await recorder.flush();

    const row = await db('ai_usage_events').first();
    expect(row).toMatchObject({
      prompt_tokens: null,
      completion_tokens: null,
      cost_micros: 0,
      outcome: 'generated',
    });
  });

  it('does not store prompt or response text anywhere', async () => {
    const recorder = createGatewayUsageRecorder({ db, companyId });
    recorder.record(event({ apiKeyId: keyId }));
    await recorder.flush();

    const row = await db('ai_usage_events').first();
    const stored = JSON.stringify(row);
    expect(stored).not.toContain('halo');
    expect(Object.keys(row as object)).not.toEqual(
      expect.arrayContaining(['prompt', 'response', 'text'])
    );
  });

  it('keeps a failed insert from stopping later rows', async () => {
    const recorder = createGatewayUsageRecorder({ db, companyId });
    // First event with invalid key ID - FK will reject
    recorder.record(event({ apiKeyId: 999 }));
    // Second event with valid key ID - should succeed
    recorder.record(event({ apiKeyId: keyId, requestId: 'req_second' }));
    await recorder.flush();

    const rows = await db('ai_usage_events').orderBy('id');
    // The first insert fails (FK violation), the second succeeds
    expect(rows).toHaveLength(1);
    expect(rows[0]?.request_id).toBe('req_second');
    expect(rows[0]?.api_key_id).toBe(keyId);
  });

  it('records failed outcomes without altering their meaning', async () => {
    const recorder = createGatewayUsageRecorder({ db, companyId });
    recorder.record(event({ apiKeyId: keyId, outcome: 'budget_exhausted', costMicros: 0 }));
    await recorder.flush();
    expect((await db('ai_usage_events').first())?.outcome).toBe('budget_exhausted');
  });

  it('deduplicates identical request IDs: one row, one charge', async () => {
    const errors: unknown[] = [];
    const recorder = createGatewayUsageRecorder({ db, companyId, onError: (e) => errors.push(e) });
    recorder.record(event({ apiKeyId: keyId, requestId: 'idem-key-1', costMicros: 4_200 }));
    recorder.record(event({ apiKeyId: keyId, requestId: 'idem-key-1', costMicros: 4_200 }));
    await recorder.flush();

    const rows = await db('ai_usage_events').select();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.cost_micros).toBe(4_200);
    expect(errors).toHaveLength(1);
    expect(String((errors[0] as Error).message)).toContain('Duplicate request_id');
  });

  it('logs usage_missing and estimated cost when provider omits usage', async () => {
    const missing: { requestId: string; estimatedCostMicros: number }[] = [];
    const recorder = createGatewayUsageRecorder({
      db,
      companyId,
      onUsageMissing: (e) => missing.push(e),
    });
    recorder.record(
      event({
        apiKeyId: keyId,
        requestId: 'missing-usage-1',
        promptTokens: null,
        completionTokens: null,
        costMicros: 3_000,
        usageMissing: true,
      })
    );
    await recorder.flush();

    const row = await db('ai_usage_events').where({ request_id: 'missing-usage-1' }).first();
    expect(row).toMatchObject({ usage_missing: 1, cost_micros: 3_000 });
    expect(missing).toEqual([{ requestId: 'missing-usage-1', estimatedCostMicros: 3_000 }]);
  });
});
