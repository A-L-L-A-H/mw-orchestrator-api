// Build the local deployable API. Shared @moonwitness/* packages are consumed
// from npm and ship prebuilt dist output, so only apps/api is compiled here.
import { spawnSync } from 'node:child_process';

const result = spawnSync('bun', ['--filter', '@moonwitness/api', 'build'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (result.status !== 0) {
  console.error(`BUILD FAILED: @moonwitness/api (exit ${result.status})`);
  process.exit(1);
}

console.log('BUILD OK: @moonwitness/api built against published npm packages.');
