import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as aiRoutingManifest } from '@moonwitness/orm-ai-routing';
import { MagpieBackupError, openMagpieBackup } from '@moonwitness/ai-routing';
import { planMagpieImport } from '../ai/magpie-import.js';
import { writeProviderVault } from '../ai/provider-vault.js';
import { createDatabase } from '../database/knex.js';

/**
 * Opt-in importer for a sealed Magpie backup (`.magpie-backup`).
 *
 * Dry run by default. The passphrase is read from `MW_MAGPIE_PASSPHRASE`, never from argv, so it
 * cannot land in shell history or a process listing. Provider keys go to an encrypted vault file,
 * not to the database; every row is staged disabled for review.
 *
 * Usage: MW_MAGPIE_PASSPHRASE=… bun src/commands/import-magpie-backup.ts <file> --vault <path> [--apply]
 */
const APPLY = process.argv.includes('--apply');
const VAULT_FLAG = process.argv.indexOf('--vault');
const VAULT_PATH = VAULT_FLAG >= 0 ? process.argv[VAULT_FLAG + 1] : undefined;
const SOURCE = process.argv.find((arg) => !arg.startsWith('--') && arg !== VAULT_PATH);

const COLUMNS = [
  'code',
  'label',
  'retention',
  'endpoint_host',
  'endpoint_port',
  'endpoint_path',
  'dialect',
  'model',
  'priority',
  'cost_per_request',
  'secret_ref',
  'enabled',
  'review_notes',
  'secret_vault_path',
] as const;

async function main(): Promise<void> {
  if (SOURCE === undefined) {
    throw new Error('Usage: import-magpie-backup <file> --vault <path> [--apply]');
  }
  if (VAULT_PATH === undefined || path.isAbsolute(VAULT_PATH) === false) {
    throw new Error('--vault <absolute path> is required');
  }
  const passphrase = process.env.MW_MAGPIE_PASSPHRASE;
  if (passphrase === undefined || passphrase.length === 0) {
    throw new Error('MW_MAGPIE_PASSPHRASE is not set');
  }

  let bundle;
  try {
    bundle = openMagpieBackup(await readFile(SOURCE, 'utf8'), passphrase);
  } catch (error) {
    if (error instanceof MagpieBackupError) throw new Error(error.message, { cause: error });
    throw error instanceof Error ? error : new Error(String(error));
  }
  const plan = planMagpieImport(bundle);
  console.log(`${plan.rows.length} provider(s) staged from ${SOURCE}`);
  for (const row of plan.rows) console.log(`  ${row.code} -> ${row.endpoint_host} (disabled)`);
  for (const warning of plan.warnings) console.log(`  WARN: ${warning}`);
  for (const item of plan.skipped) console.log(`  SKIP: ${item}`);

  if (!APPLY) {
    console.log('Dry run. Pass --apply to stage rows in the catalog.');
    return;
  }

  const db = createDatabase();
  try {
    await installAddons(db, [baseManifest, aiRoutingManifest]);
    const existing = new Set(
      (await db('ai_providers').select('code')).map((row: { code: string }) => row.code)
    );
    const missing = plan.rows.filter((row) => !existing.has(row.code));
    for (const row of missing) {
      await db('ai_providers').insert(
        Object.fromEntries(COLUMNS.map((column) => [column, row[column]]))
      );
      const key = plan.keys[row.code];
      if (key !== undefined) {
        await writeProviderVault(VAULT_PATH, row.code, key, process.env.MW_VAULT_KEY);
      }
    }
    console.log(
      `Inserted ${missing.length} disabled provider rows; ${plan.rows.length - missing.length} already present.`
    );
    console.log('Keys are in the encrypted vault, never in the database. Review before enabling.');
  } finally {
    await db.destroy();
  }
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
