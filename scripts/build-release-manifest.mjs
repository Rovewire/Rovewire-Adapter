import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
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

export function verifyDownloadedPackages(manifest, dirByTag) {
  assert.equal(manifest.schema_version, 1, 'Unsupported manifest schema_version');
  assert.ok(Array.isArray(manifest.packages), 'manifest.packages must be an array');
  for (const pkg of manifest.packages) {
    const dir = dirByTag[pkg.release_tag];
    assert.ok(dir, 'No directory mapped for release_tag ' + pkg.release_tag);
    const filePath = join(dir, pkg.name);
    assert.ok(existsSync(filePath), 'Missing asset ' + pkg.name + ' for tag ' + pkg.release_tag);
    const bytes = readFileSync(filePath);
    assert.equal(bytes.length, pkg.size_bytes, 'size_bytes mismatch for ' + pkg.release_tag + '/' + pkg.name);
    assert.equal(sha256(bytes), pkg.sha256, 'sha256 mismatch for ' + pkg.release_tag + '/' + pkg.name);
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

export function localDirByTag(manifest, { assetsDir, updatesDir }) {
  const map = {};
  for (const pkg of manifest.packages) {
    if (pkg.release_tag === 'v' + manifest.release_version) {
      if (assetsDir) map[pkg.release_tag] = assetsDir;
    } else if (pkg.release_tag.startsWith('adapter-') || pkg.release_tag === 'adapter-index-v1') {
      if (updatesDir) map[pkg.release_tag] = updatesDir;
    }
  }
  return map;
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
  for (const name of ['CHANGELOG.md', 'CHANGELOG.zh-CN.md']) {
    copyFileSync(join(notesDir, name), join(assetsDir, name));
  }

  const payloadNames = [...adapterNames, integrationName, 'catalog.json', 'CHANGELOG.md', 'CHANGELOG.zh-CN.md'].sort();
  const sumsText = payloadNames.map(name => sha256(readFileSync(join(assetsDir, name))) + '  ' + name).join('\n') + '\n';
  writeFileSync(join(assetsDir, 'SHA256SUMS.txt'), sumsText);

  const packages = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const name = adapterNames[i];
    packages.push(packageEntry({
      filePath: join(assetsDir, name),
      kind: 'adapter',
      agentId: id,
      version: releaseVersion,
      releaseTag: aggregateTag,
      url: releaseUrl(aggregateTag, name),
    }));
  }
  packages.push(packageEntry({
    filePath: join(assetsDir, integrationName),
    kind: 'integration',
    version: releaseVersion,
    releaseTag: aggregateTag,
    url: releaseUrl(aggregateTag, integrationName),
  }));
  packages.push(packageEntry({
    filePath: join(assetsDir, 'catalog.json'),
    kind: 'catalog',
    version: releaseVersion,
    releaseTag: aggregateTag,
    url: releaseUrl(aggregateTag, 'catalog.json'),
  }));
  packages.push(packageEntry({
    filePath: join(assetsDir, 'SHA256SUMS.txt'),
    kind: 'checksums',
    version: releaseVersion,
    releaseTag: aggregateTag,
    url: releaseUrl(aggregateTag, 'SHA256SUMS.txt'),
  }));
  for (const name of ['CHANGELOG.md', 'CHANGELOG.zh-CN.md']) {
    packages.push(packageEntry({
      filePath: join(assetsDir, name),
      kind: 'changelog',
      version: releaseVersion,
      releaseTag: aggregateTag,
      url: releaseUrl(aggregateTag, name),
    }));
  }
  for (const id of ids) {
    const name = filename(id, adapterVersion);
    const tag = 'adapter-' + id + '-v' + adapterVersion;
    packages.push(packageEntry({
      filePath: join(updatesDir, name),
      kind: 'adapter',
      agentId: id,
      version: releaseVersion,
      releaseTag: tag,
      url: releaseUrl(tag, name),
    }));
  }
  packages.push(packageEntry({
    filePath: join(updatesDir, 'index.json'),
    kind: 'update-index',
    version: releaseVersion,
    releaseTag: 'adapter-index-v1',
    url: releaseUrl('adapter-index-v1', 'index.json'),
  }));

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
      'tag-dir': { type: 'string', multiple: true },
      'sums-dir': { type: 'string' },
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
    const dirByTag = localDirByTag(staged.manifest, {
      assetsDir: resolve(values['assets-dir']),
      updatesDir: resolve(values['updates-dir']),
    });
    verifyDownloadedPackages(staged.manifest, dirByTag);
    verifySha256Sums(resolve(values['assets-dir']));
    console.log('Staged and locally verified ' + staged.manifest.packages.length + ' manifest package entries');
  } else if (command === 'verify') {
    const manifest = JSON.parse(readFileSync(values.manifest, 'utf8'));
    const dirByTag = localDirByTag(manifest, {
      assetsDir: values['assets-dir'] ? resolve(values['assets-dir']) : undefined,
      updatesDir: values['updates-dir'] ? resolve(values['updates-dir']) : undefined,
    });
    for (const pair of values['tag-dir'] || []) {
      const eq = pair.indexOf('=');
      assert.ok(eq > 0, 'Invalid --tag-dir mapping: ' + pair);
      dirByTag[pair.slice(0, eq)] = resolve(pair.slice(eq + 1));
    }
    const result = verifyDownloadedPackages(manifest, dirByTag);
    if (values['sums-dir']) verifySha256Sums(values['sums-dir']);
    console.log('Verified ' + result.verified + ' manifest package entries');
  } else {
    console.error('Usage: build-release-manifest.mjs build|verify [options]');
    process.exit(2);
  }
}
