import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { encode, extract, inspect, pack, publish, sha256 } from './archive.mjs';
import { ids, json, root, validateCatalog, validateDiscovery } from './validate-contracts.mjs';

const output = join(root, 'dist');
const textFile = path => Buffer.from(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'));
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
    ['licenses/Apache-2.0.txt', textFile(join(root, 'LICENSE'))],
    ['common/package.json', encode({ name, version, type, license, engines, main, types, exports })],
    ['catalog.json', textFile(join(root, 'catalog.json'))],
  ]);
  for (const id of ids) {
    files.set('discovery/' + id + '.json', textFile(join(root, 'packages', id, 'discovery.json')));
  }
  for (const entry of Object.values(exports)) {
    for (const file of [entry.default, entry.types]) {
      files.set('common/' + file.slice(2), textFile(join(common, file)));
    }
  }
  const archive = pack(files);
  const extracted = join(work, 'extracted');
  extract(inspect(archive, files.keys()), extracted);
  assert.deepEqual(json(join(extracted, 'integration.json')), metadata);
  validateCatalog(json(join(extracted, 'catalog.json')));
  for (const id of ids) validateDiscovery(id, json(join(extracted, 'discovery', id + '.json')));
  execFileSync(process.execPath, [
    '--permission', '--allow-fs-read=' + extracted, '--input-type=module',
  ], {
    cwd: join(extracted, 'common'),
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
