import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect, pack } from './archive.mjs';
import { compiledIds, sessionHostIds } from './adapter-ids.mjs';
import {
  adapterVersion,
  filename,
  ids,
  json,
  readAdapter,
  releaseURL,
  releaseVersion,
  root,
  validateAdapter,
  validateCatalog,
  validateDiscovery,
  validateReleaseCatalog,
} from './validate-contracts.mjs';

const discovery = id => json(join(root, 'packages', id, 'discovery.json'));
const catalog = () => json(join(root, 'catalog.json'));
const frozenUrlOptions = () => ({ urlFor: id => releaseURL(id, readAdapter(id).version) });
const VERSION_ENV = ['ROVEWIRE_ADAPTER_VERSION', 'ROVEWIRE_RELEASE_VERSION'];
const SIX = '0.0.1.26.1224.1';

function clearVersionEnv(t) {
  const saved = Object.fromEntries(VERSION_ENV.map(key => [key, process.env[key]]));
  for (const key of VERSION_ENV) delete process.env[key];
  t.after(() => {
    for (const key of VERSION_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

test('all release manifests, discovery sources and catalog targets agree', () => {
  for (const id of ids) {
    assert.equal(readAdapter(id).entry, 'launch.mjs');
    validateDiscovery(id, discovery(id));
  }
  validateCatalog(catalog(), frozenUrlOptions());
});

test('public schemas and both release inventories agree with the ordered registry', () => {
  const schema = name => json(join(root, 'schemas', name + '.schema.json'));
  assert.equal(new Set(ids).size, 15);
  assert.equal(sessionHostIds.length, 10);
  const { id, sessionId } = schema('adapter').$defs;
  assert.deepEqual(id.oneOf[0].enum, compiledIds);
  assert.deepEqual(sessionId.enum, sessionHostIds);
  assert.deepEqual(schema('discovery').oneOf.map(item => item.$ref), ids.map(id => '#/$defs/' + id));
  const { legacyAdapters, currentAdapters } = schema('catalog').$defs;
  for (const [group, expected] of [[legacyAdapters, compiledIds], [currentAdapters, ids]]) {
    assert.deepEqual(group.required, expected);
    assert.deepEqual(Object.keys(group.properties), expected);
  }
});

test('legacy downloads remain verifiable, but current builds cannot omit any session host', () => {
  const historical = catalog();
  historical.catalog_version = '0.0.1.26.1224.1';
  for (const id of sessionHostIds) delete historical.adapters[id];
  for (const id of compiledIds) {
    historical.adapters[id].artifacts[0].url = releaseURL(id, historical.catalog_version);
  }
  validateReleaseCatalog(historical);
  assert.throws(() => validateCatalog(historical, {
    urlFor: id => releaseURL(id, historical.catalog_version),
  }), /Incomplete build catalog/);
  for (const id of ids) {
    const incomplete = catalog();
    delete incomplete.adapters[id];
    assert.throws(() => validateReleaseCatalog(incomplete), /catalog schema/);
  }
  historical.adapters.pi.artifacts[0].url = releaseURL('codex', historical.catalog_version);
  assert.throws(() => validateReleaseCatalog(historical));
});

test('compiled adapters require the Node minimum in the original Windows manifests', () => {
  for (const id of compiledIds) {
    const adapter = readAdapter(id);
    const { min_node_version, ...missing } = adapter;
    assert.equal(min_node_version, id === 'dsh' ? '24.9.0' : '22.19.0');
    assert.throws(() => validateAdapter(id, missing), /min_node_version/);
    const wrong = id === 'dsh' ? '22.19.0' : '24.9.0';
    assert.throws(() => validateAdapter(id, { ...adapter, min_node_version: wrong }), /min_node_version/);
  }
});

test('session modules require the declared Node minimum and exact adapter identity', () => {
  for (const id of sessionHostIds) {
    const adapter = readAdapter(id);
    assert.equal(adapter.min_node_version, '24.17.0');
    const { min_node_version, ...missing } = adapter;
    assert.throws(() => validateAdapter(id, missing));
    for (const patch of [
      { min_node_version: '24.9.0' }, { adapter_id: 'pi' }, { entry: 'session-host/index.mjs' },
      { runtime: 'bash' }, { protocol_revision: 2 }, { launch_contract: 2 }, { permission: 'all' },
    ]) assert.throws(() => validateAdapter(id, { ...adapter, ...patch }));
  }
  assert.throws(() => readAdapter('qoder-cn'), /Unknown adapter/);
  assert.throws(() => filename('../zcode', SIX), /Unknown adapter/);
});

function rejectRule(id, change) {
  const rule = discovery(id);
  change(rule.platforms[0]);
  assert.throws(() => validateDiscovery(id, rule));
}

test('session discovery rejects changed identities, extra sources, substitutions and alternate IDs', () => {
  for (const id of sessionHostIds) {
    rejectRule(id, p => { p.sources.push({ type: 'path', names: ['other.exe'] }); });
    rejectRule(id, p => { p.sources.shift(); });
    rejectRule(id, p => { p.identity.executable = 'untrusted.exe'; });
    rejectRule(id, p => { p.sources[0].command = 'run'; });
    rejectRule(id, p => { p.sources[0].path = '${TEMP}/../cli.exe'; });
    assert.throws(() => validateDiscovery(id, { ...discovery(id), adapter_id: 'pi' }));
  }
  rejectRule('minimax-code', p => { p.identity.require_package = false; });
  rejectRule('opencode', p => { p.sources.find(s => s.type === 'desktop').entry = '../other.exe'; });
  rejectRule('kilo', p => { p.sources[0].platform_package = '@other/cli'; });
  rejectRule('qoder', p => {
    p.sources.find(s => s.package === '@qodercn-ai/qoderclicn').bin_key = 'qodercli';
  });
  assert.throws(() => validateDiscovery('qoder-cn', discovery('qoder')), /Unknown adapter/);
});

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

test('DSH discovery only accepts the reviewed kernel and Node engine pairs', () => {
  const rule = discovery('dsh');
  const engines = rule.platforms[0].identity.engines;
  const range = '^24.22.3 || >=26.13.1';
  const reviewed = { '0.3.0-rc.4': range, '0.3.0-rc.5': range };
  assert.deepEqual(engines.node_by_version, reviewed);
  validateDiscovery('dsh', rule);
  delete engines.node_by_version;
  validateDiscovery('dsh', rule);
  for (const invalid of [
    null, {}, range, { ...reviewed, '*': range }, { ...reviewed, '0.3.0-rc.3': range },
    { '0.3.0-rc.4': range }, { '0.3.0-rc.5': range },
    { ...reviewed, '0.3.0-rc.4': '>=24.9.0' }, { ...reviewed, '0.3.0-rc.5': '>=24.9.0' },
    { ...reviewed, '0.4.0-alpha.2': range },
  ]) rejectRule('dsh', p => { p.identity.engines.node_by_version = invalid; });
  rejectRule('dsh', p => { delete p.identity.engines.node; });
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
  for (const patch of [{ entry: '../entry' }, { version: '1.0.0.0.0.0.0' }, { agent_id: 'dsh' },
    { protocol_revision: 2 }, { launch_contract: 2 }, { command: 'run' }]) {
    assert.throws(() => validateAdapter('pi', { ...adapter, ...patch }));
  }
  for (const patch of [{ sha256: 'a' }, { size_bytes: 0 }, { runtime_env: 'wsl' },
    { format: 'tar' }, { url: 'https://example.org/other.zip' }, { entry: 'dist/index.js' }]) {
    const data = catalog();
    Object.assign(data.adapters.pi.artifacts[0], patch);
    assert.throws(() => validateCatalog(data, frozenUrlOptions()));
  }
  for (const status of ['approved', 'release_qualified']) {
    const data = catalog();
    data.adapters.dsh.qualification = { status, supported_installations: [] };
    assert.throws(() => validateCatalog(data, frozenUrlOptions()));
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

test('filename and releaseURL resolve checked-in versions by default and use six-part release URLs via either env', t => {
  clearVersionEnv(t);

  assert.equal(filename('pi', SIX), 'pi-windows-x64-v' + SIX + '.zip');
  assert.equal(releaseURL('pi', SIX),
    'https://github.com/Rovewire/Rovewire-Adapter/releases/download/v' + SIX + '/pi-windows-x64-v' + SIX + '.zip');
  const checkedIn = readAdapter('pi').version;
  assert.equal(filename('pi'), 'pi-windows-x64-v' + checkedIn + '.zip');
  assert.equal(releaseURL('pi'), releaseURL('pi', checkedIn));
  assert.equal(releaseURL('pi', '0.0.1'),
    'https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapters-v0.0.1/pi-windows-x64-v0.0.1.zip');

  process.env.ROVEWIRE_ADAPTER_VERSION = SIX;
  assert.equal(adapterVersion(), SIX);
  assert.equal(releaseVersion(), undefined);
  assert.equal(filename('pi'), 'pi-windows-x64-v' + SIX + '.zip');
  assert.equal(releaseURL('pi'),
    'https://github.com/Rovewire/Rovewire-Adapter/releases/download/v' + SIX + '/pi-windows-x64-v' + SIX + '.zip');

  delete process.env.ROVEWIRE_ADAPTER_VERSION;
  process.env.ROVEWIRE_RELEASE_VERSION = SIX;
  assert.equal(adapterVersion(), SIX);
  assert.equal(releaseVersion(), SIX);
  assert.equal(filename('pi'), 'pi-windows-x64-v' + SIX + '.zip');
  assert.equal(releaseURL('pi'),
    'https://github.com/Rovewire/Rovewire-Adapter/releases/download/v' + SIX + '/pi-windows-x64-v' + SIX + '.zip');

  process.env.ROVEWIRE_ADAPTER_VERSION = SIX;
  assert.equal(adapterVersion(), SIX);
  assert.equal(releaseURL('pi'), releaseURL('pi', SIX));
  // An explicit baseline version still resolves to the frozen development URL.
  assert.equal(releaseURL('pi', '0.0.1'),
    'https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapters-v0.0.1/pi-windows-x64-v0.0.1.zip');

  process.env.ROVEWIRE_ADAPTER_VERSION = '26.1224.1';
  assert.throws(() => adapterVersion(), /must match/);
  delete process.env.ROVEWIRE_RELEASE_VERSION;
  process.env.ROVEWIRE_ADAPTER_VERSION = '26.0105';
  assert.equal(adapterVersion(), '26.0105');
  process.env.ROVEWIRE_ADAPTER_VERSION = '26.0000000.1';
  assert.throws(() => adapterVersion());
  process.env.ROVEWIRE_ADAPTER_VERSION = '26.0105.1.1.1.1.1';
  assert.throws(() => adapterVersion());
  process.env.ROVEWIRE_ADAPTER_VERSION = SIX;
  process.env.ROVEWIRE_RELEASE_VERSION = '26.1224.1';
  assert.throws(() => releaseURL('pi'));
});

test('catalog schema and validation accept legacy and six-part official URLs only', t => {
  clearVersionEnv(t);
  const legacy = catalog();
  validateCatalog(legacy, frozenUrlOptions());

  const six = catalog();
  for (const id of ids) six.adapters[id].artifacts[0].url = releaseURL(id, SIX);
  validateCatalog(six, { urlFor: id => releaseURL(id, SIX) });

  for (const badUrl of [
    releaseURL('pi', SIX).replace('/v' + SIX, '/adapter-pi-v' + SIX),
    releaseURL('pi', SIX).replace('/v' + SIX, '/v1.2.3.4.5.6'),
    'https://example.com/Rovewire/Rovewire-Adapter/releases/download/v' + SIX + '/pi-windows-x64-v' + SIX + '.zip',
    'https://github.com/Other/Repo/releases/download/v' + SIX + '/pi-windows-x64-v' + SIX + '.zip',
    'https://github.com/Rovewire/Rovewire-Adapter/releases/download/v' + SIX + '/pi-windows-x64-v' + SIX + '.zip/extra',
    'https://github.com/Rovewire/Rovewire-Adapter/releases/download/v0.0.1.26.0000000.1/pi-windows-x64-v0.0.1.26.0000000.1.zip',
    'https://github.com/Rovewire/Rovewire-Adapter/releases/download/v' + SIX + '/pi-linux-x64-v' + SIX + '.zip',
    'https://github.com/Rovewire/Rovewire-Adapter/releases/download/adapters-v0.0.1/pi-windows-x64-v0.0.1.zip.evil',
  ]) {
    const data = catalog();
    data.adapters.pi.artifacts[0].url = badUrl;
    assert.throws(() => validateCatalog(data, { urlFor: () => badUrl }));
  }
});

test('adapter schema accepts 1-6 numeric components and catalog version must match adapter', () => {
  const base = readAdapter('pi');
  validateAdapter('pi', { ...base, version: '0.0.1' });
  validateAdapter('pi', { ...base, version: '1.2' });
  validateAdapter('pi', { ...base, version: '0.0.1.26' });
  validateAdapter('pi', { ...base, version: SIX });
  assert.throws(() => validateAdapter('pi', { ...base, version: '0.0.1.26.0000000.1' }));
  assert.throws(() => validateAdapter('pi', { ...base, version: '0.0.1.26.1224.1.1' }));
  const data = catalog();
  data.catalog_version = data.catalog_version === '9.9.9' ? '8.8.8' : '9.9.9';
  assert.throws(() => validateCatalog(data, frozenUrlOptions()));
});
