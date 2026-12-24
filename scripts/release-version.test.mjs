import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ADAPTER_VERSION_RE,
  RELEASE_VERSION_RE,
  deriveVersions,
  listRemoteTags,
  normalizeTags,
  root,
} from './release-version.mjs';

test('UTC midnight boundary maps to Asia/Shanghai next calendar day', () => {
  const r = deriveVersions({ baseVersion: '0.0.1', now: new Date('2026-12-24T16:30:00Z') });
  assert.equal(r.yy, '26');
  assert.equal(r.mmdd, '1225');
  assert.equal(r.n, 1);
  assert.equal(r.releaseVersion, '0.0.1.26.1225.1');
  assert.equal(r.adapterVersion, r.releaseVersion);
  const before = deriveVersions({ baseVersion: '0.0.1', now: new Date('2026-12-24T15:59:59Z') });
  assert.equal(before.mmdd, '1224');
});

test('numeric version syntax accepts 1-6 components of 1-6 digits', () => {
  for (const version of ['0.0.1', '0.0.1.26', '0.0.1.26.1224.1', '123456.0.1.26.1224.123456']) {
    assert.match(version, ADAPTER_VERSION_RE);
  }
  for (const version of ['0.0.1.26.1224.1.1', '0.0.1.26.0000000.1', '1.2.3.26.1224.1a', '1..2']) {
    assert.doesNotMatch(version, ADAPTER_VERSION_RE);
  }
  assert.match('0.0.1.26.1224.1', RELEASE_VERSION_RE);
  assert.doesNotMatch('0.0.1.26.1224', RELEASE_VERSION_RE);
  assert.doesNotMatch('0.0.1.26.1224.1.1', RELEASE_VERSION_RE);
});

test('cross-year and leading-zero MMDD compose one complete adapter version', () => {
  const r = deriveVersions({ baseVersion: '1.2.3', now: new Date('2026-12-31T16:00:00Z') });
  assert.equal(r.yy, '27');
  assert.equal(r.mmdd, '0101');
  assert.equal(r.releaseVersion, '1.2.3.27.0101.1');
  assert.equal(r.adapterVersion, r.releaseVersion);
});

test('same-day tags take max N rather than counting tags and ignore other dates', () => {
  const tags = [
    'refs/tags/v0.0.1.26.1224.1',
    'refs/tags/adapter-codex-v0.0.1.26.1224.1',
    'refs/tags/adapter-pi-v0.0.1.26.1224.1^{}',
    'refs/tags/v0.0.1.26.1224.1',
    '0.0.1.26.1224.1',
    'refs/tags/adapters-v26.1224.1',
    'refs/tags/adapter-dsh-v0.0.1.26.1223.9',
    'refs/tags/v0.0.1.26.1225.3',
  ];
  const r = deriveVersions({ baseVersion: '0.0.1', now: new Date('2026-12-24T04:00:00Z'), remoteTags: tags });
  assert.equal(r.n, 2);
  assert.equal(r.releaseVersion, '0.0.1.26.1224.2');
  assert.equal(r.adapterVersion, r.releaseVersion);
  const lsRemote = tags.map(t => 'abc123\t' + (t.startsWith('refs/') ? t : 'refs/tags/' + t)).join('\n');
  assert.deepEqual(normalizeTags(lsRemote), [
    'v0.0.1.26.1224.1', 'adapter-codex-v0.0.1.26.1224.1', 'adapter-pi-v0.0.1.26.1224.1',
    '0.0.1.26.1224.1', 'adapters-v26.1224.1', 'adapter-dsh-v0.0.1.26.1223.9', 'v0.0.1.26.1225.3',
  ]);
  const high = deriveVersions({
    baseVersion: '0.0.1',
    now: new Date('2026-12-24T04:00:00Z'),
    remoteTags: ['v0.0.1.26.1224.7', 'adapter-pi-v0.0.1.26.1224.3'],
  });
  assert.equal(high.releaseVersion, '0.0.1.26.1224.8');
  assert.equal(high.adapterVersion, high.releaseVersion);
});

test('explicit override accepts a complete release version or a three-part suffix', () => {
  const complete = deriveVersions({
    baseVersion: '0.0.1',
    now: new Date('2026-12-24T04:00:00Z'),
    overrideAdapterVersion: '0.0.1.26.1224.99',
  });
  assert.equal(complete.releaseVersion, '0.0.1.26.1224.99');
  assert.equal(complete.adapterVersion, complete.releaseVersion);
  assert.equal(complete.n, 99);

  const suffix = deriveVersions({
    baseVersion: '0.0.1',
    now: new Date('2026-12-24T04:00:00Z'),
    overrideAdapterVersion: '26.1224.98',
  });
  assert.equal(suffix.releaseVersion, '0.0.1.26.1224.98');
  assert.equal(suffix.adapterVersion, suffix.releaseVersion);
  assert.equal(suffix.n, 98);

  assert.throws(() => deriveVersions({ baseVersion: '0.0.1', overrideAdapterVersion: 'bad' }));
  const completeOverride = deriveVersions({
    baseVersion: '0.0.1',
    now: new Date('2026-12-24T04:00:00Z'),
    overrideAdapterVersion: '1.2.3.27.0101.1',
  });
  assert.equal(completeOverride.releaseVersion, '1.2.3.27.0101.1');
  assert.equal(completeOverride.adapterVersion, completeOverride.releaseVersion);
  assert.throws(() => deriveVersions({ baseVersion: '0.0.1', overrideAdapterVersion: '0.0.1.26.0000000.1' }));
  assert.throws(() => deriveVersions({ baseVersion: '0.0.1', overrideAdapterVersion: '1.2' }));
  assert.throws(() => deriveVersions({ baseVersion: 'bad', overrideAdapterVersion: '0.0.1.26.1.1' }));
});

test('CLI writes github output and listRemoteTags parses ls-remote stdout', t => {
  const dir = mkdtempSync(join(tmpdir(), 'relver-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tagsFile = join(dir, 'tags.txt');
  const outFile = join(dir, 'out.txt');
  writeFileSync(tagsFile, 'deadbeef\trefs/tags/v0.0.1.26.1224.3\n');
  execFileSync(process.execPath, [join(root, 'scripts/release-version.mjs'),
    '--tags-file', tagsFile, '--github-output', outFile, '--override-adapter-version', '0.0.1.26.1224.42']);
  assert.equal(readFileSync(outFile, 'utf8'),
    'release_version=0.0.1.26.1224.42\nadapter_version=0.0.1.26.1224.42\n');
  const fakeExec = (cmd, args) => {
    assert.equal(cmd, 'git');
    assert.deepEqual(args, ['ls-remote', '--tags', 'origin']);
    return 'abc\trefs/tags/v1.2.3.4.5.6^{}\n';
  };
  assert.deepEqual(listRemoteTags({ exec: fakeExec }), ['v1.2.3.4.5.6']);
});
