import assert from 'node:assert/strict';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { inspect, sha256 } from './archive.mjs';
import { compiledIds, ids, sessionHostIds } from './adapter-ids.mjs';
import { contractDigest, maxAdapterBytes, runtimeEntries } from './adapter-archive.mjs';
import {
  ADAPTER_VERSION_RE, RELEASE_VERSION_RE, filename, root,
  validateAdapter, validateDiscovery, validateReleaseCatalog,
} from './validate-contracts.mjs';
import { verifySignedPayload } from './verify-index.mjs';

export const REPOSITORY = 'Rovewire/Rovewire-Adapter';
const KINDS = new Set([
  'adapter', 'integration', 'desktop-portable', 'update-index', 'catalog', 'checksums', 'changelog',
]);
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const releaseUrl = (tag, name) =>
  'https://github.com/' + REPOSITORY + '/releases/download/' + tag + '/' + name;

function inventory(version, agents, dual = false) {
  const assets = new Map();
  for (const arch of dual ? ['x64', 'arm64'] : ['x64']) {
    const suffix = arch === 'arm64' ? '-arm64' : '';
    for (const id of agents) assets.set(filename(id, version, arch), { kind: 'adapter', agentId: id, arch });
    assets.set('rovewire-integration' + suffix + '-v' + version + '.zip', { kind: 'integration', arch });
    assets.set('catalog' + suffix + '.json', { kind: 'catalog', arch });
    assets.set('index' + suffix + '.json', { kind: 'update-index', arch });
  }
  assets.set('CHANGELOG.md', { kind: 'changelog' });
  assets.set('SHA256SUMS.txt', { kind: 'checksums' });
  return assets;
}

function assetStat(dir, name) {
  assert.match(name, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'Expected a flat asset name');
  const stat = lstatSync(join(dir, name), { throwIfNoEntry: false });
  assert.ok(stat?.isFile(), 'Missing asset or non-regular file: ' + name);
  return stat;
}

// Compare the common runtime in the integration ZIP with the signed adapter
// bytes. Never evaluate downloaded modules or assume the current R3 digest.
function commonDigests(files, prefix, expanded) {
  const pkg = JSON.parse(files.get(prefix + 'package.json'));
  assert.equal(pkg.name, '@rovewire-labs/common');
  assert.equal(pkg.type, 'module');
  const modules = ['index', 'gateway-transport', 'gateway-wire', 'json', 'manifest',
    'session-exchange', 'live-window', 'contract-data', 'workspace', 'launch-contract'];
  if (expanded) modules.push('journal', 'server');
  if (expanded && Object.hasOwn(pkg.exports, './recent-history')) modules.push('recent-history');
  const keys = modules.map(name => name === 'index' ? '.' : './' + name);
  assert.deepEqual(Object.keys(pkg.exports).sort(), keys.sort(), 'Unexpected common exports');
  const result = { version: pkg.version };
  for (const name of modules) {
    const entry = pkg.exports[name === 'index' ? '.' : './' + name];
    const path = 'dist/' + name + '.js';
    if (prefix === 'common/') {
      assert.deepEqual(entry, { types: './dist/' + name + '.d.ts', default: './' + path });
      assert.ok(files.get(prefix + entry.types.slice(2))?.length, 'Missing common declarations: ' + name);
    } else {
      assert.equal(entry, './' + path);
    }
    const data = files.get(prefix + path);
    assert.ok(data?.length, 'Missing common runtime module: ' + name);
    result[name] = sha256(data);
  }
  return result;
}

function adapterDigests(bytes, id, version, expanded, arch) {
  const required = ['adapter.json', 'package.json', 'launch.mjs', 'licenses/Apache-2.0.txt'];
  required.push(...runtimeEntries(id));
  const files = inspect(bytes, required);
  const adapter = JSON.parse(files.get('adapter.json'));
  validateAdapter(id, adapter, arch);
  assert.equal(adapter.version, version);
  assert.equal(JSON.parse(files.get('package.json')).version, version);
  return commonDigests(files, 'node_modules/@rovewire-labs/common/', expanded);
}

