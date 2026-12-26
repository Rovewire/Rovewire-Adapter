import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import test from 'node:test';
import { qualify, qoderWindowsRelease } from '../installation.mjs';

const windows = process.platform === 'win32';
const suffix = windows ? '.exe' : '';
const target = (windows ? 'windows' : process.platform) + '-' + process.arch;
const invalid = { message:'invalid_host_binary' };

function write(path, content, mode = 0o600) {
  mkdirSync(dirname(path), { recursive:true });
  writeFileSync(path, content, { mode });
  return path;
}

function fixture(t) {
  function temporary(base) {
    const dir = realpathSync.native(mkdtempSync(join(base, 'installation test 中文-')));
    t.after(() => rmSync(dir, { recursive:true, force:true }));
    return dir;
  }
  const root = temporary(tmpdir());
  let local = root;
  if (windows && root.startsWith('\\\\')) {
    // A share can host the selected install, but never home or host state.
    // A runner using a UNC TEMP can supply a separate local scratch via TMP.
    const base = [process.env.TMP, process.env.TEMP, process.env.ROVEWIRE_TEST_LOCAL_TEMP]
      .find(dir => /^[a-z]:[\\/]/i.test(dir ?? ''));
    assert.ok(base, 'A UNC installation fixture needs a local TMP or ROVEWIRE_TEST_LOCAL_TEMP');
    local = temporary(base);
  }
  const home = join(local, 'home');
  const state = join(local, 'state');
  mkdirSync(state);
  mkdirSync(home);
  const env = {
    HOME:'wrong-profile', USERPROFILE:'wrong-profile', PATH:join(root, 'untrusted bin'),
    NODE_OPTIONS:'--require=do-not-load', NODE_PATH:'do-not-load', LD_PRELOAD:'do-not-load',
    ROVEWIRE_TOKEN:'private', OPENAI_API_KEY:'unrelated', USER_SECRET:'private',
    COPILOT_GITHUB_TOKEN:'copilot', CURSOR_API_KEY:'cursor', KIMI_API_KEY:'kimi',
    QODER_PERSONAL_ACCESS_TOKEN:'global', QODERCN_PERSONAL_ACCESS_TOKEN:'cn',
    HERMES_HOME:join(home, '.hermes'), MINIMAX_DATA_DIR:join(home, '.minimax'),
    CLINE_BIN_PATH:'wrong', KILO_BIN_PATH:'wrong', OPENCODE_BIN_PATH:'wrong',
  };
  if (windows) env.SystemRoot = process.env.SystemRoot;
  function resolve(agent, kind, entry_path, package_root) {
    const installation = { kind, entry_path };
    if (package_root !== undefined) installation.package_root = package_root;
    return qualify({ agent, installation, home, state, env });
  }
  return { root, local, home, state, env, resolve };
}

// Only inspect synthetic images as package assets. None is a runnable program.
function imageHeader(subsystem = 3) {
  const bytes = Buffer.alloc(256);
  if (windows) {
    bytes.write('MZ');
    bytes.writeUInt32LE(64, 60);
    bytes.write('PE', 64);
    bytes.writeUInt16LE(process.arch === 'arm64' ? 0xaa64 : 0x8664, 68);
    bytes.writeUInt16LE(112, 84);
    bytes.writeUInt16LE(2, 86);
    bytes.writeUInt16LE(0x20b, 88);
    bytes.writeUInt16LE(subsystem, 156);
  } else if (process.platform === 'darwin') {
    bytes.writeUInt32BE(0xcffaedfe);
  } else {
    bytes.writeUInt32BE(0x7f454c46);
    bytes[4] = 2;
    bytes[5] = 1;
    bytes.writeUInt16LE(3, 16);
    bytes.writeUInt16LE(process.arch === 'arm64' ? 183 : 62, 18);
  }
  return bytes;
}

function manifest(root, pkg) {
  return write(join(root, 'package.json'), JSON.stringify(pkg));
}

