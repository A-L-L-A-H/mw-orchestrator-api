// Runs the unit test suites of every workspace package that ships tests.
// Integration suites that require PostgreSQL are intentionally excluded; they
// are run explicitly with their own commands.
import { spawnSync } from 'node:child_process';

const WITH_TESTS = [
  '@moonwitness/types',
  '@moonwitness/ai-routing',
  '@moonwitness/orm-ai-routing',
  '@moonwitness/orm-ai-gateway',
  '@moonwitness/orm-ai-usage',
  '@moonwitness/client',
  '@moonwitness/jobs',
  '@moonwitness/logger',
  '@moonwitness/orm',
  '@moonwitness/orm-base',
  '@moonwitness/orm-integration',
  '@moonwitness/orm-knowledge',
  '@moonwitness/orm-notification',
  '@moonwitness/orm-organization',
  '@moonwitness/orm-project',
  '@moonwitness/orm-request',
  '@moonwitness/orm-storage',
  '@moonwitness/orm-workflow',
  '@moonwitness/knowledge',
  '@moonwitness/corpus',
  '@moonwitness/research',
];

const failures = [];

for (const name of WITH_TESTS) {
  process.stdout.write(`\n▶ test ${name}\n`);
  const result = spawnSync('bun', ['--filter', name, 'test'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    failures.push({ name, status: result.status });
  }
}

if (failures.length > 0) {
  console.error('\nTESTS FAILED:');
  for (const failure of failures) {
    console.error(`  - ${failure.name} (exit ${failure.status})`);
  }
  process.exit(1);
}

console.log(`\nTESTS OK: ${WITH_TESTS.length} packages.`);
