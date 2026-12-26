import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { grantedWorkspaces } from '../src/dsh-host.js';

test('DSH registry aliases and observed cwd use the same exact network grants', t => {
  const path = '\\\\nas\\team\\repo';
  const grant = { workspace_id: 'project', path, read: ['peer'], write: [], create: [], valid: () => true };
  const registry = () => [
    { id: 'known', path: '\\\\?\\UNC\\NAS\\team\\REPO', sessionIds: [] },
    { id: 'child', path: path + '\\subdir', sessionIds: [] },
    { id: 'unknown', path: '\\\\other\\team\\repo', sessionIds: [] },
  ];
  const visits: string[] = [];
  const platform = process.platform;
  t.after(() => { Object.defineProperty(process, 'platform', { value: platform }); });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.mock.method(fs.realpathSync, 'native', (input: string) => { visits.push(input); return input; });
  t.mock.method(fs, 'statSync', () => ({ isDirectory: () => true, dev: 1n, ino: 2n }));
  syncBuiltinESMExports();
  try {
    const { visible, identify } = grantedWorkspaces([grant], registry);
    assert.deepEqual([...visible], [['known', 'project']]);
    assert.ok(identify(path));
    assert.equal(identify(path.toUpperCase()), identify(path));
    assert.equal(identify(path + '\\subdir'), undefined);
    assert.equal(identify('\\\\other\\team\\repo'), undefined);
    assert.deepEqual([...new Set(visits.map(file => file.toLowerCase()))], [path]);
    visits.length = 0;
    assert.equal(grantedWorkspaces([], registry).identify(path), undefined);
    assert.throws(() => grantedWorkspaces([{ ...grant, valid: () => false }], registry), /grant_denied/);
    assert.throws(() => grantedWorkspaces([{ ...grant, path: '\\\\nas\\team' }], registry), /grant_denied/);
    assert.deepEqual(visits, []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
