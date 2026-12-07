import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installAddons } from '@moonwitness/orm';
import { manifest as baseManifest } from '@moonwitness/orm-base';
import { manifest as aiRoutingManifest } from '@moonwitness/orm-ai-routing';
import { createDatabase } from '../database/knex.js';

/**
 * Opt-in importer for `config/ai-providers.local.json`, the local-only export of the user's own
 * Magpie provider slots.
 *
 * It never reads a key and never enables a row. Nothing is written unless `--apply` is passed,
 * so the default is a dry run an operator can inspect. This is deliberately an explicit command
 * rather than a startup step: provider rows are operator data, and an automatic import would
 * make a file in the home directory able to change a running deployment.
 */

type SeedRow = {
  code: string;
  label: string;
  retention: string;
  dialect: string;
  endpoint_host: string;
  endpoint_port: number;
  endpoint_path: string;
  model: string | null;
  priority: number;
  cost_per_request: number;
  secret_ref: string;
  enabled: boolean;
  review_notes: string;
};

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SOURCE =
  process.env.MW_AI_PROVIDERS_FILE ?? path.join(ROOT, 'config', 'ai-providers.local.json');
const APPLY = process.argv.includes('--apply');

const COLUMNS = [
  'code',
  'label',
  'retention',
  'dialect',
  'endpoint_host',
  'endpoint_port',
  'endpoint_path',
  'model',
  'priority',
  'cost_per_request',
  'secret_ref',
  'enabled',
  'review_notes',
] as const;

function isSeedRow(value: unknown): value is SeedRow {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.code === 'string' &&
    /^[a-z][a-z0-9_]{1,39}$/u.test(row.code) &&
    typeof row.endpoint_host === 'string' &&
    typeof row.secret_ref === 'string' &&
    /^MW_AI_SECRET_[A-Z0-9_]{1,80}$/u.test(row.secret_ref) &&
    row.enabled === false
  );
}

async function main(): Promise<void> {
  const parsed: unknown = JSON.parse(await readFile(SOURCE, 'utf8'));
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${SOURCE} must be a non-empty array of provider rows`);
  }
  if (!parsed.every(isSeedRow)) {
    throw new Error('every row must have a valid code, host, secret_ref and enabled: false');
  }
  const rows = parsed;
  const codes = new Set(rows.map((row) => row.code));
  if (codes.size !== rows.length) throw new Error('duplicate provider codes in the export');

  if (!APPLY) {
    // A dry run must not need a database: the operator should be able to inspect the export on
    // any machine, including one where the API is not running.
    console.log(`${rows.length} exported rows (none will be inserted in a dry run)`);
    for (const row of rows) console.log(`  ${row.code} -> ${row.endpoint_host} (disabled)`);
    console.log('Dry run. Pass --apply to insert rows that are missing from the catalog.');
    return;
  }

  const db = createDatabase();
  try {
    // Install only the base and catalog addons. The full registry may include addons whose
    // migrations are unrelated to this import, and a partial import must not depend on them.
    await installAddons(db, [baseManifest, aiRoutingManifest]);
    const existing = new Set(
      (await db('ai_providers').select('code')).map((row: { code: string }) => row.code)
    );
    const missing = rows.filter((row) => !existing.has(row.code));

    console.log(
      `${rows.length} exported rows, ${existing.size} already in the catalog, ${missing.length} to insert`
    );
    for (const row of missing) console.log(`  ${row.code} -> ${row.endpoint_host} (disabled)`);

    for (const row of missing) {
      await db('ai_providers').insert(
        Object.fromEntries(COLUMNS.map((column) => [column, row[column]]))
      );
    }
    console.log(
      `Inserted ${missing.length} disabled provider rows. No credential was read or written.`
    );
    console.log('Next: copy keys into your own environment, then enable exactly one provider.');
  } finally {
    await db.destroy();
  }
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
