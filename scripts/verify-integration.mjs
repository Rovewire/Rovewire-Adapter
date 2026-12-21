// Run from the extracted common directory, with read access limited to the archive.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as api from '@rovewire-labs/common';

const meta = JSON.parse(readFileSync('../integration.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
assert.equal(pkg.version, meta.version);
const subpaths = ['.', './gateway-transport', './gateway-wire', './json', './manifest',
  './session-exchange', './live-window', './contract-data'];
assert.deepEqual(Object.keys(pkg.exports).sort(), subpaths.sort());
for (const subpath of subpaths) {
  const entry = await import(pkg.name + subpath.slice(1));
  for (const key of Object.keys(entry)) assert.equal(api[key], entry[key]);
}
assert.equal(api.hello.revision, meta.host_session_revision);
const data = JSON.stringify([api.registry, api.requests, api.responses]);
assert.equal(createHash('sha256').update(data).digest('hex'), meta.r3_contract_sha256);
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
console.log('Isolated ZIP verified: package exports, R3 contract, GatewayTransport and validRequest');
