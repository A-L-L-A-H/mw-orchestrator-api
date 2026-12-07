import type { Knex } from 'knex';

/** One table to protect, with the exact error message an UPDATE/DELETE should produce. */
export interface AppendOnlyTable {
  readonly table: string;
  readonly message: string;
}

// Table names are interpolated into a PostgreSQL function body, so they cannot go through
// Knex's identifier binding there. Restrict them to what a SQL identifier may legally be.
const SAFE_TABLE = /^[a-z_][a-z0-9_]*$/u;

function quoteLiteral(value: string): string {
  return value.replace(/'/gu, "''");
}

/**
 * Installs UPDATE/DELETE triggers on append-only tables, on both supported backends.
 *
 * The rule is enforced in the database, not in a model hook: an append-only table is one that
 * must survive a direct SQL session, a migration, or a bug in a future caller. A model hook
 * protects only the path that happens to go through the model.
 *
 * `functionName` is supplied by the caller so two add-ons never overwrite each other's
 * PostgreSQL function. Each add-on owns its own list of tables and its own messages; the
 * messages are part of the contract because tests and operators match on them.
 */
export async function installAppendOnlyTriggers(
  trx: Knex,
  functionName: string,
  tables: readonly AppendOnlyTable[]
): Promise<void> {
  if (!SAFE_TABLE.test(functionName)) {
    throw new TypeError(`append-only function name is not a safe SQL identifier: ${functionName}`);
  }
  for (const { table } of tables) {
    if (!SAFE_TABLE.test(table)) {
      throw new TypeError(`append-only table is not a safe SQL identifier: ${table}`);
    }
  }
  if (tables.length === 0) return;

  const client = String(trx.client.config.client);
  if (client === 'pg') {
    // An explicit branch per table keeps the message specific. A generic "append-only" error
    // would be quieter in code but worse for an operator staring at a rejected migration.
    const branches = tables
      .map(
        ({ table, message }) =>
          `IF TG_TABLE_NAME = '${table}' THEN RAISE EXCEPTION '${quoteLiteral(message)}'; END IF;`
      )
      .join('\n');
    await trx.raw(`
      CREATE OR REPLACE FUNCTION ${functionName}()
      RETURNS trigger AS $$
      BEGIN
      ${branches}
      RAISE EXCEPTION 'This table is append-only';
      END;
      $$ LANGUAGE plpgsql
    `);
    for (const { table } of tables) {
      const trigger = `${table}_append_only`;
      await trx.raw('DROP TRIGGER IF EXISTS ?? ON ??', [trigger, table]);
      await trx.raw(
        `CREATE TRIGGER ?? BEFORE UPDATE OR DELETE ON ?? FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
        [trigger, table]
      );
    }
    return;
  }

  if (client === 'better-sqlite3' || client === 'sqlite3') {
    for (const { table, message } of tables) {
      const escaped = quoteLiteral(message);
      await trx.raw(
        `CREATE TRIGGER IF NOT EXISTS ${table}_reject_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT, '${escaped}'); END`
      );
      await trx.raw(
        `CREATE TRIGGER IF NOT EXISTS ${table}_reject_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, '${escaped}'); END`
      );
    }
    return;
  }

  // Failing loudly is safer than installing no protection and reporting success. A database
  // without append-only enforcement is not a database this add-on can promise anything about.
  throw new Error(`append-only triggers are not implemented for ${client}`);
}
