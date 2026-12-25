import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { sha256 } from './archive.mjs';
import { ADAPTER_VERSION_RE, RELEASE_VERSION_RE, filename, ids } from './validate-contracts.mjs';

export const REPOSITORY = 'Rovewire/Rovewire-Adapter';
const KINDS = new Set([
  'adapter', 'integration', 'desktop-portable', 'update-index', 'catalog', 'checksums', 'changelog',
]);
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const releaseUrl = (tag, name) =>
  'https://github.com/' + REPOSITORY + '/releases/download/' + tag + '/' + name;

export function packageEntry({
  filePath,
  name = basename(filePath),
  kind,
  agentId = null,
  os = 'windows',
  arch = 'x64',
  version,
  releaseTag,
  url,
  extra,
}) {
  assert.ok(KINDS.has(kind), 'Unsupported package kind: ' + kind);
  assert.equal(typeof name, 'string', 'Package name is required');
  assert.ok(name && !name.includes('/') && !name.includes('\\'), 'Package name must be a flat file name');
  assert.equal(agentId === null || typeof agentId === 'string', true, 'agent_id must be string or null');
  assert.ok(typeof os === 'string' && os && typeof arch === 'string' && arch, 'os and arch are required');
  assert.ok(typeof version === 'string' && version, 'version is required');
  assert.ok(typeof releaseTag === 'string' && releaseTag, 'releaseTag is required');
  assert.ok(typeof url === 'string' && url.startsWith('https://'), 'https url is required');
  const bytes = readFileSync(filePath);
  const digest = sha256(bytes);
  assert.match(digest, /^[a-f0-9]{64}$/);
  const entry = {
    name,
    kind,
    agent_id: agentId,
    os,
    arch,
    version,
    size_bytes: bytes.length,
    sha256: digest,
    release_tag: releaseTag,
    url,
  };
  if (extra !== undefined) Object.assign(entry, extra);
  return entry;
}

export function buildReleaseManifest({
  repository = REPOSITORY,
  releaseVersion,
  adapterVersion,
  commit,
  createdAt = new Date().toISOString(),
  packages,
}) {
  assert.ok(typeof repository === 'string' && repository.includes('/'), 'repository must be owner/name');
  assert.ok(typeof releaseVersion === 'string' && releaseVersion, 'releaseVersion is required');
  assert.match(releaseVersion, RELEASE_VERSION_RE,
    'releaseVersion must have six numeric components of 1-6 digits each');
  assert.match(adapterVersion, ADAPTER_VERSION_RE,
    'adapterVersion must have 1-6 numeric components of 1-6 digits each');
  assert.equal(adapterVersion, releaseVersion, 'adapterVersion must equal releaseVersion');
  assert.ok(typeof commit === 'string' && commit.length > 0, 'commit is required');
  assert.ok(typeof createdAt === 'string' && createdAt, 'createdAt is required');
  assert.ok(Array.isArray(packages), 'packages array is required');
  return {
    schema_version: 1,
    repository,
    release_version: releaseVersion,
    adapter_version: adapterVersion,
    commit,
    created_at: createdAt,
    packages,
  };
}

export function verifyDownloadedPackages(manifest, dir) {
  assert.equal(manifest.schema_version, 1, 'Unsupported manifest schema_version');
  assert.ok(Array.isArray(manifest.packages), 'manifest.packages must be an array');
  for (const pkg of manifest.packages) {
    assert.equal(pkg.release_tag, 'v' + manifest.release_version);
    assert.equal(pkg.version, manifest.release_version);
    assert.equal(pkg.url, releaseUrl(pkg.release_tag, pkg.name));
    const filePath = join(dir, pkg.name);
    assert.ok(existsSync(filePath), 'Missing asset ' + pkg.name + ' for tag ' + pkg.release_tag);
    const bytes = readFileSync(filePath);
    assert.equal(bytes.length, pkg.size_bytes, 'size_bytes mismatch for ' + pkg.release_tag + '/' + pkg.name);
    assert.equal(sha256(bytes), pkg.sha256, 'sha256 mismatch for ' + pkg.release_tag + '/' + pkg.name);
  }
  const read = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  const index = JSON.parse(read('index.json').payload);
  const catalog = read('catalog.json');
  assert.deepEqual(Object.keys(index.adapters).sort(), [...ids].sort());
  assert.equal(catalog.catalog_version, manifest.release_version);
  for (const id of ids) {
    const pkg = manifest.packages.find(item => item.agent_id === id);
    assert.equal(pkg.name, filename(id, manifest.release_version));
    const signed = index.adapters[id];
    const artifact = catalog.adapters[id].artifacts[0];
    assert.equal(signed.version, pkg.version);
    assert.equal(artifact.url, pkg.url);
    for (const key of ['size_bytes', 'sha256']) {
      assert.equal(signed[key], pkg[key], 'Index mismatch for ' + id + ' ' + key);
      assert.equal(artifact[key], pkg[key], 'Catalog mismatch for ' + id + ' ' + key);
    }
  }
  return { verified: manifest.packages.length };
}

