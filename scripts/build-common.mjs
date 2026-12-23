import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const cwd = new URL('../packages/common/', import.meta.url);
const pkg = JSON.parse(readFileSync(new URL('package.json', cwd), 'utf8'));
assert.equal(pkg.name, '@rovewire-labs/common');
assert.equal(pkg.license, 'Apache-2.0');
for (const key of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
  assert.deepEqual(Object.keys(pkg[key] ?? {}), [], 'Unexpected runtime dependencies in ' + key);
}

function npm(...args) {
  execFileSync('npm', args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
}

npm('ci', '--ignore-scripts', '--no-audit', '--no-fund');
npm('run', 'typecheck');
// The test script builds dist first and compiles tests against its published types.
npm('test');