test('an entry observed by the launcher is checked once without caching the next request', async t => {
  const f = fixture(t);
  const name = '@moonshot-ai/kimi-code';
  const root = join(f.root, 'node_modules', name);
  const entry = write(join(root, 'dist/main.mjs'), 'export {}');
  const metadata = manifest(root, {name, version:'2.11.0', bin:{kimi:'./dist/main.mjs'}});
  const installation = await f.resolve('kimi-code', 'npm', entry, root);
  const native = t.mock.method(realpathSync, 'native');
  const count = path => native.mock.calls.filter(call => call.arguments[0] === path).length;
  const check = path => {
    const real = realpathSync.native(path);
    installation.verify({path, real, stat:statSync(real, {bigint:true})});
  };
  check(entry);
  assert.equal(count(entry), 1);
  assert.equal(count(metadata), 1);
  assert.equal(count(process.execPath), 1);
  check(metadata);
  assert.equal(count(entry), 2);
  writeFileSync(entry, 'export const replaced = true');
  assert.throws(() => check(entry), invalid);
  assert.throws(installation.verify, invalid);
});

for (const [agent, name, key, path, args, account] of [
  ['kimi-code', '@moonshot-ai/kimi-code', 'kimi', 'dist/main.mjs', ['acp'], 'KIMI_API_KEY'],
  ['minimax-code', '@minimax-ai/code', 'mcode', 'cli.js', ['acp'], 'MINIMAX_DATA_DIR'],
  ['qoder', '@qoder-ai/qodercli', 'qodercli', 'bundle/qodercli.js', ['--acp'], 'QODER_PERSONAL_ACCESS_TOKEN'],
  ['qoder', '@qodercn-ai/qoderclicn', 'qoderclicn', 'bundle/qoderclicn.js', ['--acp'], 'QODERCN_PERSONAL_ACCESS_TOKEN'],
]) {
  test(name + ' uses the owned script, its own account and the embedding runtime', async t => {
    const f = fixture(t);
    const root = join(f.root, 'node_modules', name);
    const entry = write(join(root, path), 'throw Error("must never probe a package")');
    manifest(root, { name, version:'2.10.1-beta.3', bin:{ [key]:'./' + path } });
    const result = await f.resolve(agent, 'npm', entry, root);
    assert.equal(result.agent, agent);
    assert.equal(result.version, '2.10.1-beta.3');
    assert.equal(result.command, process.execPath);
    assert.deepEqual(result.args, [entry, ...args]);
    const expected = { HOME:f.home, USERPROFILE:f.home, PATH:f.env.PATH, [account]:f.env[account] };
    if (windows) expected.SystemRoot = f.env.SystemRoot;
    assert.deepEqual(result.env, expected);
    assert.equal(f.env.HOME, 'wrong-profile');
    assert.deepEqual(readdirSync(f.state), []);
    result.verify();
    write(entry, 'changed');
    assert.throws(result.verify, invalid);
  });
}

test('a script must match the selected package, bin key, relative entry, platform and version', async t => {
  const f = fixture(t);
  const root = join(f.root, 'node_modules/@moonshot-ai/kimi-code');
  const entry = write(join(root, 'dist/main.mjs'), 'throw Error()');
  const pkg = { name:'@moonshot-ai/kimi-code', bin:{ kimi:'dist/main.mjs' }, version:'2.11.0' };
  for (const change of [
    { name:'other' }, { bin:{ kimi:'dist/../dist/main.mjs' } }, { bin:{ other:'dist/main.mjs' } },
    { bin:{ kimi:'launcher.cmd' } }, { version:'2.1.1\nprivate' }, { version:'latest' },
    { version:1 }, { os:['other'] }, { cpu:['other'] },
  ]) {
    manifest(root, { ...pkg, ...change });
    await assert.rejects(f.resolve('kimi-code', 'npm', entry, root), invalid);
  }
  manifest(root, pkg);
  const other = write(join(f.root, 'outside/main.mjs'), 'throw Error()');
  for (const input of [
    ['kimi-code', 'npm', other, root], ['kimi-code', 'npm', entry],
    ['qoder', 'npm', entry, root], ['kimi-code', 'managed_package', entry, root],
    ['kimi-code', 'native', entry], ['kimi-code', 'appx', entry, root],
    ['__proto__', 'npm', entry, root], ['kimi-code', 'npm', 'dist/main.mjs', root],
  ]) await assert.rejects(f.resolve(...input), invalid);
  const result = await f.resolve('kimi-code', 'npm', entry, root);
  manifest(root, { ...pkg, version:'3.10.123' });
  assert.throws(result.verify, invalid);
  write(join(root, 'package.json'), ' '.repeat(256 * 1024) + JSON.stringify(pkg));
  await assert.rejects(f.resolve('kimi-code', 'npm', entry, root), invalid);
});

