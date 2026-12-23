import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
} from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { filename, json, readAdapter, root } from './validate-contracts.mjs';
import { encode, extract, inspect, pack, publish } from './archive.mjs';

const { values } = parseArgs({ options: {
  adapter: { type: 'string' }, platform: { type: 'string' }, arch: { type: 'string' },
  out: { type: 'string', default: join(root, 'dist') },
} });
const id = values.adapter;
const adapter = readAdapter(id);
assert.equal(values.platform, adapter.platform);
assert.equal(values.arch, adapter.arch);
const output = resolve(values.out);
const dir = join(root, 'packages', id);
const common = join(root, 'packages/common');
const files = new Map();

function add(name, path) {
  assert.ok(lstatSync(path).isFile(), 'Expected regular file: ' + path);
  files.set(name, Buffer.from(readFileSync(path, 'utf8').replaceAll('\r\n', '\n')));
}

function includeRuntime(source, prefix) {
  assert.ok(lstatSync(source).isDirectory());
  for (const item of readdirSync(source, { withFileTypes: true })) {
    const path = join(source, item.name);
    const name = prefix + '/' + item.name;
    assert.ok(!item.isSymbolicLink(), 'Symlink in runtime: ' + name);
    if (item.isDirectory()) includeRuntime(path, name);
    else if (/\.(?:[cm]?js|json)$/.test(name)) add(name, path);
  }
}

function compile(cwd, outDir) {
  const npm = args => execFileSync('npm', args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  npm(['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline']);
  const args = outDir ? ['--', '--outDir', relative(cwd, outDir)] : [];
  npm(['run', 'build', ...args]);
}

function bundleCommon() {
  const { name, version, license, type, exports } = json(join(common, 'package.json'));
  const prefix = 'node_modules/' + name;
  const runtime = {};
  for (const [key, entry] of Object.entries(exports)) {
    runtime[key] = entry.default;
    add(prefix + '/' + entry.default.slice(2), join(common, entry.default));
  }
  files.set(prefix + '/package.json', encode({ name, version, license, type, exports: runtime }));
}

// Cordis is a required peer of the plugin entry. Include its locked runtime
// closure without bundling the agent, TS compiler, types or optional plugins.
function bundleDsh() {
  const lock = json(join(dir, 'package-lock.json')).packages;
  const queue = new Set(['@deepseek-ai/cordis', '@deepseek-ai/schemastery']);
  for (const name of queue) {
    const prefix = 'node_modules/' + name;
    const pkgDir = join(dir, prefix);
    assert.ok(lstatSync(pkgDir).isDirectory());
    const pkg = json(join(pkgDir, 'package.json'));
    assert.equal(pkg.name, name);
    assert.equal(pkg.version, lock[prefix].version);
    for (const dependency of Object.keys(pkg.dependencies ?? {})) queue.add(dependency);
    add(prefix + '/package.json', join(pkgDir, 'package.json'));
    add('licenses/' + name.replace('/', '-') + '.txt', join(pkgDir, 'LICENSE'));
    const folder = name === '@standard-schema/spec' ? 'dist' : 'lib';
    includeRuntime(join(pkgDir, folder), prefix + '/' + folder);
  }
  for (const name of ['client.js', 'cordis.patch.yml']) add(name, join(dir, name));
}

function smoke(cwd) {
  const rejected = spawnSync(process.execPath, [
    '--permission','--allow-fs-read='+cwd,adapter.entry,'managed-1-test',
  ],{cwd,input:Buffer.from([0,0,0,2,123,125]),timeout:15000,env:{...process.env,NODE_OPTIONS:'',NODE_PATH:''}});
  assert.equal(rejected.status,1);
  assert.equal(rejected.stdout.readUInt32BE(),rejected.stdout.length-4);
  assert.deepEqual(JSON.parse(rejected.stdout.subarray(4)),{error:'invalid_request'});
  const result = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=' + cwd, id==='dsh'?'dist/index.js':'dist/cli.js', ...(id === 'pi' ? ['--help'] : []),
  ], { cwd, encoding: 'utf8', timeout: 15000, env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' } });
  if (result.error) throw result.error;
  // Existing CLIs reject an absent installation. Reaching that specific error
  // without access to any sibling source verifies the static import graph.
  if (['codex', 'claude-code', 'antigravity'].includes(id)) {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, id === 'codex' ? /"code":"invalid_host_binary"/ : /"code":"invalid_request"/);
  } else {
    assert.equal(result.status, 0, result.stderr);
    if (id === 'pi') assert.match(result.stdout, /pi-rovewire/);
  }
}

mkdirSync(output, { recursive: true });
// Use a private, package-relative output for npm on Windows, including when
// the requested archive destination contains spaces or shell metacharacters.
mkdirSync(join(dir, 'dist'), { recursive: true });
const work = mkdtempSync(join(dir, 'dist/build-'));
try {
  compile(common);
  const compiled = join(work, 'compiled');
  compile(dir, compiled);
  add('adapter.json', join(dir, 'adapter.json'));
  add('launch.mjs',join(root,'scripts/launch.mjs'));
  if(id==='dsh')add('dsh-bootstrap.mjs',join(dir,'scripts/bootstrap.mjs'));
  add('licenses/Apache-2.0.txt', join(root, 'LICENSE'));
  const { name, version, type, engines } = json(join(dir, 'package.json'));
  files.set('package.json', encode({ name, version, type, engines, main: './' + adapter.entry }));
  includeRuntime(compiled, 'dist');
  bundleCommon();
  if (id === 'dsh') bundleDsh();
  if (['claude-code', 'antigravity'].includes(id)) add('index.mjs', join(dir, 'index.mjs'));
  const bytes = pack(files);
  const members = inspect(bytes, ['adapter.json', adapter.entry, 'licenses/Apache-2.0.txt']);
  const extracted = join(work, 'extracted');
  extract(members, extracted);
  assert.deepEqual(json(join(extracted, 'adapter.json')), adapter);
  smoke(extracted);
  publish(output, filename(id), bytes);
} finally {
  rmSync(work, { recursive: true, force: true });
}