function verifyIntegration(files, manifest, agents, catalogBytes, runtimeDigests, arch) {
  assert.ok(files.get('catalog.json').equals(catalogBytes), 'Integration catalog differs from release catalog');
  const meta = JSON.parse(files.get('integration.json'));
  assert.equal(meta.commit, manifest.commit, 'Integration commit mismatch');
  assert.match(meta.commit, /^[a-f0-9]{40}$/);
  assert.equal(meta.version, JSON.parse(files.get('common/package.json')).version);
  assert.equal(meta.host_session_revision, 3);
  assert.equal(meta.discovery_schema, 1);
  assert.equal(meta.catalog_schema, 1);
  assert.equal(meta.launch_contract, 1);
  assert.match(meta.r3_contract_sha256, /^[a-f0-9]{64}$/);
  const rules = [...files.keys()].filter(path => path.startsWith('discovery/'));
  assert.deepEqual(rules.sort(), agents.map(id => 'discovery/' + id + '.json').sort(),
    'Integration discovery files differ from the release inventory');
  const common = commonDigests(files, 'common/', agents.some(id => sessionHostIds.includes(id)));
  for (const id of agents) {
    validateDiscovery(id, JSON.parse(files.get('discovery/' + id + '.json')), arch);
    assert.deepEqual(runtimeDigests.get(id), common, 'Integration runtime mismatch for ' + id);
  }
  assert.equal(contractDigest(files.get('common/dist/contract-data.js')), meta.r3_contract_sha256,
    'Integration R3 contract digest mismatch');
}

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
  assert.match(name, /^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'Package name must be a flat file name');
  assert.ok(kind === 'adapter' ? ids.includes(agentId) : agentId === null, 'Invalid package agent_id');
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
  if (extra !== undefined) {
    for (const key of Object.keys(extra)) assert.ok(!(key in entry), 'Reserved package field: ' + key);
    Object.assign(entry, extra);
  }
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

export function verifyDownloadedPackages(manifest, dir, publicKeyPem) {
  assert.ok([1, 2].includes(manifest.schema_version), 'Unsupported manifest schema_version');
  assert.equal(manifest.repository, REPOSITORY);
  assert.match(manifest.release_version, RELEASE_VERSION_RE);
  assert.equal(manifest.adapter_version, manifest.release_version);
  assert.ok(Array.isArray(manifest.packages), 'manifest.packages must be an array');
  // Historical releases must match the complete original set. A partial
  // expansion must never be mistaken for a valid legacy release.
  const expanded = manifest.packages.some(pkg => sessionHostIds.includes(pkg.agent_id));
  const agents = expanded ? ids : compiledIds;
  const dual = manifest.schema_version === 2;
  if (dual) assert.ok(expanded, 'A dual release must include all session hosts');
  const expected = inventory(manifest.release_version, agents, dual);
  assert.equal(manifest.packages.length, expected.size, 'Incomplete release inventory');
  const seen = new Set();
  const targets = new Map();
  for (const arch of dual ? ['x64', 'arm64'] : ['x64']) targets.set(arch, { runtimeDigests: new Map() });
  for (const pkg of manifest.packages) {
    const item = expected.get(pkg.name);
    assert.ok(item && !seen.has(pkg.name), 'Unknown or duplicate asset: ' + pkg.name);
    seen.add(pkg.name);
    assert.equal(pkg.kind, item.kind);
    assert.equal(pkg.agent_id, item.agentId ?? null);
    assert.equal(pkg.os, 'windows');
    assert.equal(pkg.arch, item.arch ?? 'x64');
    const target = targets.get(pkg.arch);
    assert.equal(pkg.release_tag, 'v' + manifest.release_version);
    assert.equal(pkg.version, manifest.release_version);
    assert.equal(pkg.url, releaseUrl(pkg.release_tag, pkg.name));
    const filePath = join(dir, pkg.name);
    const stat = assetStat(dir, pkg.name);
    assert.equal(stat.size, pkg.size_bytes, 'size_bytes mismatch for ' + pkg.name);
    assert.ok(stat.size > 0 && (pkg.kind !== 'adapter' || stat.size <= maxAdapterBytes), 'Invalid asset size');
    const bytes = readFileSync(filePath);
    assert.equal(bytes.length, pkg.size_bytes, 'size_bytes mismatch for ' + pkg.release_tag + '/' + pkg.name);
    assert.equal(sha256(bytes), pkg.sha256, 'sha256 mismatch for ' + pkg.release_tag + '/' + pkg.name);
    if (pkg.kind === 'adapter') {
      target.runtimeDigests.set(pkg.agent_id, adapterDigests(bytes, pkg.agent_id, pkg.version, expanded, pkg.arch));
    } else if (pkg.kind === 'integration') {
      target.integration = inspect(bytes, ['integration.json', 'catalog.json', 'common/package.json', 'licenses/Apache-2.0.txt']);
    } else if (pkg.kind === 'catalog') target.catalogBytes = bytes;
    else if (pkg.kind === 'update-index') target.envelope = bytes;
  }
  for (const name of readdirSync(dir)) {
    assert.ok(name === 'release-manifest.json' || seen.has(name), 'Unlisted release asset: ' + name);
  }
  for (const [arch, target] of targets) verifyTarget(target, arch, manifest, agents, publicKeyPem);
  return { verified: manifest.packages.length };
}

