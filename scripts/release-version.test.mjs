import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deriveVersions, listRemoteTags, normalizeTags, root } from './release-version.mjs';

test('UTC midnight boundary maps to Asia/Shanghai next calendar day', () => {
  const r = deriveVersions({ baseVersion: '0.0.1', now: new Date('2026-12-24T16:30:00Z') });
  assert.equal(r.yy, '26');
  assert.equal(r.mmdd, '1225');
  assert.equal(r.n, 1);
  assert.equal(r.releaseVersion, '0.0.1.26.1225.1');
  assert.equal(r.adapterVersion, '26.1225.1');
  const before = deriveVersions({ baseVersion: '0.0.1', now: new Date('2026-12-24T15:59:59Z') });
  assert.equal(before.mmdd, '1224');
});

test('cross-year and leading-zero MMDD compose three-part adapter version', () => {
  const r = deriveVersions({ baseVersion: '1.2.3', now: new Date('2026-12-31T16:00:00Z') });
  assert.equal(r.yy, '27');
  assert.equal(r.mmdd, '0101');
  assert.equal(r.releaseVersion, '1.2.3.27.0101.1');
  assert.equal(r.adapterVersion, '27.0101.1');
});

test('same-day tags take max N rather than counting tags and ignore other dates', () => {
  const tags = [
    'refs/tags/adapters-v26.1224.1',
    'refs/tags/adapter-codex-v26.1224.1',
    'refs/tags/adapter-pi-v26.1224.1^{}',
    'refs/tags/adapters-v26.1224.1',
    '0.0.1.26.1224.1',
    'adapter-dsh-v26.1223.9',
    'adapters-v26.1225.3',
  ];
  const r = deriveVersions({ baseVersion: '0.0.1', now: new Date('2026-12-24T04:00:00Z'), remoteTags: tags });
  assert.equal(r.n, 2);
  assert.equal(r.adapterVersion, '26.1224.2');
  const lsRemote = tags.map(t => 'abc123\t' + (t.startsWith('refs/') ? t : 'refs/tags/' + t)).join('\n');
  assert.deepEqual(normalizeTags(lsRemote), [
    'adapters-v26.1224.1', 'adapter-codex-v26.1224.1', 'adapter-pi-v26.1224.1',
    '0.0.1.26.1224.1', 'adapter-dsh-v26.1223.9', 'adapters-v26.1225.3',
  ]);
  const high = deriveVersions({
    baseVersion: '0.0.1',
    now: new Date('2026-12-24T04:00:00Z'),
    remoteTags: ['adapters-v26.1224.7', 'adapter-pi-v26.1224.3'],
  });
  assert.equal(high.adapterVersion, '26.1224.8');
});

test('explicit override yields base_version plus override and validates format', () => {
  const r = deriveVersions({
    baseVersion: '0.0.1',
    now: new Date('2026-12-24T04:00:00Z'),
    overrideAdapterVersion: '26.1224.99',
  });
  assert.equal(r.releaseVersion, '0.0.1.26.1224.99');
  assert.equal(r.adapterVersion, '26.1224.99');
  assert.throws(() => deriveVersions({ baseVersion: '0.0.1', overrideAdapterVersion: 'bad' }));
  assert.throws(() => deriveVersions({ baseVersion: 'bad', overrideAdapterVersion: '26.1.1' }));
});

test('CLI writes github output and listRemoteTags parses ls-remote stdout', t => {
  const dir = mkdtempSync(join(tmpdir(), 'relver-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tagsFile = join(dir, 'tags.txt');
  const outFile = join(dir, 'out.txt');
  writeFileSync(tagsFile, 'deadbeef\trefs/tags/adapters-v26.1224.3\n');
  execFileSync(process.execPath, [join(root, 'scripts/release-version.mjs'),
    '--tags-file', tagsFile, '--github-output', outFile, '--override-adapter-version', '26.1224.42']);
  assert.equal(readFileSync(outFile, 'utf8'), 'release_version=0.0.1.26.1224.42\nadapter_version=26.1224.42\n');
  const fakeExec = (cmd, args) => {
    assert.equal(cmd, 'git');
    assert.deepEqual(args, ['ls-remote', '--tags', 'origin']);
    return 'abc\trefs/tags/adapters-v1.2.3^{}\n';
  };
  assert.deepEqual(listRemoteTags({ exec: fakeExec }), ['adapters-v1.2.3']);
});
