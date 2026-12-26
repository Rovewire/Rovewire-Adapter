import assert from 'node:assert/strict';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sessionHostIds } from './adapter-ids.mjs';
import { encode, inspect, sha256 } from './archive.mjs';
import { filename, json, root } from './validate-contracts.mjs';

export const maxAdapterBytes = 64 * 1024 * 1024;
const common = join(root, 'packages/common');
const prefix = 'node_modules/@rovewire-labs/common/';

// Both connectors are statically imported by the same session host. Keep the
// minimum independent of the checkout when inspecting a downloaded release.
const sessionModules = Object.freeze([
  'acp-config', 'acp-events', 'acp-interactions', 'acp', 'changes', 'controls',
  'host', 'index', 'installation', 'interactions', 'inventory', 'pool', 'rpc',
  'turn', 'zcode-projection', 'zcode-rpc', 'zcode',
].map(name => 'session-host/' + name + '.mjs'));

// Adapter-specific entries used by launch.mjs, its drivers and the isolated
// builder smoke test. A working standalone CLI alone cannot start a managed host.
export function runtimeEntries(id) {
  if (sessionHostIds.includes(id)) return sessionModules;
  switch (id) {
    case 'codex':
      return ['dist/cli.js', 'dist/index.js', 'dist/discovery.js', 'dist/compatibility.js',
        'dist/host.js', 'dist/server.js'];
    case 'pi':
      return ['dist/cli.js', 'dist/pi/discovery.js', 'dist/pi/approval.js', 'dist/host.js', 'dist/server.js'];
    case 'dsh':
      return ['dist/index.js', 'dsh-bootstrap.mjs', 'dist/dsh-host.js'];
    case 'claude-code':
    case 'antigravity':
      return ['dist/cli.js', 'dist/installation.js', 'dist/host.js', 'dist/server.js',
        'dist/driver.js', 'dist/native-history.js', 'dist/journal.js', 'index.mjs'];
    default:
      assert.fail('Unknown adapter ' + id);
  }
}

// packages/common/generate.mjs emits one double-encoded JSON literal per
// export. Decode just those literals, keeping historical releases independent
// of the checkout and never importing JavaScript from a downloaded archive.
export function contractDigest(bytes) {
  const lines = bytes.toString('utf8').trim().split(/\r?\n/);
  const names = ['registry', 'requests', 'responses'];
  assert.equal(lines.length, names.length, 'Unexpected contract-data module');
  const contract = names.map((name, index) => {
    const prefix = 'export const ' + name + ' = JSON.parse(';
    const line = lines[index];
    assert.ok(line.startsWith(prefix) && line.endsWith(');'), 'Unexpected contract export ' + name);
    const encoded = JSON.parse(line.slice(prefix.length, -2));
    assert.equal(typeof encoded, 'string');
    return JSON.parse(encoded);
  });
  return sha256(JSON.stringify(contract));
}

export function sourceBytes(path) {
  assert.ok(lstatSync(path).isFile(), 'Expected regular file: ' + path);
  return Buffer.from(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'));
}

// The session host's package.json and lockfile belong to the test harness.
// Only sibling ES modules form its runtime, including the shared entry.
export function sessionHostSources(dir = join(root, 'packages/session-host')) {
  assert.ok(lstatSync(dir).isDirectory(), 'Expected session-host directory');
  const files = new Map();
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.mjs')) continue;
    const bytes = sourceBytes(join(dir, name));
    assert.ok(bytes.length, 'Empty session host module: ' + name);
    files.set('session-host/' + name, bytes);
  }
  for (const name of sessionModules) assert.ok(files.has(name), 'Missing ' + name);
  return files;
}

export function runtimePackage(adapter) {
  const id = adapter.agent_id;
  const { name, version, type, engines } = sessionHostIds.includes(id) ? {
    name: '@rovewire-labs/' + id + '-rovewire', version: adapter.version,
    type: 'module', engines: { node: '>=' + adapter.min_node_version },
  } : json(join(root, 'packages', id, 'package.json'));
  return { name, version, type, engines, main: './' + adapter.entry };
}

export function commonPackage() {
  const { name, version, license, type, exports } = json(join(common, 'package.json'));
  assert.equal(name, '@rovewire-labs/common');
  const runtime = {};
  for (const [key, entry] of Object.entries(exports)) {
    assert.match(entry.default, /^\.\/dist\/[\w-]+\.js$/);
    runtime[key] = entry.default;
  }
  return { name, version, license, type, exports: runtime };
}

export function adapterFiles(adapter) {
  const pkg = commonPackage();
  const files = sessionHostIds.includes(adapter.agent_id) ? sessionHostSources() : new Map();
  files.set('adapter.json', sourceBytes(join(root, 'packages', adapter.agent_id, 'adapter.json')));
  files.set('package.json', encode(runtimePackage(adapter)));
  files.set('launch.mjs', sourceBytes(join(root, 'scripts/launch.mjs')));
  files.set('licenses/Apache-2.0.txt', sourceBytes(join(root, 'LICENSE')));
  files.set(prefix + 'package.json', encode(pkg));
  for (const file of Object.values(pkg.exports)) {
    files.set(prefix + file.slice(2), sourceBytes(join(common, file)));
  }
  return files;
}

// Cataloging and signing must enforce the same runtime layout as the builder.
// These checks also work in a clean checkout without a compiled common/dist.
export function inspectAdapter(bytes, adapter) {
  assert.ok(bytes.length <= maxAdapterBytes, 'Oversized adapter ZIP');
  const commonPkg = commonPackage();
  const required = [
    'adapter.json', 'package.json', adapter.entry, 'licenses/Apache-2.0.txt',
    prefix + 'package.json', ...Object.values(commonPkg.exports).map(file => prefix + file.slice(2)),
  ];
  const files = inspect(bytes, [...required, ...runtimeEntries(adapter.agent_id)]);
  assert.deepEqual(JSON.parse(files.get('adapter.json')), adapter, 'Adapter manifest mismatch');
  assert.deepEqual(JSON.parse(files.get('package.json')), runtimePackage(adapter), 'Runtime package mismatch');
  assert.deepEqual(JSON.parse(files.get(prefix + 'package.json')), commonPkg, 'Common package mismatch');
  if (sessionHostIds.includes(adapter.agent_id)) {
    const modules = sessionHostSources();
    assert.deepEqual([...files.keys()].sort(), [...required, ...modules.keys()].sort(),
      'Unexpected session host ZIP layout');
    for (const [name, data] of modules) {
      assert.ok(files.get(name).equals(data), 'Session host source mismatch: ' + name);
    }
    assert.ok(files.get(adapter.entry).equals(sourceBytes(join(root, 'scripts/launch.mjs'))),
      'Launcher source mismatch');
  }
  return files;
}

export function readAdapterArchive(directory, adapter) {
  const name = filename(adapter.agent_id, adapter.version);
  const path = join(directory, name);
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && stat.size <= maxAdapterBytes, 'Invalid adapter ZIP: ' + name);
  const bytes = readFileSync(path);
  const digest = sha256(bytes);
  assert.equal(sourceBytes(path + '.sha256').toString().trim(), digest + '  ' + name);
  inspectAdapter(bytes, adapter);
  return { bytes, digest };
}
