import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { inspectAdapter, runtimeEntries, sessionHostSources } from './adapter-archive.mjs';
import { fixtureFiles } from './adapter-fixture.mjs';
import { compiledIds, sessionHostIds } from './adapter-ids.mjs';
import { encode, pack } from './archive.mjs';
import { readAdapter, root } from './validate-contracts.mjs';

function rejectIncomplete(manifest, original, paths) {
  inspectAdapter(pack(original), manifest);
  for (const name of paths) {
    for (const empty of [false, true]) {
      const files = new Map(original);
      if (empty) files.set(name, Buffer.alloc(0));
      else files.delete(name);
      const bytes = pack(files);
      assert.throws(() => inspectAdapter(bytes, manifest), { message: 'Missing ZIP entry: ' + name },
        manifest.agent_id + ': ' + (empty ? 'empty ' : 'absent ') + name);
    }
  }
}

test('compiled adapters require the managed launch modules even when the standalone entry exists', () => {
  const cliHost = ['index.mjs', 'dist/cli.js', 'dist/driver.js', 'dist/host.js', 'dist/installation.js',
    'dist/journal.js', 'dist/native-history.js', 'dist/server.js'];
  const entries = {
    codex: ['dist/cli.js', 'dist/index.js', 'dist/compatibility.js', 'dist/discovery.js',
      'dist/host.js', 'dist/server.js'],
    'claude-code': cliHost,
    antigravity: cliHost,
    dsh: ['dsh-bootstrap.mjs', 'dist/index.js', 'dist/dsh-host.js'],
    pi: ['dist/cli.js', 'dist/host.js', 'dist/server.js', 'dist/pi/discovery.js', 'dist/pi/approval.js'],
  };
  for (const id of compiledIds) {
    const manifest = readAdapter(id);
    const files = fixtureFiles(manifest);
    for (const name of entries[id]) files.set(name, Buffer.from('export {};\n'));
    rejectIncomplete(manifest, files, ['launch.mjs', ...entries[id]]);
  }
  assert.throws(() => runtimeEntries('qoder-cn'), /Unknown adapter/);
});

test('session ZIPs contain exactly the shared top-level modules and adapter-specific launch metadata', () => {
  const source = join(root, 'packages/session-host');
  const modules = readdirSync(source).filter(name => name.endsWith('.mjs')).sort();
  assert.ok(modules.includes('inventory.mjs'));
  for (const id of sessionHostIds) {
    assert.deepEqual([...runtimeEntries(id)].sort(), modules.map(name => 'session-host/' + name));
    const manifest = readAdapter(id);
    const files = fixtureFiles(manifest);
    const bytes = pack(files);
    assert.ok(bytes.equals(pack(new Map([...files].reverse()))));
    const members = inspectAdapter(bytes, manifest);
    assert.deepEqual(JSON.parse(members.get('package.json')), {
      name: '@rovewire-labs/' + id + '-rovewire', version: manifest.version, type: 'module',
      engines: { node: '>=24.17.0' }, main: './launch.mjs',
    });
    assert.deepEqual([...members.keys()].filter(path => path.startsWith('session-host/')),
      modules.map(name => 'session-host/' + name));
    for (const name of modules) {
      assert.equal(members.get('session-host/' + name).toString(),
        readFileSync(join(source, name), 'utf8').replaceAll('\r\n', '\n'));
    }
  }
});

test('every shared connector and its dependencies must be present and nonempty in a session ZIP', () => {
  const manifest = readAdapter('zcode');
  rejectIncomplete(manifest, fixtureFiles(manifest), runtimeEntries('zcode'));
});

test('session source collection excludes package files, tests, nested modules and symlinks', t => {
  const source = mkdtempSync(join(tmpdir(), 'session-modules-'));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  for (const name of ['package.json', 'package-lock.json', 'README.md', 'index.js']) {
    writeFileSync(join(source, name), 'not runtime');
  }
  for (const name of ['tests', 'node_modules', 'dist']) {
    mkdirSync(join(source, name));
    writeFileSync(join(source, name, 'extra.mjs'), 'export {};');
  }
  const modules = [...runtimeEntries('cursor'), 'session-host/extra.mjs'].sort();
  for (const path of modules) {
    if (path !== 'session-host/inventory.mjs') {
      writeFileSync(join(source, basename(path)), 'export {};\r\n');
    }
  }
  assert.throws(() => sessionHostSources(source), /Missing session-host\/inventory\.mjs/);
  writeFileSync(join(source, 'inventory.mjs'), 'export {};\r\n');
  assert.deepEqual([...sessionHostSources(source)], modules.map(path => [path, Buffer.from('export {};\n')]));
  if (process.platform !== 'win32') {
    symlinkSync('package.json', join(source, 'linked.mjs'));
    assert.throws(() => sessionHostSources(source), /regular file/);
  }
});

test('session ZIPs reject mismatched metadata, substituted sources and additional files', () => {
  const manifest = readAdapter('cursor');
  const original = fixtureFiles(manifest);
  const common = 'node_modules/@rovewire-labs/common/';
  rejectIncomplete(manifest, original, [common + 'dist/journal.js', common + 'dist/server.js']);
  const badPackage = { ...JSON.parse(original.get('package.json')), main: './other.mjs' };
  for (const [name, bytes, expected] of [
    ['adapter.json', encode(readAdapter('zcode')), /Adapter manifest mismatch/],
    ['package.json', encode(badPackage), /Runtime package mismatch/],
    ['launch.mjs', Buffer.from('export {};'), /Launcher source mismatch/],
    ['session-host/inventory.mjs', Buffer.from('export {};'),
      /Session host source mismatch: session-host\/inventory\.mjs/],
    [common + 'package.json', encode({}), /Common package mismatch/],
    ...['session-host/tests/unit.mjs', 'session-host/package.json', 'session-host/extra.mjs',
      'node_modules/extra/index.js', 'dist/cli.js']
      .map(name => [name, Buffer.from('extra'), /Unexpected session host ZIP layout/]),
  ]) {
    const files = new Map(original);
    files.set(name, bytes);
    const archive = pack(files);
    assert.throws(() => inspectAdapter(archive, manifest), expected, name);
  }
});
