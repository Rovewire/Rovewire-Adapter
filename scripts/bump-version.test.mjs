import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bumpVersions } from './bump-version.mjs';
import { compiledIds, ids } from './adapter-ids.mjs';

test('release preparation updates every adapter, only compiled package manifests and release config', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bump-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const id of ids) {
    const p = join(dir, 'packages', id);
    mkdirSync(p, { recursive: true });
    if (compiledIds.includes(id)) {
      writeFileSync(join(p, 'package.json'), JSON.stringify({ name: '@test/' + id, version: '0.0.1', private: true }, null, 2) + '\n');
    }
    writeFileSync(join(p, 'adapter.json'), JSON.stringify({ agent_id: id, version: '0.0.1', entry: 'launch.mjs' }, null, 2) + '\n');
  }
  writeFileSync(join(dir, 'release.config.json'), '{\n  "base_version": "0.0.1",\n  "notes": "keep this note"\n}\n');
  const r = bumpVersions({ dir, adapterVersion: '0.0.1.26.0105.1' });
  assert.equal(r.releaseConfig.base_version, '0.0.1');
  assert.equal(r.releaseConfig.notes, 'keep this note');
  assert.equal(r.releaseConfig.last_release_version, '0.0.1.26.0105.1');
  assert.equal(r.changed.length, ids.length + compiledIds.length + 1);
  for (const id of ids) {
    const pkg = join(dir, 'packages', id, 'package.json');
    if (compiledIds.includes(id)) {
      assert.equal(readFileSync(pkg, 'utf8'), JSON.stringify({
        name: '@test/' + id, version: '0.0.1.26.0105.1', private: true,
      }, null, 2) + '\n');
    } else {
      assert.equal(existsSync(pkg), false);
    }
    assert.equal(JSON.parse(readFileSync(join(dir, 'packages', id, 'adapter.json'), 'utf8')).version, '0.0.1.26.0105.1');
  }
  assert.throws(() => bumpVersions({ dir, adapterVersion: '0.0.1.26.0000000.1' }));
  assert.throws(() => bumpVersions({ dir, adapterVersion: '0.0.1.26.0105.1.1' }));
  assert.equal(bumpVersions({ dir, adapterVersion: '0.0.1' }).adapterVersion, '0.0.1');
});

test('a missing compiled package is fatal before any manifests are rewritten', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bump-incomplete-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const id of ids) {
    const path = join(dir, 'packages', id);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'adapter.json'), '{"version":"0.0.1"}');
  }
  assert.throws(() => bumpVersions({ dir, adapterVersion: '1.2.3.4.5.6' }), /package\.json/);
  for (const id of ids) {
    assert.equal(readFileSync(join(dir, 'packages', id, 'adapter.json'), 'utf8'), '{"version":"0.0.1"}');
  }
});
