import { defineAddon, installAppendOnlyTriggers, type Addon } from '@moonwitness/orm';
import { AiUsageEvent } from './models.js';

/**
 * Usage rows are append-only in the database itself. A model-level check would not survive a
 * migration, a direct SQL session, or a future caller that bypasses the model; a trigger does.
 */
const installUsageAppendOnlyGuards: NonNullable<Addon['setup']> = async (trx) => {
  await installAppendOnlyTriggers(trx, 'moonwitness_reject_ai_usage_mutation', [
    {
      table: AiUsageEvent.tableName,
      message: 'AI usage events are append-only',
    },
  ]);
};

/**
 * Upgrade hook for version 0.1.0 -> 0.2.0: widen the `outcome` CHECK to include
 * `pricing_unavailable`. On Postgres the constraint is replaced in-place. On SQLite the table is
 * recreated because SQLite cannot ALTER TABLE ... ADD CHECK. Both paths are idempotent: the
 * Postgres branch checks whether the value already exists in the constraint; the SQLite branch
 * checks whether the new table already accepts the value.
 */
const upgradeOutcomeEnum: NonNullable<Addon['upgrade']>['0.1.0'] = async (trx) => {
  const client = String(trx.client.config.client);
  const table = AiUsageEvent.tableName;
  const enumValues = [
    'generated',
    'timeout',
    'provider_unreachable',
    'invalid_response',
    'budget_exhausted',
    'breaker_open',
    'pricing_unavailable',
  ];

  if (client === 'pg') {
    // Check if the constraint already accepts pricing_unavailable
    const hasValue = await trx.raw(
      `SELECT 1 FROM pg_constraint c
         JOIN pg_class t ON c.conrelid = t.oid
         JOIN pg_namespace n ON t.relnamespace = n.oid
        WHERE n.nspname = 'public' AND t.relname = ? AND c.contype = 'c'
          AND c.conname = 'ai_usage_events_outcome_check'
          AND pg_get_constraintdef(c.oid) LIKE '%pricing_unavailable%'`,
      [table]
    );
    if ((hasValue.rows as unknown[]).length) return;

    await trx.raw(`ALTER TABLE ?? DROP CONSTRAINT IF EXISTS ai_usage_events_outcome_check`, [
      table,
    ]);
    const inList = enumValues.map((v) => `'${v}'`).join(', ');
    await trx.raw(
      `ALTER TABLE ?? ADD CONSTRAINT ai_usage_events_outcome_check CHECK (outcome IN (${inList}))`,
      [table]
    );
    return;
  }

  // SQLite: check if the existing CHECK constraint already includes pricing_unavailable
  // by querying sqlite_master. The enum is stored in the CREATE TABLE sql.
  const tableSql = await trx.raw(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [table]
  );
  const sql = (tableSql as { sql: string }[])[0]?.sql ?? '';
  if (sql.includes('pricing_unavailable')) {
    return;
  }

  // Recreate the table with the wider enum
  const newTable = `${table}_new`;
  await trx.schema.createTable(newTable, (t) => {
    t.increments('id').primary();
    t.boolean('active').notNullable().defaultTo(true);
    t.timestamp('create_date').notNullable().defaultTo(trx.fn.now());
    t.timestamp('write_date').notNullable().defaultTo(trx.fn.now());
    t.integer('create_uid').nullable();
    t.integer('write_uid').nullable();
    t.integer('company_id')
      .notNullable()
      .references('id')
      .inTable('companies')
      .onDelete('RESTRICT');
    t.string('provider_slug').notNullable();
    t.string('model_key').nullable();
    t.string('outcome').notNullable().checkIn(enumValues);
    t.integer('duration_ms').notNullable();
    t.integer('cost_unit').notNullable().defaultTo(0);
    t.integer('api_key_id').nullable().references('id').inTable('ai_api_keys').onDelete('RESTRICT');
    t.string('request_id').nullable();
    t.integer('prompt_tokens').nullable();
    t.integer('completion_tokens').nullable();
    t.integer('cost_micros').notNullable().defaultTo(0);
    t.string('request_digest').notNullable().checkIn(['^[a-f0-9]{64}$']);
    t.boolean('usage_missing').notNullable().defaultTo(false);
    t.unique(['company_id', 'request_id']);
  });
  await trx.raw(
    `INSERT INTO ??
       (id, active, create_date, write_date, create_uid, write_uid, company_id,
        provider_slug, model_key, outcome, duration_ms, cost_unit, api_key_id,
        request_id, prompt_tokens, completion_tokens, cost_micros, request_digest,
        usage_missing)
     SELECT id, active, create_date, write_date, create_uid, write_uid, company_id,
            provider_slug, model_key, outcome, duration_ms, cost_unit, api_key_id,
            request_id, prompt_tokens, completion_tokens, cost_micros, request_digest,
            0
       FROM ??`,
    [newTable, table]
  );
  await trx.schema.dropTable(table);
  await trx.schema.renameTable(newTable, table);
};

/**
 * Upgrade hook for version 0.2.0 -> 0.3.0: cost consolidation.
 * - Backfill cost_micros from cost_unit where cost_micros=0 and cost_unit>0.
 * - cost_unit is now DEPRECATED (kept for legacy read compatibility; will be removed in v2).
 * - Gateway writes only cost_micros (cost_unit set to 0 on insert).
 */
const upgradeCostConsolidation: NonNullable<Addon['upgrade']>['0.2.0'] = async (trx) => {
  const table = AiUsageEvent.tableName;
  const client = String(trx.client.config.client);

  // The usage ledger is append-only by trigger, and that trigger also rejects UPDATE. A data
  // backfill is a migration, not a runtime mutation, so the guard is lifted for the duration of
  // the backfill and restored before the transaction ends. If the backfill fails, the whole
  // transaction rolls back and the guard comes back with it.
  if (client === 'pg') {
    await trx.raw(`DROP TRIGGER IF EXISTS ${table}_append_only ON ${table}`);
  } else {
    await trx.raw(`DROP TRIGGER IF EXISTS ${table}_reject_update`);
    await trx.raw(`DROP TRIGGER IF EXISTS ${table}_reject_delete`);
  }

  // Rows that carry a legacy cost_unit but no cost_micros get the canonical amount backfilled.
  await trx.raw(
    `UPDATE ?? SET cost_micros = cost_unit * 1000000 WHERE cost_micros = 0 AND cost_unit > 0`,
    [table]
  );

  if (client === 'pg') {
    await trx.raw(
      `CREATE TRIGGER ${table}_append_only BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION moonwitness_reject_ai_usage_mutation()`
    );
  } else {
    await trx.raw(
      `CREATE TRIGGER ${table}_reject_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, 'AI usage events are append-only'); END`
    );
    await trx.raw(
      `CREATE TRIGGER ${table}_reject_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'AI usage events are append-only'); END`
    );
  }
};

/**
 * No seed rows and no menu. Usage data is recorded by the runtime and read through the generic
 * model routes; an AI operations dashboard is explicitly out of scope for this add-on.
 */
export const manifest = defineAddon({
  name: 'ai-usage',
  version: '0.3.0',
  depends: ['base', 'ai-gateway'],
  models: [AiUsageEvent],
  setup: installUsageAppendOnlyGuards,
  upgrade: {
    '0.1.0': upgradeOutcomeEnum,
    '0.2.0': upgradeCostConsolidation,
  },
});
