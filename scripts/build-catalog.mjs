import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readAdapterArchive } from './adapter-archive.mjs';
import { encode } from './archive.mjs';
import { adapterVersion, ids, json, readAdapter, releaseURL, root, validateCatalog } from './validate-contracts.mjs';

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
  const { bytes, digest } = readAdapterArchive(values.out, expected);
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
console.log('Verified and indexed ' + ids.length + ' adapter ZIPs');
