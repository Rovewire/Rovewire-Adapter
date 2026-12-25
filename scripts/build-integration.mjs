import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { contractDigest, sourceBytes } from './adapter-archive.mjs';
import { compiledIds, ids, sessionHostIds } from './adapter-ids.mjs';
import { encode, extract, inspect, pack, publish, sha256 } from './archive.mjs';
import { json, root, validateCatalog, validateDiscovery } from './validate-contracts.mjs';

const output = join(root, 'dist');
const common = join(root, 'packages/common');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
assert.equal(git('status', '--porcelain'), '', 'Commit changes before building a versioned archive');
const commit = git('rev-parse', 'HEAD');
await import('./build-common.mjs');
const { name, version, type, license, engines, main, types, exports } = json(join(common, 'package.json'));
const contract = ['operations.json', 'host-session-r3-request.schema.json', 'host-session-r3-response.schema.json']
  .map(file => json(join(root, 'packages', file)));
const metadata = {
  commit, version, host_session_revision: 3,
  discovery_schema: 1, catalog_schema: 1, launch_contract: 1,
  r3_contract_sha256: sha256(JSON.stringify(contract)),
};

mkdirSync(output, { recursive: true });
const work = mkdtempSync(join(output, 'integration-'));
try {
  const files = new Map([
    ['integration.json', encode(metadata)],
    ['licenses/Apache-2.0.txt', sourceBytes(join(root, 'LICENSE'))],
    ['common/package.json', encode({ name, version, type, license, engines, main, types, exports })],
    ['catalog.json', sourceBytes(join(root, 'catalog.json'))],
  ]);
  for (const id of ids) {
    files.set('discovery/' + id + '.json', sourceBytes(join(root, 'packages', id, 'discovery.json')));
  }
  for (const entry of Object.values(exports)) {
    assert.match(entry.default, /^\.\/dist\/[\w-]+\.js$/);
    assert.equal(entry.types, entry.default.slice(0, -3) + '.d.ts');
    for (const file of [entry.default, entry.types]) {
      files.set('common/' + file.slice(2), sourceBytes(join(common, file)));
    }
  }
  assert.equal(contractDigest(files.get('common/dist/contract-data.js')), metadata.r3_contract_sha256,
    'Generated contract data differs from the registry and schemas');
  const archive = pack(files);
  const extracted = join(work, 'extracted');
  extract(inspect(archive, files.keys()), extracted);
  assert.deepEqual(json(join(extracted, 'integration.json')), metadata);
  validateCatalog(json(join(extracted, 'catalog.json')));
  for (const id of ids) validateDiscovery(id, json(join(extracted, 'discovery', id + '.json')));
  execFileSync(process.execPath, [
    '--permission', '--allow-fs-read=' + extracted, '--input-type=module', '-',
    JSON.stringify({ compiledIds, sessionHostIds }),
  ], {
    cwd: join(extracted, 'common'),
    env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
    input: readFileSync(new URL('verify-integration.mjs', import.meta.url)),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('status', '--porcelain'), '');
  console.log(metadata);
  publish(output, 'rovewire-integration-v' + version + '.zip', archive);
} finally {
  rmSync(work, { recursive: true, force: true });
}
