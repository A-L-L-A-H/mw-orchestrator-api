import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPruneAiLogsHandler } from '../src/jobs/prune-ai-logs.job.js';

describe('prune-ai-logs job', () => {
  let db: Knex;

  beforeEach(async () => {
    db = knex({
      client: 'better-sqlite3',
      connection: { filename: ':memory:' },
      useNullAsDefault: true,
    });
    await db.schema.createTable('ai_gateway_settings', (t) => {
      t.increments('id').primary();
      t.integer('company_id').notNullable();
      t.boolean('request_logs_enabled').notNullable().defaultTo(false);
      t.integer('retention_days').notNullable().defaultTo(30);
    });
    await db.schema.createTable('ai_request_logs', (t) => {
      t.increments('id').primary();
      t.integer('company_id').notNullable();
      t.string('request_digest');
      t.string('created_at').notNullable();
    });
    await db.schema.createTable('ai_usage_events', (t) => {
      t.increments('id').primary();
      t.integer('company_id').notNullable();
      t.integer('cost_micros').notNullable().defaultTo(0);
      t.string('request_digest');
      t.string('created_at').notNullable();
    });
  });

  afterEach(async () => {
    await db.destroy();
  });

  const makeContext = () => ({
    jobId: 1,
    attempt: 1,
    idempotencyKey: 'prune-test',
    env: {} as never,
    signal: new AbortController().signal,
  });

  it('prunes old request logs and clears old usage digests while keeping billing fields', async () => {
    const now = Date.now();
    const daysAgo = (d: number) => new Date(now - d * 24 * 60 * 60 * 1000).toISOString();

    // Company 1 has 7-day retention; Company 2 has no settings row (defaults to 30 days).
    await db('ai_gateway_settings').insert({
      company_id: 1,
      request_logs_enabled: true,
      retention_days: 7,
    });

    await db('ai_request_logs').insert([
      { company_id: 1, request_digest: 'old-1', created_at: daysAgo(10) },
      { company_id: 1, request_digest: 'fresh-1', created_at: daysAgo(2) },
      { company_id: 2, request_digest: 'old-2', created_at: daysAgo(45) },
      { company_id: 2, request_digest: 'fresh-2', created_at: daysAgo(15) },
    ]);

    await db('ai_usage_events').insert([
      { company_id: 1, cost_micros: 500, request_digest: 'u-old-1', created_at: daysAgo(10) },
      { company_id: 1, cost_micros: 250, request_digest: 'u-fresh-1', created_at: daysAgo(2) },
      { company_id: 2, cost_micros: 900, request_digest: 'u-old-2', created_at: daysAgo(45) },
    ]);

    const handler = createPruneAiLogsHandler(db);
    const first = await handler.run(handler.parse({}), makeContext());
    expect(first).toEqual({ deletedLogs: 2, prunedDigests: 2, companies: 2 });

    const remainingLogs = await db('ai_request_logs').select('request_digest').orderBy('id');
    expect(remainingLogs.map((r) => r.request_digest)).toEqual(['fresh-1', 'fresh-2']);

    const usageRows = await db('ai_usage_events')
      .select('cost_micros', 'request_digest')
      .orderBy('id');
    expect(usageRows).toEqual([
      { cost_micros: 500, request_digest: null },
      { cost_micros: 250, request_digest: 'u-fresh-1' },
      { cost_micros: 900, request_digest: null },
    ]);

    // Idempotent on second run.
    const second = await handler.run(handler.parse({}), makeContext());
    expect(second).toEqual({ deletedLogs: 0, prunedDigests: 0, companies: 2 });
  });
});
