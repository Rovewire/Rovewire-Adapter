import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiHostService } from '../src/host.js';
import { readSessionFile, readSessionHeader } from '../src/pi/discovery.js';
import { selectActiveBranch } from '../src/projection.js';
import { createTestEnvironment, userEntry, writeSessionFixture } from './support/fake-runtime.js';

test('locating a Pi session reads only its header and a real open still rejects a damaged body', async t => {
  const env = await createTestEnvironment();
  t.after(() => rm(env.root, { recursive: true, force: true }));
  const header = { type: 'session', id: env.sessionId, cwd: env.workspace };
  const line = JSON.stringify(header);
  await writeFile(env.sessionFile, '\n' + line + '\r\n{bad\n' + 'x'.repeat(1024 * 1024));
  const found = await readSessionHeader(env.sessionFile);
  assert.equal(found.id, env.sessionId);
  assert.equal(found.cwd, env.workspace);
  await assert.rejects(readSessionFile(env.sessionFile), /malformed JSON at line 3/);
  await writeFile(env.sessionFile, line);
  await assert.rejects(readSessionHeader(env.sessionFile), { code: 'not_found' });
});

test('native JSONL keeps exact UTF-8, blank lines and a torn tail across read boundaries', async t => {
  const env = await createTestEnvironment();
  t.after(() => rm(env.root, { recursive: true, force: true }));
  const header = JSON.stringify({ type: 'session', id: env.sessionId, cwd: env.workspace }) + '\r\n\n';
  const first = userEntry('a', '');
  const prefix = header + JSON.stringify(first).split('"content":"')[0] + '"content":"';
  const text = 'a'.repeat(256 * 1024 - Buffer.byteLength(prefix) - 1) + '🌍' + '中'.repeat(220000);
  const entries = [userEntry('a', text), userEntry('b', 'second')];
  const body = header + entries.map(v => JSON.stringify(v)).join('\r\n');
  await writeFile(env.sessionFile, body);
  assert.deepEqual((await readSessionFile(env.sessionFile)).entries, entries.slice(0, 1));
  await appendFile(env.sessionFile, '\n   \n');
  assert.deepEqual((await readSessionFile(env.sessionFile)).entries, entries);
  await appendFile(env.sessionFile, '{"id":\n');
  await assert.rejects(readSessionFile(env.sessionFile), /malformed JSON at line 6/);
  await writeFile(env.sessionFile, header.trim());
  await assert.rejects(readSessionFile(env.sessionFile), { code: 'not_found' });
});

test('the active branch respects the leaf, missing parents, duplicate IDs and cycles', () => {
  const a = userEntry('a', 'root');
  const b = { ...userEntry('b', 'discarded'), parentId: 'a' };
  const c = { ...userEntry('c', 'active'), parentId: 'a' };
  const linear = Object.freeze([a, b]);
  assert.deepEqual(selectActiveBranch(linear), [a, b]);
  assert.deepEqual(selectActiveBranch(linear, 'a'), [a]);
  assert.deepEqual(selectActiveBranch([a, b, c]), [a, c]);
  assert.deepEqual(selectActiveBranch([a, b, c], 'b'), [a, b]);
  assert.deepEqual(selectActiveBranch([c]), [c]);
  const cycle = { ...a, parentId: 'b' };
  assert.deepEqual(selectActiveBranch([a, b, cycle]), [b, cycle]);
  assert.deepEqual(selectActiveBranch([cycle, b]), [cycle, b]);
});

test('the bound reader rejects equal-length rewrites, truncation and revoked or missing sources', async t => {
  const env = await createTestEnvironment();
  const space = { id: 'ws', title: 'Workspace', path: env.workspace, read_peers: ['peer'],
    continue_peers: [], create_peers: [] };
  const host = new PiHostService({ workspaces: [space], agentDir: env.agentDir, stateDir: env.stateDir,
    sessionDir: env.sessionDir, piCli: 'unused', runtimeFactory: async () => assert.fail('unexpected runtime') });
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });
  const local = 'bound';
  await mkdir(join(env.stateDir, 'bindings'), { recursive: true });
  await writeFile(join(env.stateDir, 'bindings', local + '.json'), JSON.stringify({
    session_id: local, workspace_id: space.id, workspace_path: env.workspace,
    native_session_id: env.sessionId, session_file: env.sessionFile
  }));
  const entries = Array.from({ length: 520 }, (_, i) => ({
    ...userEntry(String(i), 'item ' + i), parentId: i ? String(i - 1) : null,
  }));
  const save = () => writeSessionFixture(env.sessionFile, env.sessionId, env.workspace, entries);
  async function read(checkpoint?: unknown) {
    const reply = await host.exchange('peer', {
      method: 'host_exchange', revision: 3, op: 'history.page', request_id: randomUUID(),
      target: { session_id: local, binding_id: 'b' }, body: { limit: 2 },
      route: { workspace_id: space.id, view_id: 'v', import: true, native_window: 4, mode: 'read', checkpoint }
    });
    return (reply as { result: { records?: unknown[]; checkpoint?: unknown; resync_required?: boolean } }).result;
  }
  await save();
  const initial = await read();
  assert.equal(initial.records?.length, 2);
  assert.ok(initial.checkpoint);
  const old = await stat(env.sessionFile);
  entries[257] = { ...entries[257]!, ...userEntry('257', 'edit 257') };
  await save();
  assert.equal((await stat(env.sessionFile)).size, old.size);
  await utimes(env.sessionFile, old.atime, old.mtime);
  const stale = await read(initial.checkpoint);
  assert.equal(stale.resync_required, true);
  assert.equal(stale.records, undefined);
  const current = await read();
  entries.length = 12;
  await save();
  assert.equal((await read(current.checkpoint)).resync_required, true);
  space.read_peers.length = 0;
  await rm(env.sessionFile);
  await assert.rejects(read(), { code: 'grant_denied' });
  space.read_peers.push('peer');
  await assert.rejects(read(), { code: 'ENOENT' });
  await save();
  assert.match(JSON.stringify((await read()).records), /item 11/);
});