test('a package junction may be selected but a redirected dist directory cannot supply the entry', async t => {
  const f = fixture(t);
  // Windows directory junctions cannot target UNC volumes.
  const real = join(f.local, 'store/real');
  const root = join(f.local, 'linked');
  manifest(real, { name:'@moonshot-ai/kimi-code', version:'2.11.0', bin:{ kimi:'dist/main.mjs' } });
  const target = write(join(real, 'dist/main.mjs'), 'throw Error()');
  symlinkSync(real, root, windows ? 'junction' : 'dir');
  const entry = join(root, 'dist/main.mjs');
  const result = await f.resolve('kimi-code', 'npm', entry, root);
  assert.deepEqual(result.args, [target, 'acp']);
  rmSync(dirname(target), { recursive:true });
  const outside = write(join(f.local, 'outside/main.mjs'), 'throw Error()');
  symlinkSync(dirname(outside), dirname(target), windows ? 'junction' : 'dir');
  assert.throws(result.verify, invalid);
  await assert.rejects(f.resolve('kimi-code', 'npm', entry, root), invalid);
});

function miniMaxRelease(f, key, initialVersion) {
  const base = join(f.root, '.minimax-code');
  const root = join(base, 'releases', key, 'node_modules/@minimax-ai/code');
  const setVersion = version => manifest(root, { name:'@minimax-ai/code', version, bin:{ mcode:'./cli.js' } });
  setVersion(initialVersion);
  const entry = write(join(root, 'cli.js'), 'throw Error()');
  const resolve = (kind = 'managed_package') => f.resolve('minimax-code', kind, entry, root);
  return { current:join(base, 'current'), root, entry, setVersion, resolve };
}

test('MiniMax qualification matches the full manifest version up to the first repair suffix', async t => {
  const f = fixture(t);
  for (const [key, version, wrong] of [
    ['0.9.2', '0.9.2', '0.9.10'],
    ['0.9.2-repair-1-a', '0.9.2', '0.9.2-repair-1-a'],
    ['0.9.2-rc.1-repair-1-a', '0.9.2-rc.1', '0.9.2'],
    ['0.9.2-repair-1-a-repair-2-b', '0.9.2', '0.9.2-repair-1-a'],
  ]) {
    const release = miniMaxRelease(f, key, version);
    write(release.current, key + '\r\n');
    const spec = await release.resolve();
    assert.equal(spec.version, version);
    spec.verify();
    release.setVersion(wrong);
    assert.throws(spec.verify, invalid);
    for (const kind of ['managed_package', 'npm']) await assert.rejects(release.resolve(kind), invalid);
  }
});

test('MiniMax managed release must remain current, including during a later session launch', async t => {
  const f = fixture(t);
  const { current, entry, resolve } = miniMaxRelease(f, '0.9.2', '0.9.2');
  write(current, '0.9.2\r\n');
  const spec = await resolve();
  assert.equal(spec.command, process.execPath);
  assert.deepEqual(spec.args, [entry, 'acp']);
  for (const value of ['0.9.3', '../0.9.2', '0.9.3/../0.9.2']) {
    write(current, value);
    assert.throws(spec.verify, invalid);
    for (const kind of ['managed_package', 'npm']) await assert.rejects(resolve(kind), invalid);
  }
});

