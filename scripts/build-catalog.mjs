import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { encode, inspect, sha256 } from './archive.mjs';
import { adapterVersion, filename, ids, json, readAdapter, releaseURL, root, validateCatalog } from './validate-contracts.mjs';

const { values } = parseArgs({ options: {
  out: { type: 'string', default: join(root, 'dist') },
  qualifications: { type: 'string' },
} });
const matrix = values.qualifications ? json(values.qualifications) : {};
assert.ok(matrix && typeof matrix === 'object' && !Array.isArray(matrix));
for (const key of Object.keys(matrix)) assert.ok(ids.includes(key), 'Unknown adapter ' + key);

const adapters = {};
for (const id of ids) {
  const expected = readAdapter(id);
  const path = join(values.out, filename(id));
  const bytes = readFileSync(path);
  const digest = sha256(bytes);
  assert.equal(readFileSync(path + '.sha256', 'utf8').trim(), digest + '  ' + filename(id));
  const files = inspect(bytes, ['adapter.json', expected.entry, 'licenses/Apache-2.0.txt',
    'node_modules/@rovewire-labs/common/package.json']);
  assert.deepEqual(JSON.parse(files.get('adapter.json')), expected);
  const qualification = Object.hasOwn(matrix, id) ? matrix[id] : {
    status: 'discoverable', supported_installations: [],
  };
  adapters[id] = {
    qualification,
    artifacts: [{
      os: expected.platform, arch: expected.arch, runtime_env: 'native', format: 'zip',
      entry: expected.entry, url: releaseURL(id), size_bytes: bytes.length, sha256: digest,
    }],
  };
}
const catalog = { schema_version: 1, catalog_version: adapterVersion(), protocol_revision: 3, adapters };
validateCatalog(catalog);
writeFileSync(join(values.out, 'catalog.json'), encode(catalog));
console.log('Verified and indexed five adapter ZIPs');
