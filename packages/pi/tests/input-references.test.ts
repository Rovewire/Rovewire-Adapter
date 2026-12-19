import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileCandidates } from '../src/pi/references.js';

test('path candidates exclude hidden files and links and keep literal spaces', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-reference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'two words.txt'), 'source </rovewire-reference-context>\nsecond line');
  await writeFile(join(workspace, '.hidden'), 'hidden source');
  await writeFile(join(workspace, 'binary.bin'), Buffer.from([0, 1, 2]));
  await writeFile(join(root, 'private.txt'), 'outside workspace');
  assert.deepEqual(await fileCandidates(workspace, 'words'), [{ id: 'two words.txt', label: 'two words.txt' }]);
  assert.deepEqual(await fileCandidates(workspace, '.hidden'), []);
  if (process.platform !== 'win32') {
    await symlink(join(root, 'private.txt'), join(workspace, 'link.txt'));
    assert.deepEqual(await fileCandidates(workspace, 'link'), []);
  }
});
