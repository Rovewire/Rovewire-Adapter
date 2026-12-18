import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Run dependency checks against a disposable package, never the checkout.
function fixture(t, script) {
  const root = mkdtempSync(join(tmpdir(), 'rovewire-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  copyFileSync(new URL(script, import.meta.url), join(root, 'scripts', script));
  return {
    root,
    check(error) {
      const run = spawnSync(process.execPath, [join('scripts', script)], {
        cwd: root, env: process.env, encoding: 'utf8',
      });
      assert.ifError(run.error);
      assert.equal(run.status, error ? 1 : 0, run.stderr);
      if (error) assert.match(run.stderr, error);
    },
  };
}

test('dependency policy requires a populated lock and an approved license choice', t => {
  const { root, check } = fixture(t, 'check-licenses.mjs');
  const write = license => writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
    packages: license ? { 'node_modules/example': { license } } : {},
  }));
  write();
  check(/No dependencies/);
  write('MIT WITH unknown');
  check(/Unreviewed license exception/);
  write('MIT AND GPL-3.0-only');
  check(/Disallowed dependency licenses/);
  write('(MIT OR GPL-3.0-only) AND ISC');
  check();
});
