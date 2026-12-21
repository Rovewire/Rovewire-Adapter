import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'dist');
const common = join(root, 'packages/common');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

assert.equal(git('status', '--porcelain'), '', 'Commit changes before building a versioned archive');
const commit = git('rev-parse', 'HEAD');
await import('./build-common.mjs');
const { name, version, type, license, engines, main, types, exports } = json(join(common, 'package.json'));
const contract = ['operations.json', 'host-session-r3-request.schema.json', 'host-session-r3-response.schema.json']
  .map(file => json(join(root, 'packages', file)));
const metadata = {
  commit, version, host_session_revision: 3,
  r3_contract_sha256: sha256(JSON.stringify(contract)),
};

mkdirSync(output, { recursive: true });
const work = mkdtempSync(join(output, 'integration-'));
try {
  const stage = join(work, 'stage');
  const extracted = join(work, 'extracted');
  mkdirSync(join(stage, 'common/dist'), { recursive: true });
  mkdirSync(join(stage, 'licenses'));
  mkdirSync(extracted);
  const files = ['integration.json', 'licenses/Apache-2.0.txt', 'common/package.json'];
  writeFileSync(join(stage, files[0]), JSON.stringify(metadata, null, 2) + '\n');
  copyFileSync(join(root, 'LICENSE'), join(stage, files[1]));
  writeFileSync(join(stage, files[2]), JSON.stringify({
    name, version, type, license, engines, main, types, exports,
  }, null, 2) + '\n');
  // Only package declared entry points, even if an older build left extra files in dist.
  for (const entry of Object.values(exports)) {
    for (const file of [entry.default, entry.types]) {
      const relative = 'common/' + file.slice(2);
      copyFileSync(join(common, file), join(stage, relative));
      files.push(relative);
    }
  }
  const filename = 'rovewire-integration-v' + version + '.zip';
  const archive = join(work, filename);
  for (const file of files) utimesSync(join(stage, file), 946684800, 946684800);
  if (process.platform === 'win32') {
    execFileSync('tar.exe', ['-a', '-cf', archive, ...files], { cwd: stage });
    execFileSync('tar.exe', ['-xf', archive], { cwd: extracted });
  } else {
    execFileSync('zip', ['-Xq', archive, ...files], { cwd: stage, env: { ...process.env, TZ: 'UTC' } });
    execFileSync('unzip', ['-q', archive], { cwd: extracted });
  }
  assert.deepEqual(json(join(extracted, 'integration.json')), metadata);
  // The child can read only the extracted tree. Resolve package self-references from common/.
  execFileSync(process.execPath, [
    '--permission', '--allow-fs-read=' + extracted, '--input-type=module',
  ], {
    cwd: join(extracted, 'common'),
    input: readFileSync(new URL('verify-integration.mjs', import.meta.url)),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  assert.equal(git('rev-parse', 'HEAD'), commit);
  assert.equal(git('status', '--porcelain'), '');
  const digest = sha256(readFileSync(archive)) + '  ' + filename;
  copyFileSync(archive, join(output, filename));
  writeFileSync(join(output, filename + '.sha256'), digest + '\n');
  console.log(metadata);
  console.log(digest);
} finally {
  rmSync(work, { recursive: true, force: true });
}
