import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const { driverName } = await import(pathToFileURL(resolve('dist/driver.js')));
const variable = driverName === 'claude-code' ? 'ROVEWIRE_CLAUDE_EXE' : 'ROVEWIRE_AGY_EXE';
const exe = process.env[variable];

test('the native host exits cleanly when its parent drops the IPC channel', {
  skip: exe ? false : 'Set ' + variable + ' to the native executable.', timeout: 30_000,
}, async t => {
  const folder = mkdtempSync(join(tmpdir(), 'rw-parent-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const [home, state, root] = ['home', 'state', 'workspace'].map(name => join(folder, name));
  for (const dir of [home, state, root]) mkdirSync(dir);
  const token_file = join(folder, 'token');
  const file = join(folder, 'installation.json');
  writeFileSync(token_file, randomBytes(32).toString('hex'), { mode: 0o600 });
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  const host = driverName + ':local';
  writeFileSync(file, JSON.stringify({ exe, home, state, port, host, token_file,
    workspaces: { local: { root, read: [], write: [], create: [] } } }));
  const child = fork(resolve('dist/cli.js'), [file], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const exited = once(child, 'exit');
  try {
    const [output] = await Promise.race([
      once(child.stdout, 'data', { signal: t.signal }),
      exited.then(() => assert.fail('Host exited before readiness')),
    ]);
    const ready = JSON.parse(output);
    assert.equal(ready.ready, true);
    assert.equal(ready.host_ref, host);
    const stopped = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    child.disconnect();
    assert.deepEqual(await stopped, [0, null]);
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    await exited;
  }
});
