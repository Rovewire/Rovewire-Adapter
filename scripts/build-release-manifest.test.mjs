import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildReleaseManifest,
  packageEntry,
  stageReleaseAssets,
  verifyDownloadedPackages,
  verifySha256Sums,
} from './build-release-manifest.mjs';
import { compiledIds } from './adapter-ids.mjs';
import { fixtureFiles } from './adapter-fixture.mjs';
import { encode, inspect, pack, sha256 } from './archive.mjs';
import { filename, ids, json, readAdapter, releaseURL, root } from './validate-contracts.mjs';

const contract = ['operations.json', 'host-session-r3-request.schema.json', 'host-session-r3-response.schema.json']
  .map(name => json(join(root, 'packages', name)));
// Model an older, distinct registry without pinning a historical digest.
const previousContract = structuredClone(contract);
delete previousContract[0]['mode.list'];
delete previousContract[0]['mode.select'];

function contractSource(data) {
  const lines = ['registry', 'requests', 'responses'].map((name, i) =>
    'export const ' + name + ' = JSON.parse(' + JSON.stringify(JSON.stringify(data[i])) + ');');
  return Buffer.from(lines.join('\n') + '\n');
}

function releaseZip(id, version, legacy = false) {
  const files = fixtureFiles(readAdapter(id));
  const prefix = 'node_modules/@rovewire-labs/common/';
  files.set(prefix + 'dist/contract-data.js', contractSource(legacy ? previousContract : contract));
  for (const name of ['adapter.json', 'package.json']) {
    files.set(name, encode({ ...JSON.parse(files.get(name)), version }));
  }
  if (legacy) {
    const pkg = JSON.parse(files.get(prefix + 'package.json'));
    for (const name of ['journal', 'server', 'recent-history']) {
      delete pkg.exports['./' + name];
      files.delete(prefix + 'dist/' + name + '.js');
    }
    files.set(prefix + 'package.json', encode(pkg));
  }
  return pack(files);
}

function integrationFixture(directory, catalog, commit) {
  const agents = Object.keys(catalog.adapters);
  const first = filename(agents[0], catalog.catalog_version);
  const files = inspect(readFileSync(join(directory, first)), ['licenses/Apache-2.0.txt']);
  const prefix = 'node_modules/@rovewire-labs/common/';
  const pkg = JSON.parse(files.get(prefix + 'package.json'));
  const integration = new Map([
    ['integration.json', encode({
      commit, version: pkg.version, host_session_revision: 3, discovery_schema: 1, catalog_schema: 1,
      launch_contract: 1,
      r3_contract_sha256: sha256(JSON.stringify(agents.length === compiledIds.length ? previousContract : contract)),
    })],
    ['licenses/Apache-2.0.txt', files.get('licenses/Apache-2.0.txt')],
    ['catalog.json', encode(catalog)],
  ]);
  for (const [key, file] of Object.entries(pkg.exports)) {
    integration.set('common/' + file.slice(2), files.get(prefix + file.slice(2)));
    pkg.exports[key] = { default: file, types: file.slice(0, -3) + '.d.ts' };
    integration.set('common/' + pkg.exports[key].types.slice(2), Buffer.from('export {};\n'));
  }
  integration.set('common/package.json', encode(pkg));
  for (const id of agents) {
    integration.set('discovery/' + id + '.json', readFileSync(join(root, 'packages', id, 'discovery.json')));
  }
  return integration;
}

function signingFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    pem: publicKey.export({ type: 'spki', format: 'pem' }),
    index(adapters) {
      const payload = JSON.stringify({ format: 'rovewire-windows-x64-r3-v1', adapters });
      return encode({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') });
    },
  };
}

function releaseMetadata(agents, directory, version) {
  const adapters = {};
  const entries = {};
  for (const id of agents) {
    const bytes = readFileSync(join(directory, filename(id, version)));
    const digest = { size_bytes: bytes.length, sha256: sha256(bytes) };
    entries[id] = { ...digest, version, notes: 'Update ' + id };
    adapters[id] = {
      qualification: { status: 'discoverable', supported_installations: [] },
      artifacts: [{
        ...digest, url: releaseURL(id, version), os: 'windows', arch: 'x64',
        runtime_env: 'native', entry: 'launch.mjs', format: 'zip',
      }],
    };
  }
  return { entries, catalog: { schema_version: 1, catalog_version: version, protocol_revision: 3, adapters } };
}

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

