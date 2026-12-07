// Ordered workspace build for the orchestrator backend.
// Order is topological: a package is built only after every package it imports.
import { spawnSync } from 'node:child_process';

const ORDER = [
  // leaf contracts and utilities
  '@moonwitness/types',
  '@moonwitness/logger',
  '@moonwitness/ai-routing',
  '@moonwitness/cloud-contract',
  '@moonwitness/knowledge',
  '@moonwitness/local-ai',
  '@moonwitness/client',
  // second layer
  '@moonwitness/corpus',
  '@moonwitness/orm',
  '@moonwitness/research',
  // orm foundation
  '@moonwitness/orm-base',
  // dependent domain packages
  '@moonwitness/auth',
  '@moonwitness/orm-ai-gateway',
  '@moonwitness/orm-organization',
  '@moonwitness/orm-storage',
  '@moonwitness/jobs',
  '@moonwitness/orm-paas',
  '@moonwitness/orm-project',
  '@moonwitness/orm-ai-routing',
  '@moonwitness/orm-ai-usage',
  '@moonwitness/orm-integration',
  '@moonwitness/orm-notification',
  '@moonwitness/orm-workflow',
  '@moonwitness/orm-request',
  '@moonwitness/orm-knowledge',
  // deployable application last
  '@moonwitness/api',
];

const failures = [];

for (const name of ORDER) {
  process.stdout.write(`\n▶ build ${name}\n`);
  const result = spawnSync('bun', ['--filter', name, 'build'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    failures.push({ name, status: result.status });
  }
}

if (failures.length > 0) {
  console.error('\nBUILD FAILED:');
  for (const failure of failures) {
    console.error(`  - ${failure.name} (exit ${failure.status})`);
  }
  process.exit(1);
}

console.log(`\nBUILD OK: ${ORDER.length} packages built in dependency order.`);