test('MiniMax reconnect rejects a switched repair or a replacement package at the same path', async t => {
  const f = fixture(t);
  const original = miniMaxRelease(f, '0.9.2', '0.9.2');
  const key = '0.9.2-repair-1-a';
  const repair = miniMaxRelease(f, key, '0.9.2');
  write(original.current, '0.9.2');
  const before = await original.resolve();
  write(original.current, key);
  assert.throws(before.verify, invalid);
  await assert.rejects(original.resolve(), invalid);
  const repaired = await repair.resolve();
  repaired.verify();
  renameSync(repair.root, repair.root + '.previous');
  miniMaxRelease(f, key, '0.9.2');
  assert.throws(repaired.verify, invalid);
  const replacement = await repair.resolve();
  replacement.verify();
});

// A stand-in for the addon loader. The selected CLI and the installer's
// network-capable repair script must never run as part of the SQLite check.
const sqliteDriver = [
  "const { env } = process;",
  "if (env.HOME !== process.cwd() || env.USERPROFILE !== env.HOME || env.APPDATA !== env.HOME ||",
  "    env.TMPDIR !== env.HOME || env.PATH !== env.HOME) throw Error('wrong scratch');",
  "if (env.MINIMAX_HOME || env.MINIMAX_DATA_DIR || env.MINIMAX_PROFILE || env.MINIMAX_API_KEY ||",
  "    env.NODE_OPTIONS || env.NODE_PATH || env.ROVEWIRE_TOKEN || env.USER_SECRET) throw Error('inherited profile');",
  "require('node:fs').writeFileSync('temporary', 'removed with scratch');",
  "module.exports = class Database {",
  "  constructor(name) { if (name !== ':memory:') throw Error('persistent database'); }",
  "  prepare(sql) {",
  "    if (sql !== 'SELECT 1 AS value') throw Error('unexpected query');",
  "    return { get:() => ({ value:1 }) };",
  "  }",
  "  close() {}",
  "};",
].join('\n');

for (const kind of ['npm', 'managed_package']) {
  test('MiniMax ' + kind + ' checks SQLite with the embedding Node and pins the selected binding', async t => {
    const f = fixture(t);
    const base = join(f.root, 'MiniMax');
    const managed = kind === 'managed_package';
    if (managed) write(join(base, 'current'), '0.9.2');
    const modules = join(base, managed ? 'releases/0.9.2' : '', 'node_modules');
    const root = join(modules, '@minimax-ai/code');
    const dependency = join(managed ? join(root, 'node_modules') : modules, 'better-sqlite3');
    const entry = write(join(root, 'cli.js'), 'throw Error("CLI must not run")');
    write(join(root, 'verify-native-install.mjs'), 'throw Error("installation must not run")');
    manifest(root, {
      name:'@minimax-ai/code', version:'0.9.2', bin:{ mcode:'./cli.js' }, type:'module',
      optionalDependencies:{ 'better-sqlite3':'12.11.1' },
    });
    Object.assign(f.env, { MINIMAX_HOME:f.home, MINIMAX_PROFILE:'test', MINIMAX_API_KEY:'private' });
    const resolve = () => f.resolve('minimax-code', kind, entry, root);
    await assert.rejects(resolve(), invalid);
    const descriptor = { name:'better-sqlite3', version:'12.11.1', main:'lib/index.js' };
    const loader = write(join(dependency, descriptor.main), sqliteDriver);
    const binding = write(join(dependency, 'build/Release/better_sqlite3.node'), 'fixture');
    manifest(dependency, { ...descriptor, version:'12.11.0' });
    await assert.rejects(resolve(), invalid);
    manifest(dependency, descriptor);
    const spec = await resolve();
    assert.equal(spec.version, '0.9.2');
    assert.equal(spec.command, process.execPath);
    assert.deepEqual(spec.args, [entry, 'acp']);
    assert.equal(spec.env.MINIMAX_PROFILE, 'test');
    assert.equal(spec.env.MINIMAX_API_KEY, 'private');
    assert.deepEqual(readdirSync(f.home), []);
    assert.deepEqual(readdirSync(f.state), []);
    spec.verify();
    write(binding, 'replaced binding');
    assert.throws(spec.verify, invalid);
    for (const broken of [
      "throw Error('private NODE_MODULE_VERSION mismatch')",
      sqliteDriver.replace('value:1', 'value:0'),
      "process.stdout.write('x'.repeat(16384));\n" + sqliteDriver,
    ]) {
      write(loader, broken);
      await assert.rejects(resolve(), error => {
        assert.equal(error.message, invalid.message);
        assert.doesNotMatch(JSON.stringify(error), /private|NODE_MODULE_VERSION|installation test/);
        return true;
      });
      assert.deepEqual(readdirSync(f.state), []);
      assert.deepEqual(readdirSync(f.home), []);
    }
  });
}

