// Run the local API unit tests against published npm packages.
// Integration suites that require PostgreSQL are excluded and run separately.
import { spawnSync } from 'node:child_process';

const result = spawnSync('bun', ['--filter', '@moonwitness/api', 'test'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (result.status !== 0) {
  console.error(`TESTS FAILED: @moonwitness/api (exit ${result.status})`);
  process.exit(1);
}

console.log('TESTS OK: @moonwitness/api.');
