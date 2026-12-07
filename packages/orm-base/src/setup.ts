import { installAppendOnlyTriggers } from '@moonwitness/orm';
import type { Knex } from 'knex';

export async function setupBaseAddon(trx: Knex.Transaction): Promise<void> {
  if (!(await trx.schema.hasTable('audit_logs'))) {
    return;
  }
  await installAppendOnlyTriggers(trx, 'moonwitness_reject_base_append_only_mutation', [
    { table: 'audit_logs', message: 'Audit log records are append-only' },
  ]);
}