test('Qoder Windows activation is confined to one edition and exact version directory', () => {
  for (const base of ['C:\\Apps', '\\\\files\\tools\\Apps', '\\\\wsl.localhost\\Ubuntu\\home\\dev']) {
    for (const [edition, command, other] of [
      ['.qoder', 'qodercli', 'qoderclicn'], ['.qoder-cn', 'qoderclicn', 'qodercli'],
    ]) {
      const dir = win32.join(base, edition, 'bin', command);
      const active = win32.join(dir, command + '.exe');
      const target = win32.join(dir, command + '-1.2.5.exe');
      assert.equal(qoderWindowsRelease(active, target), '1.2.5');
      assert.equal(qoderWindowsRelease(target, target), '1.2.5');
      assert.equal(qoderWindowsRelease(active, active), undefined);
      const otherCopy = win32.join(dir, other + '.exe');
      assert.throws(() => qoderWindowsRelease(otherCopy, otherCopy), invalid);
      const portable = win32.join(base, command + '.exe');
      assert.equal(qoderWindowsRelease(portable, portable), undefined);
      for (const wrong of [
        win32.join(dir, other + '.exe'),
        win32.join(dir, other + '-1.2.5.exe'),
        win32.join(dir, command + '-1.2.5.backup.exe'),
        win32.join(dir, 'backup', command + '-1.2.5.exe'),
        win32.join(base, 'wrong', 'bin', command, command + '-1.2.5.exe'),
        win32.join('\\\\other\\share', edition, 'bin', command, command + '-1.2.5.exe'),
      ]) assert.throws(() => qoderWindowsRelease(active, wrong), invalid);
      assert.throws(() => qoderWindowsRelease(win32.join(dir, 'alias.exe'), target), invalid);
      assert.throws(() => qoderWindowsRelease(win32.join(dir, command + '-1.2.6.exe'), target), invalid);
    }
  }
});

for (const [agent, name, declared, dep, nested, args] of [
  ['opencode', 'opencode-ai', 'bin/opencode', 'opencode-' + target, false, ['acp']],
  ['opencode', '@opencode/cli', 'bin/opencode.cjs', '@opencode/cli-' + target, true, ['acp']],
  ['cline', 'cline', 'bin/cline', '@cline/cli-' + target, false, ['--acp']],
  ['kilo', '@kilocode/cli', 'bin/kilo', '@kilocode/cli-' + target + (process.arch === 'x64' ? '-baseline' : ''), true, ['acp']],
  ['copilot', '@github/copilot', 'npm-loader.js', '@github/copilot-' + process.platform + '-' + process.arch, false, ['--acp', '--stdio']],
]) {
  test(name + ' pins the native platform package without launching the npm wrapper', async t => {
    const f = fixture(t);
    const modules = join(f.root, 'node_modules');
    const root = join(modules, name);
    const owner = join(nested ? join(root, 'node_modules') : modules, dep);
    const entry = write(join(owner, agent === 'copilot' ? '' : 'bin', agent + suffix), imageHeader(), 0o700);
    const shim = write(join(root, declared), 'throw Error("not a native CLI")');
    const pkg = { name, version:'1.0.2', bin:{ [agent]:'./' + declared }, optionalDependencies:{ [dep]:'1.0.2' } };
    const platform = { name:dep, version:'1.0.2', cpu:[process.arch], os:[process.platform] };
    if (agent === 'kilo') write(join(dirname(entry), 'tree-sitter/tree-sitter.wasm'), 'fixture');
    manifest(root, pkg);
    manifest(owner, platform);
    const spec = await f.resolve(agent, 'npm', entry, root);
    assert.equal(spec.version, platform.version);
    assert.equal(spec.command, entry);
    assert.deepEqual(spec.args, args);
    assert.equal(spec.env.COPILOT_GITHUB_TOKEN, agent === 'copilot' ? 'copilot' : undefined);
    assert.equal(spec.env.CLINE_BIN_PATH, undefined);
    assert.equal(spec.env.KILO_BIN_PATH, undefined);
    if (agent === 'kilo') assert.equal(spec.env.KILO_TREE_SITTER_WASM_DIR, join(dirname(entry), 'tree-sitter'));
    assert.equal(spec.env.OPENCODE_BIN_PATH, undefined);
    await assert.rejects(f.resolve(agent, 'npm', shim, root), invalid);
    await assert.rejects(f.resolve(agent, 'native', entry), invalid);
    await assert.rejects(f.resolve(agent, 'npm', entry, owner), invalid);
    for (const change of [{ version:'1.1.2' }, { cpu:['wrong'] }, { os:['other'] }, { name:'impostor' }]) {
      manifest(owner, { ...platform, ...change });
      await assert.rejects(f.resolve(agent, 'npm', entry, root), invalid);
    }
    assert.throws(spec.verify, invalid);
    manifest(owner, platform);
    manifest(root, { ...pkg, optionalDependencies:{} });
    await assert.rejects(f.resolve(agent, 'npm', entry, root), invalid);
    manifest(root, pkg);
    write(entry, '#!/usr/bin/env node\n' + ' '.repeat(256));
    await assert.rejects(f.resolve(agent, 'npm', entry, root), invalid);
  });
}

