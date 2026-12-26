import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const load = name => import(pathToFileURL(path.resolve('dist', name + '.js')).href);
const { driverName } = await load('driver');
const { claudeHistory, antigravityHistory } = await load('native-history');
const root = '\\\\nas\\work\\sample';

test('the selected CLI and project can use shares while state and authentication stay local', async t => {
  const claude = driverName === 'claude-code';
  const exe = '\\\\nas\\tools\\bin\\' + (claude ? 'claude.exe' : 'agy.exe');
  const config = {
    exe, host: 'test', home: 'C:\\profile', state: 'D:\\state', port: 0, token_file: 'D:\\state\\token',
    workspaces: { sample: { root, read: ['a'.repeat(64)], write: [], create: [] } },
  };
  const { platform, env } = process;
  t.after(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    process.env = env;
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.env = { SystemRoot: 'C:\\Windows', CLAUDE_CONFIG_DIR: 'C:\\profile\\.claude' };
  const { qualify } = await load('installation');
  for (const key of ['isAbsolute', 'relative', 'join', 'basename']) t.mock.method(path, key, path.win32[key]);
  const lookups = [];
  let ino = 1n;
  const real = file => { lookups.push(file); return file; };
  t.mock.method(fs.realpathSync, 'native', real);
  t.mock.method(fs, 'realpathSync', Object.assign(real, { native: real }));
  t.mock.method(fs, 'statSync', file => ({
    isDirectory: () => file !== exe, isFile: () => file === exe || file === config.token_file,
    dev: 1n, ino, size: 64, mtimeNs: 1n,
  }));
  t.mock.method(fs, 'readFileSync', () => 'a'.repeat(64));
  t.mock.method(fs, 'openSync', () => 42);
  t.mock.method(fs, 'closeSync', () => {});
  t.mock.method(fs, 'readSync', (_, bytes) => bytes.write('MZ'));
  t.mock.method(fs, 'mkdtempSync', () => 'D:\\state\\probe');
  t.mock.method(fs, 'rmSync', () => {});
  const calls = [];
  t.mock.method(childProcess, 'execFileSync', (file, args, opts) => {
    if (file !== exe) {
      assert.equal(opts.env.RW_BINARY, exe);
      assert.match(args.at(-1), /Get-AuthenticodeSignature.*Google LLC.*17744/);
      calls.push('signature');
      return '';
    }
    assert.deepEqual(args, ['--version']);
    calls.push('version');
    return claude ? '2.1.220 (Claude Code)' : '1.6.1';
  });
  syncBuiltinESMExports();
  try {
    for (const key of ['state', 'home', 'token_file']) {
      assert.throws(() => qualify({ ...config, [key]: root }, driverName), /invalid_request/);
    }
    assert.throws(() => qualify({ ...config, exe: '\\\\nas\\tools' }, driverName), /invalid_host_binary/);
    assert.ok(!lookups.includes('\\\\nas\\tools'));
    assert.deepEqual(calls, []);
    const install = qualify(config, driverName);
    assert.equal(install.exe, exe);
    assert.deepEqual(install.workspaces.sample, config.workspaces.sample);
    assert.deepEqual(calls, claude ? ['version'] : ['signature', 'version']);
    ino++;
    assert.throws(() => install.exe, /invalid_host_binary/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('Claude transcripts and Antigravity lists resolve only explicitly granted shares', async t => {
  const sessions = ['\\\\?\\UNC\\NAS\\work\\SAMPLE', root + '\\child', '\\\\other\\work\\sample']
    .map((cwd, i) => ({ cwd, sessionId: '00000000-0000-0000-0000-00000000000' + i }));
  const lookups = [];
  const platform = process.platform;
  t.after(() => { Object.defineProperty(process, 'platform', { value: platform }); });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.mock.method(fs.realpathSync, 'native', file => { lookups.push(file); return file; });
  t.mock.method(fs, 'statSync', () => ({ isDirectory: () => true, dev: 1n, ino: 2n, size: 200 }));
  t.mock.method(fs, 'existsSync', () => true);
  t.mock.method(fs, 'readdirSync', dir => dir.endsWith('projects')
    ? [{ name: 'project', isDirectory: () => true }]
    : sessions.map(s => ({ name: s.sessionId + '.jsonl', isFile: () => true })));
  t.mock.method(fs, 'readFileSync', file => {
    const session = sessions.find(s => file.endsWith(s.sessionId + '.jsonl'));
    return JSON.stringify({ ...session, type: 'user', message: { content: 'hello' } });
  });
  t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    child.kill = () => child.emit('close');
    child.stdin.on('data', chunk => {
      const { id, method } = JSON.parse(chunk);
      const result = method === 'initialize' ? { agentCapabilities: { sessionCapabilities: { list: true } } } : { sessions };
      queueMicrotask(() => child.stdout.write(JSON.stringify({ id, result }) + '\n'));
    });
    return child;
  });
  syncBuiltinESMExports();
  try {
    const install = { home: 'C:\\profile', exe: 'mock', env: {} };
    assert.deepEqual(claudeHistory(install.home), []);
    assert.deepEqual(await antigravityHistory(install), []);
    assert.deepEqual(lookups, []);
    const allowed = new Set([root]);
    const threads = claudeHistory(install.home, allowed);
    for (const list of [threads, await antigravityHistory(install, allowed),
      claudeHistory(install.home, undefined, undefined, [root]), await antigravityHistory(install, undefined, [root])]) {
      assert.deepEqual(list.map(s => s.id), [sessions[0].sessionId]);
    }
    assert.deepEqual(await threads[0].read(), [{ role: 'user', text: 'hello' }]);
    sessions[0].cwd = '\\\\other\\work\\sample';
    await assert.rejects(threads[0].read(), /history_unavailable/);
    assert.deepEqual([...new Set(lookups.map(file => file.toLowerCase()))], [root]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
