import { installAppendOnlyTriggers } from '@moonwitness/orm';
import type { Knex } from 'knex';

export async function setupProjectAddon(trx: Knex.Transaction): Promise<void> {
  if (
    !(await trx.schema.hasTable('project_webhook_events')) ||
    !(await trx.schema.hasTable('project_sync_logs'))
  ) {
    return;
  }
  await installAppendOnlyTriggers(trx, 'moonwitness_reject_project_append_only_mutation', [
    { table: 'project_webhook_events', message: 'Webhook event records are append-only' },
    { table: 'project_sync_logs', message: 'Sync log records are append-only' },
  ]);
}