test('OpenCode postinstall can replace the .exe placeholder only with a native image', async t => {
  const f = fixture(t);
  const root = join(f.root, 'node_modules/opencode-ai');
  manifest(root, { name:'opencode-ai', bin:{ opencode:'./bin/opencode.exe' }, version:'1.19.6' });
  const entry = write(join(root, 'bin/opencode.exe'), 'echo "postinstall not run"\nexit 1', 0o700);
  await assert.rejects(f.resolve('opencode', 'npm', entry, root), invalid);
  const malformed = imageHeader();
  if (windows) malformed.writeUInt16LE(2, 156); // GUI subsystem
  else if (process.platform === 'darwin') malformed.writeUInt32BE(0);
  else malformed.writeUInt16LE(0, 18);
  write(entry, malformed);
  await assert.rejects(f.resolve('opencode', 'npm', entry, root), invalid);
  write(entry, imageHeader());
  const spec = await f.resolve('opencode', 'npm', entry, root);
  assert.equal(spec.command, entry);
  assert.deepEqual(spec.args, ['acp']);
});

test('legacy Copilot JS fallback must be explicitly shipped and never executes npm-loader.js', async t => {
  const f = fixture(t);
  const root = join(f.root, 'node_modules/@github/copilot');
  const entry = write(join(root, 'index.js'), 'throw Error()');
  write(join(root, 'npm-loader.js'), 'throw Error()');
  const pkg = { name:'@github/copilot', version:'0.0.420', bin:{ copilot:'npm-loader.js' } };
  manifest(root, pkg);
  await assert.rejects(f.resolve('copilot', 'npm', entry, root), invalid);
  manifest(root, { ...pkg, files:['index.js', 'npm-loader.js'] });
  const spec = await f.resolve('copilot', 'npm', entry, root);
  assert.equal(spec.command, process.execPath);
  assert.deepEqual(spec.args, [entry, '--acp', '--stdio']);
});

test('Cursor release directory binds the exact version and requires a complete installation', async t => {
  const f = fixture(t);
  for (const tag of ['2026.12.23-045d656', '2026.12.23-045d656.previous', 'local']) {
    const root = join(f.root, 'cursor-agent/versions', tag);
    const entry = write(join(root, 'index.js'), 'throw Error()');
    await assert.rejects(f.resolve('cursor', 'managed_package', entry, root), invalid);
    write(join(root, 'node' + suffix), imageHeader(), 0o700);
    if (tag !== '2026.12.23-045d656') {
      await assert.rejects(f.resolve('cursor', 'managed_package', entry, root), invalid);
      continue;
    }
    const spec = await f.resolve('cursor', 'managed_package', entry, root);
    assert.equal(spec.version, tag);
    assert.equal(spec.command, process.execPath);
    assert.deepEqual(spec.args, [entry, 'acp']);
    assert.equal(spec.env.CURSOR_API_KEY, 'cursor');
  }
});

