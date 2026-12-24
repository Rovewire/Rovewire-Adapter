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
    filePath: file, kind: 'integration', version: '0.0.1.26.1224.1', releaseTag: 'v0.0.1.26.1224.1',
    url: 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/v0.0.1.26.1224.1/sample.zip',
  });
  assert.equal(entry.name, 'sample.zip');
  assert.equal(entry.agent_id, null);
  assert.equal(entry.size_bytes, 5);
  assert.match(entry.sha256, /^[a-f0-9]{64}$/);
  const six = '0.0.1.26.1224.1';
  const m = buildReleaseManifest({
    releaseVersion: six, adapterVersion: six, commit: 'abc123',
    createdAt: '2026-12-24T00:00:00.000Z', packages: [entry],
  });
  assert.equal(m.schema_version, 1);
  assert.equal(m.repository, 'Rovewire/Rovewire-Adapter');
  assert.equal(m.release_version, six);
  assert.equal(m.adapter_version, six);
  assert.throws(() => buildReleaseManifest({ releaseVersion: 'x', adapterVersion: 'bad', commit: 'c', packages: [] }));
  assert.throws(() => buildReleaseManifest({
    releaseVersion: six, adapterVersion: '0.0.1', commit: 'c', packages: [],
  }), /adapterVersion must equal releaseVersion/);
  assert.throws(() => buildReleaseManifest({
    releaseVersion: '0.0.1.26.0000000.1', adapterVersion: '0.0.1.26.0000000.1', commit: 'c', packages: [],
  }));
});

test('stageReleaseAssets uses the same six-part version for aggregate and per-adapter entries', t => {
  const dir = mkdtempSync(join(tmpdir(), 'manifest-stage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const freshDir = join(dir, 'fresh');
  const updatesDir = join(dir, 'updates');
  const notesDir = join(dir, 'notes');
  const assetsDir = join(dir, 'assets');
  mkdirSync(freshDir); mkdirSync(updatesDir); mkdirSync(notesDir);
  const adapterVersion = '0.0.1.26.1224.1';
  const releaseVersion = adapterVersion;
  for (const id of ids) {
    writeFileSync(join(freshDir, filename(id, releaseVersion)), 'fresh-' + id);
    writeFileSync(join(freshDir, filename(id, releaseVersion) + '.sha256'), 'sidecar-must-not-upload');
    writeFileSync(join(updatesDir, filename(id, releaseVersion)), 'update-' + id);
  }
  writeFileSync(join(freshDir, 'catalog.json'), '{"catalog_version":"0.0.1.26.1224.1"}');
  writeFileSync(join(updatesDir, 'index.json'), '{"payload":"abc","signature":"def"}');
  const integrationZip = join(dir, 'rovewire-integration-v0.0.1.zip');
  writeFileSync(integrationZip, 'integration-bytes');
  writeFileSync(join(notesDir, 'CHANGELOG.md'), '### Features\n');
  writeFileSync(join(notesDir, 'CHANGELOG.zh-CN.md'), '### 新功能\n');

  const { manifest } = stageReleaseAssets({
    assetsDir, freshDir, updatesDir, integrationZip, notesDir,
    releaseVersion, adapterVersion, commit: 'deadbeef1234',
  });
  assert.equal(manifest.packages.length, 16);
  assert.equal(manifest.release_version, releaseVersion);
  assert.equal(manifest.adapter_version, releaseVersion);
  for (const pkg of manifest.packages) assert.equal(pkg.version, releaseVersion);
  const names = manifest.packages.map(p => p.name);
  assert.ok(!names.includes('release-manifest.json'), 'Manifest must not hash itself');
  const aggregateTag = 'v' + releaseVersion;
  for (const id of ids) {
    const aggregateName = id + '-windows-x64-v' + releaseVersion + '.zip';
    assert.ok(existsSync(join(assetsDir, aggregateName)));
    const aggregateItem = manifest.packages.find(p => p.release_tag === aggregateTag && p.agent_id === id);
    assert.equal(aggregateItem.name, aggregateName);
    assert.equal(aggregateItem.version, releaseVersion);
    assert.equal(aggregateItem.url, 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/' + aggregateTag + '/' + aggregateName);
    const updateTag = 'adapter-' + id + '-v' + adapterVersion;
    const updateItem = manifest.packages.find(p => p.release_tag === updateTag && p.agent_id === id);
    assert.equal(updateItem.name, filename(id, adapterVersion));
    assert.equal(updateItem.version, adapterVersion);
  }
  const integrationName = 'rovewire-integration-v' + releaseVersion + '.zip';
  assert.ok(existsSync(join(assetsDir, integrationName)));
  const integrationItem = manifest.packages.find(p => p.kind === 'integration');
  assert.equal(integrationItem.name, integrationName);
  assert.equal(integrationItem.version, releaseVersion);
  assert.equal(integrationItem.release_tag, aggregateTag);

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

  const dlBase = join(dir, 'dl');
  const dirByTag = {};
  for (const tag of new Set(manifest.packages.map(p => p.release_tag))) {
    dirByTag[tag] = join(dlBase, tag);
    mkdirSync(dirByTag[tag], { recursive: true });
  }
  for (const pkg of manifest.packages) {
    const srcDir = pkg.release_tag === aggregateTag ? assetsDir : updatesDir;
    copyFileSync(join(srcDir, pkg.name), join(dirByTag[pkg.release_tag], pkg.name));
  }
  assert.equal(verifyDownloadedPackages(manifest, dirByTag).verified, 16);
  const localMap = localDirByTag(manifest, { assetsDir, updatesDir });
  assert.equal(localMap[aggregateTag], assetsDir);
  assert.equal(localMap['adapter-index-v1'], updatesDir);
  assert.equal(verifyDownloadedPackages(manifest, localMap).verified, 16);

  const targetFile = join(dirByTag[aggregateTag], 'catalog.json');
  const original = readFileSync(targetFile);
  writeFileSync(targetFile, 'tampered');
  assert.throws(() => verifyDownloadedPackages(manifest, dirByTag), /size_bytes mismatch|sha256 mismatch/);
  rmSync(targetFile);
  assert.throws(() => verifyDownloadedPackages(manifest, dirByTag), /Missing asset/);
  writeFileSync(targetFile, original);

  writeFileSync(join(assetsDir, 'catalog.json'), '{"changed":true}');
  assert.throws(() => verifySha256Sums(assetsDir), /SHA256SUMS digest mismatch/);
});
