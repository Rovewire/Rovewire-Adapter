import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect, pack } from './archive.mjs';
import { adapterVersion, filename, ids, json, readAdapter, releaseURL, root, validateAdapter, validateCatalog, validateDiscovery } from './validate-contracts.mjs';

const discovery = id => json(join(root, 'packages', id, 'discovery.json'));
const catalog = () => json(join(root, 'catalog.json'));

test('all release manifests, discovery sources and catalog targets agree', () => {
  for (const id of ids) {
    assert.equal(readAdapter(id).entry,'launch.mjs');
    validateDiscovery(id, discovery(id));
    readAdapter(id);
  }
  validateCatalog(catalog());
});

function rejectRule(id, change) {
  const rule = discovery(id);
  change(rule.platforms[0]);
  assert.throws(() => validateDiscovery(id, rule));
}

test('no executable directives, arbitrary substitutions, extra keys or traversal', () => {
  for (const path of ['../codex.exe', '${SECRET}/codex.exe', '${LOCALAPPDATA}/../codex.exe',
    'https://example.org/cli', '%TEMP%/codex.exe', 'powershell -File script.ps1']) {
    rejectRule('codex', p => { p.sources[0].path = path; });
  }
  for (const runtime_env of ['wsl', 'remote']) rejectRule('codex', p => { p.runtime_env = runtime_env; });
  rejectRule('codex', p => { p.sources[0].command = 'run'; });
  rejectRule('codex', p => { p.sources[0].type = 'script'; });
  rejectRule('claude-code', p => { p.sources[1].version_depth = 2; });
  rejectRule('codex', p => { p.sources.find(s => s.type === 'appx').publisher_id = 'other'; });
  rejectRule('codex', p => { p.sources.find(s => s.type === 'npm').entries.pop(); });
  rejectRule('codex', p => { p.sources.find(s => s.type === 'npm').roots.splice(1, 1); });
});

test('agent identity evidence and exclusions cannot be weakened', () => {
  rejectRule('antigravity', p => { p.sources.find(s => s.type === 'path').names.push('Antigravity.exe'); });
  rejectRule('antigravity', p => { delete p.exclusions; });
  rejectRule('pi', p => { p.sources[0].package = 'pi@2.0.5'; });
  rejectRule('pi', p => { p.identity.package = 'pi'; });
  rejectRule('pi', p => { p.identity.require_package = false; });
  rejectRule('pi', p => { p.sources.pop(); });
  rejectRule('dsh', p => { p.identity.engines.node = '>=20'; });
  rejectRule('dsh', p => { p.identity.bin.dsh = '../bin.js'; });
  rejectRule('dsh', p => { p.exclusions.segments = []; });
  rejectRule('dsh', p => { p.exclusions.unowned_commands = false; });
});

test('reject inconsistent versions, target IDs, qualifications, paths and downloads', () => {
  const adapter = readAdapter('pi');
  for (const patch of [{ entry: '../entry' }, { version: '1' }, { agent_id: 'dsh' },
    { protocol_revision: 2 }, { launch_contract: 2 }, { command: 'run' }]) {
    assert.throws(() => validateAdapter('pi', { ...adapter, ...patch }));
  }
  for (const patch of [{ sha256: 'a' }, { size_bytes: 0 }, { runtime_env: 'wsl' },
    { format: 'tar' }, { url: 'https://example.org/other.zip' }, { entry: 'dist/index.js' }]) {
    const data = catalog();
    Object.assign(data.adapters.pi.artifacts[0], patch);
    assert.throws(() => validateCatalog(data));
  }
  for (const status of ['approved', 'release_qualified']) {
    const data = catalog();
    data.adapters.dsh.qualification = { status, supported_installations: [] };
    assert.throws(() => validateCatalog(data));
  }
});

test('ZIP verification rejects unsafe members before extraction', () => {
  const data = Buffer.from('data');
  for (const path of ['../x', '/x', 'a/../../x', 'a\\x', 'C:/x', 'a//x', 'a/CON.txt', 'name.']) {
    assert.throws(() => pack(new Map([[path, data]])));
  }
  assert.throws(() => pack(new Map([['CLI', data], ['cli', data]])));
  const bytes = pack(new Map([['abc/x', data]]));
  assert.deepEqual(inspect(bytes, ['abc/x']).get('abc/x'), data);
  assert.throws(() => inspect(bytes, ['dist/cli.js']));
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  for (const mutate of [
    b => b.writeUInt32LE(0o120777 * 65536, central + 38),
    b => b.write('../xx', central + 46),
    b => b.write('../xx', 30),
    b => b.write('fake', 35),
  ]) {
    const tampered = Buffer.from(bytes);
    mutate(tampered);
    assert.throws(() => inspect(tampered, []));
  }
});

test('filename and releaseURL accept explicit versions and env override safely', t => {
  assert.equal(filename('pi', '26.1224.1'), 'pi-windows-x64-v26.1224.1.zip');
  assert.equal(releaseURL('pi', '26.0105.1'),
    'https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapters-v26.0105.1/pi-windows-x64-v26.0105.1.zip');
  const previous = process.env.ROVEWIRE_ADAPTER_VERSION;
  t.after(() => {
    if (previous === undefined) delete process.env.ROVEWIRE_ADAPTER_VERSION;
    else process.env.ROVEWIRE_ADAPTER_VERSION = previous;
  });
  try {
    process.env.ROVEWIRE_ADAPTER_VERSION = '26.0105.1';
    assert.equal(adapterVersion(), '26.0105.1');
    assert.equal(filename('dsh'), 'dsh-windows-x64-v26.0105.1.zip');
    assert.equal(releaseURL('dsh'),
      'https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapters-v26.0105.1/dsh-windows-x64-v26.0105.1.zip');
    process.env.ROVEWIRE_ADAPTER_VERSION = '26.0105';
    assert.throws(() => adapterVersion());
  } finally {
    if (previous === undefined) delete process.env.ROVEWIRE_ADAPTER_VERSION;
    else process.env.ROVEWIRE_ADAPTER_VERSION = previous;
  }
});

test('adapter schema accepts leading-zero components and catalog version must match adapter', () => {
  const base = readAdapter('pi');
  validateAdapter('pi', { ...base, version: '26.0105.1' });
  validateAdapter('pi', { ...base, version: '26.1224.1' });
  assert.throws(() => validateAdapter('pi', { ...base, version: '26.0000000.1' }));
  const data = catalog();
  data.catalog_version = data.catalog_version === '9.9.9' ? '8.8.8' : '9.9.9';
  assert.throws(() => validateCatalog(data));
});