// Non-circular rule: SHA256SUMS.txt lists every staged payload file except
// SHA256SUMS.txt itself and release-manifest.json (which embeds its hash).
export function verifySha256Sums(dir) {
  const sumsPath = join(dir, 'SHA256SUMS.txt');
  const lines = readFileSync(sumsPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const listed = new Set();
  for (const line of lines) {
    const m = line.match(/^([a-f0-9]{64})  (.+)$/);
    assert.ok(m, 'Malformed SHA256SUMS line: ' + line);
    assert.ok(!listed.has(m[2]), 'Duplicate SHA256SUMS entry: ' + m[2]);
    listed.add(m[2]);
    const filePath = join(dir, m[2]);
    assert.ok(existsSync(filePath), 'SHA256SUMS target missing: ' + m[2]);
    assert.equal(sha256(readFileSync(filePath)), m[1], 'SHA256SUMS digest mismatch for ' + m[2]);
  }
  for (const name of readdirSync(dir)) {
    if (name === 'SHA256SUMS.txt' || name === 'release-manifest.json') continue;
    assert.ok(listed.has(name), 'Payload file missing from SHA256SUMS.txt: ' + name);
  }
  return { verified: listed.size };
}

export function stageReleaseAssets({
  assetsDir,
  freshDir,
  updatesDir,
  integrationZip,
  notesDir,
  releaseVersion,
  adapterVersion,
  commit,
  repository = REPOSITORY,
}) {
  mkdirSync(assetsDir, { recursive: true });
  assert.deepEqual(readdirSync(assetsDir), [], 'assetsDir must be empty: ' + assetsDir);
  assert.match(adapterVersion, ADAPTER_VERSION_RE,
    'adapterVersion must have 1-6 numeric components of 1-6 digits each');
  assert.match(releaseVersion, RELEASE_VERSION_RE,
    'releaseVersion must have six numeric components of 1-6 digits each');
  assert.equal(adapterVersion, releaseVersion, 'adapterVersion must equal releaseVersion');
  const aggregateTag = 'v' + releaseVersion;

  const adapterNames = ids.map(id => filename(id, releaseVersion));
  for (const name of adapterNames) {
    copyFileSync(join(freshDir, name), join(assetsDir, name));
  }
  const integrationName = 'rovewire-integration-v' + releaseVersion + '.zip';
  copyFileSync(integrationZip, join(assetsDir, integrationName));
  copyFileSync(join(freshDir, 'catalog.json'), join(assetsDir, 'catalog.json'));
  copyFileSync(join(notesDir, 'CHANGELOG.md'), join(assetsDir, 'CHANGELOG.md'));
  copyFileSync(join(updatesDir, 'index.json'), join(assetsDir, 'index.json'));
  const payloadNames = [...adapterNames, integrationName, 'catalog.json', 'CHANGELOG.md', 'index.json'].sort();
  const sumsText = payloadNames.map(name => sha256(readFileSync(join(assetsDir, name))) + '  ' + name).join('\n') + '\n';
  writeFileSync(join(assetsDir, 'SHA256SUMS.txt'), sumsText);

  const entry = (name, kind, agentId = null) => packageEntry({
    filePath: join(assetsDir, name), kind, agentId, version: releaseVersion,
    releaseTag: aggregateTag, url: releaseUrl(aggregateTag, name),
  });
  const packages = [
    ...ids.map(id => entry(filename(id, releaseVersion), 'adapter', id)),
    entry(integrationName, 'integration'),
    entry('catalog.json', 'catalog'),
    entry('index.json', 'update-index'),
    entry('CHANGELOG.md', 'changelog'),
    entry('SHA256SUMS.txt', 'checksums'),
  ];

  const manifest = buildReleaseManifest({
    repository, releaseVersion, adapterVersion, commit, packages,
  });
  writeJson(join(assetsDir, 'release-manifest.json'), manifest);
  return { manifest, manifestPath: join(assetsDir, 'release-manifest.json'), payloadNames };
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const { values } = parseArgs({
    args: rest,
    options: {
      'assets-dir': { type: 'string' },
      'fresh-dir': { type: 'string' },
      'updates-dir': { type: 'string' },
      'integration-zip': { type: 'string' },
      'notes-dir': { type: 'string' },
      'release-version': { type: 'string' },
      'adapter-version': { type: 'string' },
      'commit': { type: 'string' },
      'repository': { type: 'string', default: REPOSITORY },
      'manifest': { type: 'string' },
    },
  });
  if (command === 'build') {
    const staged = stageReleaseAssets({
      assetsDir: values['assets-dir'],
      freshDir: values['fresh-dir'],
      updatesDir: values['updates-dir'],
      integrationZip: values['integration-zip'],
      notesDir: values['notes-dir'],
      releaseVersion: values['release-version'],
      adapterVersion: values['adapter-version'],
      commit: values['commit'],
      repository: values.repository,
    });
    verifyDownloadedPackages(staged.manifest, values['assets-dir']);
    verifySha256Sums(values['assets-dir']);
    console.log('Staged and locally verified ' + staged.manifest.packages.length + ' manifest package entries');
  } else if (command === 'verify') {
    const manifest = JSON.parse(readFileSync(values.manifest, 'utf8'));
    const result = verifyDownloadedPackages(manifest, values['assets-dir']);
    verifySha256Sums(values['assets-dir']);
    console.log('Verified ' + result.verified + ' manifest package entries');
  } else {
    console.error('Usage: build-release-manifest.mjs build|verify [options]');
    process.exit(2);
  }
}
