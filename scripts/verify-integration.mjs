// Run from the extracted common directory, with read access limited to the archive.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import * as api from '@rovewire-labs/common';

const meta = JSON.parse(readFileSync('../integration.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const catalog = JSON.parse(readFileSync('../catalog.json', 'utf8'));
// Pass the trusted registry as data so imports stay confined to the extracted ZIP.
const { compiledIds, sessionHostIds } = JSON.parse(process.argv[2]);
const ids = Object.keys(catalog.adapters);
const hasSessionHost = ids.some(id => sessionHostIds.includes(id));
const expected = hasSessionHost ? [...compiledIds, ...sessionHostIds] : compiledIds;
assert.deepEqual([...ids].sort(), [...expected].sort(), 'Unexpected integration adapter set');
if (hasSessionHost) assert.deepEqual(api.sessionAgents, sessionHostIds, 'Launch registry mismatch');
assert.equal(pkg.name, '@rovewire-labs/common');
assert.equal(pkg.version, meta.version);
const subpaths = ['.', './gateway-transport', './gateway-wire', './json', './manifest',
  './session-exchange', './live-window', './contract-data', './workspace', './launch-contract'];
if (typeof api.recentWindow === 'function') subpaths.push('./recent-history');
// The original five-adapter release predates the standalone session modules.
const standalone = hasSessionHost ? { './journal': 'Journal', './server': 'serve' } : {};
assert.deepEqual(Object.keys(pkg.exports).sort(), [...subpaths, ...Object.keys(standalone)].sort());
for (const subpath of subpaths) {
  const entry = await import(pkg.name + subpath.slice(1));
  for (const key of Object.keys(entry)) assert.equal(api[key], entry[key]);
}
for (const [subpath, symbol] of Object.entries(standalone)) {
  const entry = await import(pkg.name + subpath.slice(1));
  assert.equal(typeof entry[symbol], 'function', subpath);
}
assert.equal(meta.launch_contract, 1);
assert.equal(meta.discovery_schema, 1);
assert.equal(meta.catalog_schema, 1);
assert.equal(catalog.schema_version, meta.catalog_schema);
assert.match(catalog.catalog_version, /^[0-9]{1,6}(\.[0-9]{1,6}){0,5}$/);
assert.equal(catalog.protocol_revision, meta.host_session_revision);
assert.deepEqual(readdirSync('../discovery').sort(), ids.map(id => id + '.json').sort());
for (const id of ids) {
  const rule = JSON.parse(readFileSync('../discovery/' + id + '.json', 'utf8'));
  assert.equal(rule.schema_version, meta.discovery_schema);
  assert.equal(rule.agent_id, id);
  assert.equal(rule.adapter_id, id);
  assert.ok(catalog.adapters[id].artifacts.length);
  assert.ok(api.validLaunchContract({
    schema_version: meta.launch_contract, agent_id: id, installation_id: 'fixture',
    runtime_env: 'native', generation: 1, host_ref: id,
    installation: { kind: 'native', entry_path: 'C:/agent/cli.exe' },
    state_dir: 'C:/state', token_file: 'C:/token', listen: { host: '127.0.0.1', port: 0 },
    workspaces: [],
  }));
}
assert.equal(api.hello.revision, meta.host_session_revision);
const data = JSON.stringify([api.registry, api.requests, api.responses]);
assert.equal(createHash('sha256').update(data).digest('hex'), meta.r3_contract_sha256);
if (hasSessionHost) {
  const modes = ['mode.list', 'mode.select'];
  const host = { host: 'fixture', version: '1', adapter: catalog.catalog_version, content: ['text'] };
  const legacy = api.manifest({ ...host, enabled: [] });
  const enabled = api.manifest({ ...host, enabled: modes });
  for (const op of modes) {
    assert.equal(api.registry[op].optional, true);
    assert.ok(!Object.hasOwn(legacy.operations, op), 'Unexpected legacy mode capability');
    assert.equal(enabled.operations[op].enabled, true);
  }
  assert.deepEqual(enabled.operations['mode.list'].directions, ['read']);
  assert.deepEqual(enabled.operations['mode.select'].directions, ['write']);
  assert.deepEqual(enabled.operations['mode.select'].preconditions, ['entity_revision']);
}
const transport = new api.GatewayTransport({ gatewayCommand: process.execPath });
assert.equal(transport.state, 'idle');
await transport.close();
assert.equal(transport.state, 'closed');
const request = {
  method: 'host_exchange', revision: 3, op: 'host.describe',
  request_id: '00000000-0000-4000-8000-000000000001', target: {}, body: {},
};
assert.equal(api.validRequest(request), true);
assert.equal(api.validRequest({ ...request, revision: 2 }), false);
console.log('Isolated ZIP verified: package exports, R3 contract, discovery, catalog, launch, GatewayTransport and validRequest');