function verifyTarget({ envelope, catalogBytes, integration, runtimeDigests }, arch, manifest, agents, publicKeyPem) {
  const index = verifySignedPayload(envelope,
    publicKeyPem ?? readFileSync(join(root, 'keys/adapter-index-public.pem'), 'utf8'), arch);
  const catalog = JSON.parse(catalogBytes);
  validateReleaseCatalog(catalog, undefined, arch);
  assert.deepEqual(Object.keys(index.adapters).sort(), [...agents].sort(), 'Index adapter set mismatch');
  assert.deepEqual(Object.keys(catalog.adapters).sort(), [...agents].sort(), 'Catalog adapter set mismatch');
  assert.equal(catalog.catalog_version, manifest.release_version);
  verifyIntegration(integration, manifest, agents, catalogBytes, runtimeDigests, arch);
  for (const id of agents) {
    const pkg = manifest.packages.find(item => item.agent_id === id && item.arch === arch);
    assert.equal(pkg.name, filename(id, manifest.release_version, arch));
    const signed = index.adapters[id];
    const artifact = catalog.adapters[id].artifacts[0];
    assert.equal(signed.version, pkg.version);
    assert.equal(artifact.url, pkg.url);
    for (const key of ['size_bytes', 'sha256']) {
      assert.equal(signed[key], pkg[key], 'Index mismatch for ' + id + ' ' + key);
      assert.equal(artifact[key], pkg[key], 'Catalog mismatch for ' + id + ' ' + key);
    }
  }
}

// Non-circular rule: SHA256SUMS.txt lists every staged payload file except
// SHA256SUMS.txt itself and release-manifest.json (which embeds its hash).
export function verifySha256Sums(dir) {
  const sumsPath = join(dir, 'SHA256SUMS.txt');
  assetStat(dir, 'SHA256SUMS.txt');
  const lines = readFileSync(sumsPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const listed = new Set();
  for (const line of lines) {
    const m = line.match(/^([a-f0-9]{64})  (.+)$/);
    assert.ok(m, 'Malformed SHA256SUMS line: ' + line);
    assert.ok(!listed.has(m[2]), 'Duplicate SHA256SUMS entry: ' + m[2]);
    listed.add(m[2]);
    assert.ok(!['release-manifest.json', 'SHA256SUMS.txt'].includes(m[2]), 'Circular checksum entry');
    assetStat(dir, m[2]);
    const filePath = join(dir, m[2]);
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
  armIntegrationZip,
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
  if (armIntegrationZip) {
    for (const id of ids) {
      const name = filename(id, releaseVersion, 'arm64');
      copyFileSync(join(freshDir, 'arm64', name), join(assetsDir, name));
    }
    copyFileSync(armIntegrationZip, join(assetsDir, 'rovewire-integration-arm64-v' + releaseVersion + '.zip'));
    copyFileSync(join(freshDir, 'arm64/catalog.json'), join(assetsDir, 'catalog-arm64.json'));
    copyFileSync(join(updatesDir, 'arm64/index.json'), join(assetsDir, 'index-arm64.json'));
  }
  const payloadNames = readdirSync(assetsDir).sort();
  const sumsText = payloadNames.map(name => sha256(readFileSync(join(assetsDir, name))) + '  ' + name).join('\n') + '\n';
  writeFileSync(join(assetsDir, 'SHA256SUMS.txt'), sumsText);

  const entry = (name, kind, agentId = null, arch) => packageEntry({
    arch,
    filePath: join(assetsDir, name), kind, agentId, version: releaseVersion,
    releaseTag: aggregateTag, url: releaseUrl(aggregateTag, name),
  });
  const packages = Array.from(inventory(releaseVersion, ids, !!armIntegrationZip),
    ([name, { kind, agentId, arch }]) => entry(name, kind, agentId, arch));

  const manifest = buildReleaseManifest({
    repository, releaseVersion, adapterVersion, commit, packages,
  });
  if (armIntegrationZip) manifest.schema_version = 2;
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
      'arm-integration-zip': { type: 'string' },
      'integration-zip': { type: 'string' },
      'notes-dir': { type: 'string' },
      'release-version': { type: 'string' },
      'adapter-version': { type: 'string' },
      'commit': { type: 'string' },
      'repository': { type: 'string', default: REPOSITORY },
      'manifest': { type: 'string' },
      'public-key': { type: 'string' },
    },
  });
  const publicKeyPem = values['public-key'] ? readFileSync(values['public-key'], 'utf8') : undefined;
  if (command === 'build') {
    const staged = stageReleaseAssets({
      assetsDir: values['assets-dir'],
      freshDir: values['fresh-dir'],
      updatesDir: values['updates-dir'],
      armIntegrationZip: values['arm-integration-zip'],
      integrationZip: values['integration-zip'],
      notesDir: values['notes-dir'],
      releaseVersion: values['release-version'],
      adapterVersion: values['adapter-version'],
      commit: values['commit'],
      repository: values.repository,
    });
    verifyDownloadedPackages(staged.manifest, values['assets-dir'], publicKeyPem);
    verifySha256Sums(values['assets-dir']);
    console.log('Staged and locally verified ' + staged.manifest.packages.length + ' manifest package entries');
  } else if (command === 'verify') {
    const manifest = JSON.parse(readFileSync(values.manifest, 'utf8'));
    const result = verifyDownloadedPackages(manifest, values['assets-dir'], publicKeyPem);
    verifySha256Sums(values['assets-dir']);
    console.log('Verified ' + result.verified + ' manifest package entries');
  } else {
    console.error('Usage: build-release-manifest.mjs build|verify [options]');
    process.exit(2);
  }
}