test('Hermes checkout and venv expose ACP without an update-capable version invocation', async t => {
  const f = fixture(t);
  const base = join(f.home, '.hermes');
  const repo = join(base, 'hermes-agent');
  const project = write(join(repo, 'pyproject.toml'), [
    '[project]', 'name = "hermes-agent"', 'version = "1.0.6"', '',
    '[project.scripts]', 'hermes = "hermes_cli.main:main"', '',
  ].join('\r\n'));
  write(join(repo, 'hermes_cli/main.py'), '# launcher');
  for (const dir of [join(base, 'bin'), join(repo, 'venv/Scripts'), join(repo, 'bin'), join(repo, '.hermes/bin')]) {
    const entry = write(join(dir, 'hermes' + suffix), imageHeader(), 0o700);
    const spec = await f.resolve('hermes', 'native', entry);
    assert.equal(spec.command, entry);
    assert.equal(spec.version, '1.0.6');
    assert.deepEqual(spec.args, ['acp']);
    assert.equal(spec.env.HERMES_HOME, base);
  }
  const stamp = write(join(repo,'install-stamp.json'), JSON.stringify({
    baseVersion:'0.22.7', displayVersion:'0.22.7+395.g36b29e8', commit:'a'.repeat(40),
  }));
  const installed = await f.resolve('hermes', 'native', join(base,'bin','hermes' + suffix));
  assert.equal(installed.version, '0.22.7+395.g36b29e8');
  write(stamp, '{}');
  assert.throws(installed.verify, invalid);
  if (!windows) {
    const bin = join(repo, 'venv/bin');
    write(join(repo,'venv/pyvenv.cfg'), 'version = 3.14');
    const python = write(join(bin,'python'), imageHeader(), 0o700);
    const entry = write(join(bin,'hermes'), '#!' + python + '\nfrom hermes_cli.main import main\n', 0o700);
    assert.equal((await f.resolve('hermes','native',entry)).command, entry);
    write(entry, '#!/usr/bin/env python\nfrom hermes_cli.main import main\n');
    await assert.rejects(f.resolve('hermes','native',entry), invalid);
  }
  write(project, '[project]\nname="unrelated"\nversion="0.1.0"');
  await assert.rejects(f.resolve('hermes', 'native', join(base, 'bin', 'hermes' + suffix)), invalid);
});

test('Hermes checkout-local launcher requires one unambiguous project and pins its metadata', async t => {
  const f = fixture(t);
  const checkout = join(f.root, 'custom checkout');
  const entry = write(join(checkout, '.hermes/bin', 'hermes' + suffix), imageHeader(), 0o700);
  const project = '[project]\nname="hermes-agent"\nversion="1.0.6"\n[project.scripts]\nhermes="hermes_cli.main:main"\n';
  const resolve = () => f.resolve('hermes', 'native', entry);
  write(join(checkout, 'pyproject.toml'), project);
  await assert.rejects(resolve(), invalid);
  const main = write(join(checkout, 'hermes_cli/main.py'), '# fixture');
  const spec = await resolve();
  assert.equal(spec.version, '1.0.6');
  assert.equal(spec.command, entry);
  assert.deepEqual(readdirSync(f.state), []);
  write(main, '# different launcher');
  assert.throws(spec.verify, invalid);
  const other = join(checkout, '.hermes/hermes-agent');
  write(join(other, 'hermes_cli/main.py'), '# other checkout');
  write(join(other, 'pyproject.toml'), project.replace('1.0.6', '1.1.0'));
  await assert.rejects(resolve(), invalid);
});

function zcodeBundle(t) {
  const f = fixture(t);
  const root = join(f.root, 'ZCode');
  const dir = join(root, 'resources/glm');
  if (windows) write(join(root, 'ZCode.exe'), imageHeader(2));
  const meta = {
    runtime:'electron-node', platform:process.platform + '-' + process.arch,
    entry:'zcode.cjs', source:'apps/zcode-cli/packages/cli/dist/zcode.cjs',
  };
  return {f, root, dir, meta};
}

