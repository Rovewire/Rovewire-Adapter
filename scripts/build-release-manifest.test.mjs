import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildReleaseManifest,
  localDirByTag,
  packageEntry,
  stageReleaseAssets,
  verifyDownloadedPackages,
  verifySha256Sums,
} from './build-release-manifest.mjs';
import { filename, ids } from './validate-contracts.mjs';

test('buildReleaseManifest and packageEntry validate fields and sha256 format', t => {
  const dir = mkdtempSync(join(tmpdir(), 'manifest-one-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sample.zip');
  writeFileSync(file, 'hello');
  const entry = packageEntry({
    filePath: file, kind: 'integration', version: '26.1224.1', releaseTag: 'adapters-v26.1224.1',
    url: 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapters-v26.1224.1/sample.zip',
  });
  assert.equal(entry.name, 'sample.zip');
  assert.equal(entry.agent_id, null);
  assert.equal(entry.size_bytes, 5);
  assert.match(entry.sha256, /^[a-f0-9]{64}$/);
  const m = buildReleaseManifest({
    releaseVersion: '0.0.1.26.1224.1', adapterVersion: '26.1224.1', commit: 'abc123',
    createdAt: '2026-12-24T00:00:00.000Z', packages: [entry],
  });
  assert.equal(m.schema_version, 1);
  assert.equal(m.repository, 'Rovewire/Rovewire-Adapter');
  assert.equal(m.release_version, '0.0.1.26.1224.1');
  assert.equal(m.adapter_version, '26.1224.1');
  assert.throws(() => buildReleaseManifest({ releaseVersion: 'x', adapterVersion: 'bad', commit: 'c', packages: [] }));
});

test('stageReleaseAssets builds non-circular manifest and verifies happy and failure cases', t => {
  const dir = mkdtempSync(join(tmpdir(), 'manifest-stage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const freshDir = join(dir, 'fresh');
  const updatesDir = join(dir, 'updates');
  const notesDir = join(dir, 'notes');
  const assetsDir = join(dir, 'assets');
  mkdirSync(freshDir); mkdirSync(updatesDir); mkdirSync(notesDir);
  const adapterVersion = '26.1224.1';
  for (const id of ids) {
    writeFileSync(join(freshDir, filename(id, adapterVersion)), 'fresh-' + id);
    writeFileSync(join(freshDir, filename(id, adapterVersion) + '.sha256'), 'sidecar-must-not-upload');
    writeFileSync(join(updatesDir, filename(id, adapterVersion)), 'fresh-' + id);
  }
  writeFileSync(join(freshDir, 'catalog.json'), '{"version":"26.1224.1"}');
  writeFileSync(join(updatesDir, 'index.json'), '{"payload":"abc","signature":"def"}');
  const integrationZip = join(dir, 'rovewire-integration-v0.0.1.zip');
  writeFileSync(integrationZip, 'integration-bytes');
  writeFileSync(join(notesDir, 'CHANGELOG.md'), '# Changelog\n');
  writeFileSync(join(notesDir, 'CHANGELOG.zh-CN.md'), '## 新功能\n');

  const { manifest } = stageReleaseAssets({
    assetsDir, freshDir, updatesDir, integrationZip, notesDir,
    releaseVersion: '0.0.1.26.1224.1', adapterVersion, commit: 'deadbeef1234',
    createdAt: undefined,
  });
  assert.equal(manifest.packages.length, 16);
  const names = manifest.packages.map(p => p.name);
  assert.ok(!names.includes('release-manifest.json'), 'Manifest must not hash itself');
  assert.ok(existsSync(join(assetsDir, 'SHA256SUMS.txt')));
  assert.ok(!existsSync(join(assetsDir, 'SHA256SUMS.txt.sha256')));
  const kinds = new Set(manifest.packages.map(p => p.kind));
  for (const k of ['adapter', 'integration', 'catalog', 'checksums', 'changelog', 'update-index']) {
    assert.ok(kinds.has(k), 'Missing kind ' + k);
  }
  const indexEntry = manifest.packages.find(p => p.kind === 'update-index');
  assert.equal(indexEntry.release_tag, 'adapter-index-v1');
  assert.equal(indexEntry.url, 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapter-index-v1/index.json');
  verifySha256Sums(assetsDir);

  // Simulate downloaded dirs per release tag.
  const dlBase = join(dir, 'dl');
  const dirByTag = {};
  for (const tag of new Set(manifest.packages.map(p => p.release_tag))) {
    dirByTag[tag] = join(dlBase, tag);
    mkdirSync(dirByTag[tag], { recursive: true });
  }
  for (const pkg of manifest.packages) {
    const srcDir = pkg.release_tag.startsWith('adapter-') ? updatesDir : assetsDir;
    copyFileSync(join(srcDir, pkg.name), join(dirByTag[pkg.release_tag], pkg.name));
  }
  assert.equal(verifyDownloadedPackages(manifest, dirByTag).verified, 16);
  const localMap = localDirByTag(manifest, { assetsDir, updatesDir });
  assert.equal(localMap['adapter-index-v1'], updatesDir);
  assert.equal(verifyDownloadedPackages(manifest, localMap).verified, 16);

  // Tampered file fails verification.
  const targetTag = 'adapters-v' + adapterVersion;
  const targetFile = join(dirByTag[targetTag], 'catalog.json');
  const original = readFileSync(targetFile);
  writeFileSync(targetFile, 'tampered');
  assert.throws(() => verifyDownloadedPackages(manifest, dirByTag), /size_bytes mismatch|sha256 mismatch/);
  // Missing file fails verification.
  rmSync(targetFile);
  assert.throws(() => verifyDownloadedPackages(manifest, dirByTag), /Missing asset/);
  writeFileSync(targetFile, original);

  // SHA256SUMS tamper detection.
  writeFileSync(join(assetsDir, 'catalog.json'), '{"changed":true}');
  assert.throws(() => verifySha256Sums(assetsDir), /SHA256SUMS digest mismatch/);
});