test('stageReleaseAssets uses the same six-part version for one release', t => {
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
    writeFileSync(join(freshDir, filename(id, releaseVersion)), releaseZip(id, releaseVersion));
    writeFileSync(join(freshDir, filename(id, releaseVersion) + '.sha256'), 'sidecar-must-not-upload');
  }
  const signing = signingFixture();
  const { catalog, entries } = releaseMetadata(ids, freshDir, releaseVersion);
  writeFileSync(join(freshDir, 'catalog.json'), encode(catalog));
  writeFileSync(join(updatesDir, 'index.json'), signing.index(entries));
  const integrationZip = join(dir, 'rovewire-integration-v0.0.1.zip');
  const commit = 'b'.repeat(40);
  const integration = integrationFixture(freshDir, catalog, commit);
  writeFileSync(integrationZip, pack(integration));
  writeFileSync(join(notesDir, 'CHANGELOG.md'), '### Features\n');

  const { manifest } = stageReleaseAssets({
    assetsDir, freshDir, updatesDir, integrationZip, notesDir,
    releaseVersion, adapterVersion, commit,
  });
  assert.equal(manifest.packages.length, ids.length + 5);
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
    assert.equal(manifest.packages.filter(p => p.agent_id === id).length, 1);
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
  assert.equal(indexEntry.release_tag, aggregateTag);
  assert.equal(indexEntry.url, 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/' + aggregateTag + '/index.json');
  assert.equal(verifySha256Sums(assetsDir).verified, ids.length + 4);
  const dl = join(dir, 'dl');
  mkdirSync(dl);
  for (const pkg of manifest.packages) copyFileSync(join(assetsDir, pkg.name), join(dl, pkg.name));
  assert.equal(verifyDownloadedPackages(manifest, dl, signing.pem).verified, ids.length + 5);
  assert.throws(() => verifyDownloadedPackages(manifest, dl, signingFixture().pem), /signature verification/);
  const wrong = structuredClone(manifest);
  wrong.packages[0].release_tag = 'v1.2.3';
  assert.throws(() => verifyDownloadedPackages(wrong, dl, signing.pem));
  const duplicate = structuredClone(manifest);
  duplicate.packages[0] = duplicate.packages[1];
  assert.throws(() => verifyDownloadedPackages(duplicate, dl, signing.pem), /duplicate asset/);
  const partial = structuredClone(manifest);
  partial.packages = partial.packages.filter(pkg => pkg.agent_id !== 'cursor');
  assert.throws(() => verifyDownloadedPackages(partial, dl, signing.pem), /Incomplete release/);
  for (const [change, message] of [
    [files => files.set('catalog.json', encode({ ...catalog, catalog_version: '1.2.3' })), /Integration catalog/],
    [files => files.delete('discovery/zcode.json'), /Integration discovery files/],
    [files => files.set('common/dist/contract-data.js', Buffer.from('export const registry = {};')),
      /Integration runtime mismatch/],
    [files => files.delete('common/dist/journal.js'), /Missing common runtime module/],
    [files => files.delete('common/dist/server.d.ts'), /Missing common declarations/],
    [files => files.set('integration.json', encode({
      ...JSON.parse(files.get('integration.json')), r3_contract_sha256: '0'.repeat(64),
    })), /Integration R3 contract digest mismatch/],
  ]) {
    const modified = new Map(integration);
    change(modified);
    const bytes = pack(modified);
    const changed = structuredClone(manifest);
    const entry = changed.packages.find(pkg => pkg.kind === 'integration');
    Object.assign(entry, { size_bytes: bytes.length, sha256: sha256(bytes) });
    writeFileSync(join(dl, integrationName), bytes);
    assert.throws(() => verifyDownloadedPackages(changed, dl, signing.pem), message);
  }
  copyFileSync(join(assetsDir, integrationName), join(dl, integrationName));
  entries.pi.size_bytes++;
  const indexBytes = signing.index(entries);
  writeFileSync(join(dl, 'index.json'), indexBytes);
  Object.assign(indexEntry, { size_bytes: indexBytes.length, sha256: sha256(indexBytes) });
  assert.throws(() => verifyDownloadedPackages(manifest, dl, signing.pem), /Index mismatch for pi/);

  const targetFile = join(dl, 'catalog.json');
  const original = readFileSync(targetFile);
  writeFileSync(targetFile, 'tampered');
  assert.throws(() => verifyDownloadedPackages(manifest, dl, signing.pem), /size_bytes mismatch|sha256 mismatch/);
  rmSync(targetFile);
  assert.throws(() => verifyDownloadedPackages(manifest, dl, signing.pem), /Missing asset/);
  writeFileSync(targetFile, original);

  writeFileSync(join(assetsDir, 'catalog.json'), '{"changed":true}');
  assert.throws(() => verifySha256Sums(assetsDir), /SHA256SUMS digest mismatch/);
});

test('a complete previously published inventory still requires a valid signature, catalog and all checksums', t => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-assets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const version = '0.0.1.26.1224.1';
  const releaseTag = 'v' + version;
  const signing = signingFixture();
  const packages = [];
  const add = (name, kind, bytes, agentId = null) => {
    const filePath = join(dir, name);
    writeFileSync(filePath, bytes);
    packages.push(packageEntry({
      filePath, kind, agentId, version, releaseTag,
      url: 'https://github.com/Rovewire/Rovewire-Adapter/releases/download/' + releaseTag + '/' + name,
    }));
  };
  for (const id of compiledIds) add(filename(id, version), 'adapter', releaseZip(id, version, true), id);
  const { entries, catalog } = releaseMetadata(compiledIds, dir, version);
  add('index.json', 'update-index', signing.index(entries));
  add('catalog.json', 'catalog', encode(catalog));
  const commit = 'a'.repeat(40);
  add('rovewire-integration-v' + version + '.zip', 'integration', pack(integrationFixture(dir, catalog, commit)));
  add('CHANGELOG.md', 'changelog', 'Previous release');
  add('SHA256SUMS.txt', 'checksums', packages.map(p => p.sha256 + '  ' + p.name + '\n').join(''));
  const manifest = buildReleaseManifest({
    releaseVersion: version, adapterVersion: version, commit, packages,
  });
  assert.equal(verifyDownloadedPackages(manifest, dir, signing.pem).verified, compiledIds.length + 5);
  assert.equal(verifySha256Sums(dir).verified, compiledIds.length + 4);
  assert.throws(() => verifyDownloadedPackages(manifest, dir, signingFixture().pem), /signature verification/);
  const malicious = structuredClone(manifest);
  malicious.packages[0].name = '../other.zip';
  assert.throws(() => verifyDownloadedPackages(malicious, dir, signing.pem), /Unknown or duplicate asset/);
  const path = join(dir, 'SHA256SUMS.txt');
  for (const name of ['../other.zip', 'C:\\other.zip', 'SHA256SUMS.txt', 'release-manifest.json']) {
    writeFileSync(path, 'a'.repeat(64) + '  ' + name + '\n');
    assert.throws(() => verifySha256Sums(dir), /flat asset name|Circular checksum/);
  }
});
