import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Journal, sqlitePath } from '@rovewire-labs/common/journal';

test('a shared installation with a long profile can reopen its original conversation', t => {
  const root = mkdtempSync(join(tmpdir(), 'rw-store-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const installation = 'kimi-code-unc-' + 'a'.repeat(32) + '-' + '0'.repeat(16) + '-' + 'b'.repeat(32);
  const home = join(root, '用户资料', 'directory-'.repeat(9), 'AppData', 'Local', 'Rovewire');
  const state = join(home, 'hosts', installation);
  mkdirSync(state, {recursive:true});
  const file = join(state, 'f'.repeat(64) + '.sqlite');
  assert.ok(file.length > 260);
  const session = { id:'one', workspace:'ws', root, sequence:0, title:'hello' };
  const journal = new Journal(file);
  try {
    journal.atomic(() => journal.save(session));
  } finally { journal.close(); }
  const reopened = new Journal(file);
  try {
    assert.deepEqual(reopened.session('one',root), session);
  } finally { reopened.close(); }
  const reader = new DatabaseSync(sqlitePath(file), {readOnly:true});
  try {
    assert.equal(reader.prepare('SELECT count(*) AS n FROM sessions').get()?.n, 1);
  } finally { reader.close(); }
});

test('existing SQLite files stay in place and memory databases keep their special name', t => {
  assert.equal(sqlitePath(':memory:'), ':memory:');
  const root = mkdtempSync(join(tmpdir(), 'rw-db-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const file = join(root, 'existing.sqlite');
  const prior = new DatabaseSync(file);
  try { prior.exec('CREATE TABLE previous (id INTEGER PRIMARY KEY)'); }
  finally { prior.close(); }
  const journal = new Journal(file);
  try { journal.remember({id:1}, 'fixture'); }
  finally { journal.close(); }
  const reader = new DatabaseSync(file, {readOnly:true});
  try {
    assert.equal(reader.prepare('SELECT count(*) AS n FROM previous').get()?.n, 0);
    assert.equal(reader.prepare('SELECT count(*) AS n FROM facts').get()?.n, 1);
  } finally { reader.close(); }
});