test('ZCode desktop checks bundle identity and probes only its version in disposable state', async t => {
  const {f, root, dir, meta} = zcodeBundle(t);
  const entry = write(join(dir, 'zcode.cjs'), [
    'const { env, argv } = process;',
    'if (argv.length !== 3 || argv[2] !== "--version") process.exit(10);',
    'if (env.HOME !== process.cwd() || env.USERPROFILE !== env.HOME || env.TEMP !== env.HOME) process.exit(11);',
    'if (env.NODE_OPTIONS || env.USER_SECRET || env.KIMI_API_KEY || env.ZCODE_HOME || env.ROVEWIRE_TOKEN) process.exit(12);',
    'require("node:fs").writeFileSync("local-probe-state", "temporary");',
    'console.log("0.18.4");',
  ].join('\n'));
  f.env.ZCODE_HOME = join(f.home, '.zcode');
  const path = join(dir, '.node-bundle-meta.json');
  const resolve = () => f.resolve('zcode', 'managed_package', entry, root);
  for (const change of [{ entry:'other.cjs' }, { runtime:'shell' }, { platform:'other' }]) {
    write(path, JSON.stringify({ ...meta, ...change }));
    await assert.rejects(resolve(), invalid);
  }
  write(path, JSON.stringify(meta));
  const spec = await resolve();
  assert.equal(spec.version, '0.18.4');
  assert.equal(spec.command, process.execPath);
  assert.deepEqual(spec.args, [entry, 'app-server', '--stdio']);
  assert.equal(spec.env.ZCODE_HOME, f.env.ZCODE_HOME);
  assert.deepEqual(readdirSync(f.state), []);
  for (const script of [
    'console.log("0.18.4\\nprivate")',
    'console.error("private");process.exit(2)',
    'process.stdout.write("x".repeat(16384))',
  ]) {
    write(entry, script);
    assert.throws(spec.verify, invalid);
    await assert.rejects(resolve(), error => {
      assert.equal(error.message, 'invalid_host_binary');
      assert.doesNotMatch(JSON.stringify(error), /private|zcode\.cjs|installation test/);
      return true;
    });
    assert.deepEqual(readdirSync(f.state), []);
  }
});

test('a stalled version probe times out without diagnosing a broken installation', async t => {
  const {f, root, dir, meta} = zcodeBundle(t);
  write(join(dir, '.node-bundle-meta.json'), JSON.stringify(meta));
  const entry = write(join(dir, 'zcode.cjs'), 'process.stderr.write("private"); process.stdin.resume();');
  const installation = {kind:'managed_package', entry_path:entry, package_root:root};
  await assert.rejects(qualify({agent:'zcode', installation, home:f.home, state:f.state,
    env:f.env, probeTimeoutMs:1}), error => {
    assert.equal(error.message, 'timeout');
    assert.doesNotMatch(JSON.stringify(error), /private|zcode\.cjs|installation test/);
    return true;
  });
  assert.deepEqual(readdirSync(f.state), []);
});

test('PATH wrappers, generic aliases and renamed scripts cannot launch as native agents', async t => {
  const f = fixture(t);
  for (const [agent, name] of [
    ['cursor', 'agent.cmd'], ['cursor', 'cursor.ps1'], ['cursor', 'agent' + suffix],
    ['kimi-code', 'kimi' + suffix], ['copilot', 'copilot' + suffix], ['qoder', 'qoder' + suffix],
    ['kilo', 'shims/kilo' + suffix], ['cline', 'cline' + suffix], ['minimax-code', 'mcode' + suffix],
    ['zcode', 'zcode' + suffix], ['hermes', 'hermes' + suffix], ['opencode', 'opencode' + suffix],
  ]) {
    const entry = write(join(f.root, name), '#!/bin/sh\necho 1.0.0\n' + ' '.repeat(256), 0o700);
    await assert.rejects(f.resolve(agent, 'native', entry), invalid);
    await assert.rejects(f.resolve(agent, 'native', name), invalid);
  }
});
