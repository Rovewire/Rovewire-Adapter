import assert from 'node:assert/strict';
import fs from 'node:fs';
import files, { realpath } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { discoverPi, inWorkspace, packageIdentity, sanitizeTitle } from '../src/pi/discovery.js';

test('Pi checks an explicitly selected share package without scanning network discovery roots', async t => {
  const root = '\\\\nas\\tools\\pi';
  const entry = root + '\\dist\\index.js';
  const cli = root + '\\dist\\bundle\\cli.js';
  const manager = root + '\\dist\\core\\session-manager.js';
  const visits: string[] = [];
  const pkg = { name: '@earendil-works/pi-coding-agent', version: '1.8.0', bin: { pi: 'dist/bundle/cli.js' } };
  let redirect = false;
  const { platform, env } = process;
  t.after(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    process.env = env;
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  process.env = { APPDATA: root };
  for (const key of ['dirname', 'basename', 'join', 'resolve'] as const) {
    t.mock.method(path, key, path.win32[key]);
  }
  t.mock.method(files, 'realpath', async (file: string) => {
    visits.push(file);
    return redirect && file === manager ? '\\\\other\\tools\\manager.js' : file;
  });
  t.mock.method(files, 'readdir', async (file: string) => { visits.push(file); return []; });
  t.mock.method(files, 'readFile', async (file: string) => {
    assert.equal(file, root + '\\package.json');
    return JSON.stringify(pkg);
  });
  t.mock.method(files, 'stat', async (file: string) => {
    visits.push(file);
    return { isFile: () => true, ino: 1n, dev: 1n, size: 42n, mtimeNs: 1n };
  });
  syncBuiltinESMExports();
  try {
    assert.equal(realpath, files.realpath);
    assert.deepEqual(await discoverPi([root, '\\\\wsl$\\Ubuntu\\local'], root), []);
    for (const bad of ['\\\\nas\\tools', '\\\\.\\pipe\\index.js', root + '\\..\\dist\\index.js']) {
      await assert.rejects(packageIdentity(bad), { code: 'invalid_host_binary' });
    }
    assert.equal(visits.length, 0);
    const selected = await packageIdentity('\\\\?\\UNC\\nas\\tools\\pi\\dist\\index.js', cli);
    assert.equal(selected.source, entry);
    assert.equal(selected.version, '1.8.0');
    assert.ok(visits.includes(manager));
    await assert.rejects(packageIdentity(entry, '\\\\other\\tools\\cli.js'), { code: 'invalid_host_binary' });
    redirect = true;
    await assert.rejects(packageIdentity(entry), { code: 'invalid_host_binary' });
    assert.ok(!visits.some(file => file.startsWith('\\\\other\\')));
    redirect = false;
    for(const version of ['1.10.0','0.45.3','9.11.2-rc.1+local']) {
      pkg.version=version;
      assert.equal((await packageIdentity(entry,cli)).version,version);
    }
    pkg.version='not a release';
    await assert.rejects(packageIdentity(entry), { code: 'invalid_host_binary' });
    pkg.version = '0.0.0';
    await assert.rejects(packageIdentity(entry), { code: 'invalid_host_binary' });
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('Pi session headers require an exact SMB grant before resolving the directory', t => {
  const root = '\\\\nas\\project\\one';
  const visits: string[] = [];
  const platform = process.platform;
  t.after(() => { Object.defineProperty(process, 'platform', { value: platform }); });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  t.mock.method(fs.realpathSync, 'native', (file: string) => { visits.push(file); return file; });
  const components: string[] = [];
  t.mock.method(fs, 'lstatSync', (file: string) => {
    components.push(file);
    return { isSymbolicLink: () => file.toLowerCase() === 'c:\\redirect' };
  });
  t.mock.method(fs, 'readlinkSync', () => '\\\\other\\project\\one');
  t.mock.method(fs, 'statSync', () => ({ isDirectory: () => true, dev: 1n, ino: 42n }));
  syncBuiltinESMExports();
  try {
    assert.equal(inWorkspace(root + '\\sub', root), false);
    assert.equal(inWorkspace('\\\\other\\project\\one', root), false);
    assert.equal(visits.length, 0);
    assert.ok(inWorkspace('\\\\?\\UNC\\NAS\\project\\ONE', root));
    assert.equal(components.length, 0);
    assert.ok(inWorkspace('/mnt/c/repo', 'C:\\repo'));
    assert.deepEqual(components.map(path => path.toLowerCase()), ['c:\\repo','c:\\repo']);
    visits.length = 0;
    components.length = 0;
    assert.equal(inWorkspace('/mnt/c/redirect/nested', 'C:\\repo'), false);
    assert.deepEqual(components, ['c:\\redirect']);
    assert.deepEqual(visits, []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('sanitizes absolute paths from catalog titles', () => {
  const cases = [
    '/data/customer-secrets/dump.txt',
    '/etc/passwd',
    '/workspace/acme/payroll.csv',
    'C:\\Users\\alice\\secret.txt',
    'C:/Users/alice/secret.txt',
    '~/private/notes.md',
    '\\\\server\\share\\secret.txt'
  ];
  for (const value of cases) {
    assert.equal(sanitizeTitle(`see ${value}`).includes(value), false, value);
  }
});

test('keeps ordinary text and URLs readable', () => {
  assert.equal(sanitizeTitle('fix the parser bug'), 'fix the parser bug');
  assert.equal(sanitizeTitle('https://example.com/docs'), 'https://example.com/docs');
});

test('the versioned discovery path resolves the public SessionManager identity', async () => {
  const { pathToFileURL } = await import('node:url');
  const { loadSessionManager, resolvePiPackageEntry } = await import('../src/pi/discovery.js');
  const entry = process.env.PI_ROVEWIRE_PACKAGE ?? resolvePiPackageEntry();
  const manager = await loadSessionManager(entry);
  const full = await import(pathToFileURL(entry).href);
  assert.equal(manager, full.SessionManager);
});

test('rejects mismatched CLI and SDK paths before importing code',async()=>{
  const {packageIdentity,resolvePiPackageEntry}=await import('../src/pi/discovery.js');
  await assert.rejects(packageIdentity(resolvePiPackageEntry(),import.meta.filename),{code:'invalid_host_binary'});
  await assert.rejects(packageIdentity(import.meta.filename),{code:'invalid_host_binary'});
});
