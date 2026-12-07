import { defineAddon, type Addon } from '@moonwitness/orm';
import {
  AiApiKey,
  AiConcurrencySlot,
  AiGatewaySetting,
  AiModelPrice,
  AiQuotaPeriod,
  AiRateLimitWindow,
  AiRequestLog,
} from './models.js';

/**
 * The quota counter is guarded twice: the code clamps in one statement, and the database refuses
 * a negative balance outright. A CHECK is part of the table definition, so on PostgreSQL it is
 * added with an idempotent `ALTER TABLE`; SQLite cannot add a CHECK to an existing table, so the
 * same invariant is enforced by a pair of triggers. Either way a future caller that bypasses
 * `quota.ts` still cannot drive the balance negative.
 */
const installQuotaBalanceGuards: NonNullable<Addon['setup']> = async (trx) => {
  if (trx.client.config.client === 'pg') {
    const exists = await trx.raw(
      "select 1 from pg_constraint where conname = 'ai_quota_periods_balance_check'"
    );
    if (!(exists.rows as unknown[]).length) {
      await trx.raw(
        'ALTER TABLE ?? ADD CONSTRAINT ?? CHECK (reserved_micros >= 0 AND used_micros >= 0)',
        [AiQuotaPeriod.tableName, 'ai_quota_periods_balance_check']
      );
    }
    return;
  }
  // SQLite trigger bodies may not reference bound parameters, so the literals are inlined.
  // Both values are compile-time constants in this file, never user input.
  const message = 'AI quota balances must be non-negative';
  const table = AiQuotaPeriod.tableName;
  await trx.raw(
    `CREATE TRIGGER IF NOT EXISTS mw_ai_quota_periods_balance_insert
       BEFORE INSERT ON ${table} FOR EACH ROW
       WHEN NEW.reserved_micros < 0 OR NEW.used_micros < 0
       BEGIN SELECT RAISE(ABORT, '${message}'); END`
  );
  await trx.raw(
    `CREATE TRIGGER IF NOT EXISTS mw_ai_quota_periods_balance_update
       BEFORE UPDATE ON ${table} FOR EACH ROW
       WHEN NEW.reserved_micros < 0 OR NEW.used_micros < 0
       BEGIN SELECT RAISE(ABORT, '${message}'); END`
  );
};

/**
 * Gateway billing state, installed before the usage ledger so a usage row can carry a key id.
 *
 * No seed rows and no generic model access on purpose. A price list and a spend ceiling are
 * operator data, and a key row is a credential: all three are written by the admin routes and read
 * by the gateway, never through the generic REST or JSON-RPC surface. That is also why this addon
 * declares no `ModelAccess` grants. A model that is not granted is denied by default, which is the
 * correct posture for a table whose hash column must never leave the process.
 */
export const manifest = defineAddon({
  name: 'ai-gateway',
  version: '0.2.0',
  depends: ['base'],
  models: [
    AiApiKey,
    AiQuotaPeriod,
    AiModelPrice,
    AiGatewaySetting,
    AiRequestLog,
    AiRateLimitWindow,
    AiConcurrencySlot,
  ],
  setup: installQuotaBalanceGuards,
});
