import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { runTurn } from '../index.mjs';

const executable = process.env.ROVEWIRE_AGY_EXE;
const hint = 'Set ROVEWIRE_AGY_EXE to the absolute path of the native agy executable.';

function environment(home) {
  // Use a new profile without inherited credentials, browser helpers or remote proxies.
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PATH: '',
    TMPDIR: home, TMP: home, TEMP: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
  };
  for (const key of ['SystemRoot', 'SystemDrive', 'WINDIR']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

test('installed agy reports its version and requires login in a fresh profile', {
  skip: executable ? false : hint, timeout: 45_000,
}, async t => {
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  assert.ok(isAbsolute(executable) && basename(executable) === name &&
    statSync(executable, { throwIfNoEntry: false })?.isFile(), hint);
  const root = mkdtempSync(join(tmpdir(), 'rovewire-agy-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const probe = join(root, 'version');
  const home = join(root, 'profile');
  const cwd = join(root, 'workspace');
  for (const path of [probe, home, cwd]) mkdirSync(path, { mode: 0o700 });
  const version = execFileSync(executable, ['--version'], {
    cwd: probe, env: environment(probe), shell: false, windowsHide: true,
    encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 4096, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  assert.match(version, /^1\.\d+\.\d+$/);
  t.diagnostic('agy ' + version);

  const unexpected = new AbortController();
  const stop = () => unexpected.abort();
  await assert.rejects(runTurn({
    executable, cwd, env: environment(home), prompt: 'Offline authentication check.',
    signal: AbortSignal.any([unexpected.signal, AbortSignal.timeout(15_000)]),
    onConversation: stop, onText: stop,
  }), { code: 'authentication', message: 'Antigravity turn: authentication' });
  assert.equal(unexpected.signal.aborted, false);
});
