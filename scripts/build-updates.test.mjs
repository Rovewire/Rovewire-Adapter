import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildUpdates } from './build-updates.mjs';
import { verifyIndex } from './verify-index.mjs';
import { inspect, pack, publish, sha256 } from './archive.mjs';
import { fixtureFiles, writeSourceZip } from './adapter-fixture.mjs';
import { ids, sessionHostIds } from './adapter-ids.mjs';
import { filename, readAdapter } from './validate-contracts.mjs';

test('sign original bytes and refuse modified input', t => {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const adapterVersion = writeSourceZip(dir, 'pi').version;
  const name = filename('pi', adapterVersion);
  const plan = { pi: { version: adapterVersion, notes: '连接修复' } };
  const out = join(dir, 'out');
  buildUpdates(dir, plan, out, privateKey);
  const { payload, signature } = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'));
  assert.ok(verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, 'base64')));
  const { adapters } = JSON.parse(payload);
  assert.deepEqual(Object.keys(adapters), ['pi']);
  const bytes = readFileSync(join(out, name));
  assert.equal(sha256(bytes), adapters.pi.sha256);
  assert.equal(bytes.length, adapters.pi.size_bytes);
  assert.equal(JSON.parse(inspect(bytes, ['adapter.json']).get('adapter.json')).version, adapterVersion);
  assert.deepEqual(bytes, readFileSync(join(dir, name)));
  assert.throws(() => buildUpdates(dir, { pi: { version: '1.2.3.4.5.6', notes: 'wrong' } },
    join(dir, 'mismatch'), privateKey), /Plan version/);
  writeFileSync(join(dir, name), 'damaged');
  assert.throws(() => buildUpdates(dir, plan, join(dir, 'bad'), privateKey));
});

test('buildUpdates supports complete six-part versions and verifyIndex verifies hashes and signatures', t => {
  const dir = mkdtempSync(join(tmpdir(), 'relver-upd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  writeSourceZip(dir, 'pi');
  const version = readAdapter('pi').version;
  {
    const out = join(dir, 'out-' + version);
    buildUpdates(dir, { pi: { version, notes: '版本 ' + version } }, out, privateKey);
    const checked = verifyIndex({ indexPathOrObject: join(out, 'index.json'), publicKeyPem, zipDir: out });
    assert.equal(checked.adapters.pi.version, version);
    const name = 'pi-windows-x64-v' + version + '.zip';
    assert.ok(existsSync(join(out, name)));
    assert.equal(JSON.parse(inspect(readFileSync(join(out, name)), ['adapter.json']).get('adapter.json')).version, version);

    // Tampered ZIP fails hash verification.
    const original = readFileSync(join(out, name));
    writeFileSync(join(out, name), Buffer.concat([original, Buffer.from('tamper')]));
    assert.throws(() => verifyIndex({ indexPathOrObject: join(out, 'index.json'), publicKeyPem, zipDir: out }),
      /Size mismatch|SHA-256 mismatch/);
    writeFileSync(join(out, name), original);

    // Wrong signature fails cryptographic verification.
    const envelope = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'));
    const other = generateKeyPairSync('ed25519');
    envelope.signature = sign(null, Buffer.from(envelope.payload), other.privateKey).toString('base64');
    assert.throws(() => verifyIndex({ indexPathOrObject: envelope, publicKeyPem, zipDir: out }),
      /signature verification failed/);
  }
  assert.throws(() => buildUpdates(dir, { pi: { version: '0.0.1.26.0000000.1', notes: 'bad' } },
    join(dir, 'bad-ver'), privateKey));
});

test('verifyIndex matches source and target version bytes against fresh-dist directory', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rel-fresh2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'fresh');
  mkdirSync(source);
  writeSourceZip(source, 'pi');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const version = readAdapter('pi').version;
  const out = join(dir, 'updates');
  buildUpdates(source, { pi: { version, notes: '同步初装版本' } }, out, privateKey);
  const res = verifyIndex({ indexPathOrObject: join(out, 'index.json'), publicKeyPem, zipDir: out, freshDir: source });
  assert.ok(res.valid);
  writeFileSync(join(source, filename('pi', version)), 'corrupted-fresh-zip');
  assert.throws(() => verifyIndex({
    indexPathOrObject: join(out, 'index.json'), publicKeyPem, zipDir: out, freshDir: source,
  }), /differs from initial/);
});

test('all adapter types sign identically in different plan orders and retain their original ZIP bytes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'all-updates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const plan = ids.map(id => [id, { version: writeSourceZip(dir, id).version, notes: 'Update ' + id }]);
  const out = join(dir, 'updates');
  const reversed = join(dir, 'reversed');
  buildUpdates(dir, Object.fromEntries(plan), out, privateKey);
  buildUpdates(dir, Object.fromEntries(plan.toReversed()), reversed, privateKey);
  const index = join(out, 'index.json');
  assert.deepEqual(readFileSync(index), readFileSync(join(reversed, 'index.json')));
  const result = verifyIndex({
    indexPathOrObject: index, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    zipDir: out, freshDir: dir,
  });
  assert.deepEqual(Object.keys(result.adapters), ids);
  for (const id of sessionHostIds) {
    const name = filename(id, result.adapters[id].version);
    const files = inspect(readFileSync(join(out, name)), ['session-host/index.mjs']);
    assert.equal(JSON.parse(files.get('adapter.json')).agent_id, id);
  }
});

test('the desktop limit applies to the complete UTF-8 index including escaped notes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'update-index-size-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const plan = Object.fromEntries(ids.map(id => [id, {
    version: writeSourceZip(dir, id).version, notes: '更新',
  }]));
  const small = join(dir, 'small');
  buildUpdates(dir, plan, small, privateKey);
  const limit = 65_536;
  let remaining = limit - readFileSync(join(small, 'index.json')).length;
  // Each control character becomes six ASCII bytes in the payload and
  // seven in the envelope. Leave room in each note for the final few bytes.
  for (const item of Object.values(plan)) {
    const count = Math.min(990, Math.floor(remaining / 7));
    item.notes += '\u0001'.repeat(count);
    remaining -= count * 7;
  }
  plan.pi.notes += 'x'.repeat(remaining);
  const out = join(dir, 'exact');
  buildUpdates(dir, plan, out, privateKey);
  const path = join(out, 'index.json');
  const bytes = readFileSync(path);
  assert.equal(bytes.length, limit);
  const check = indexPathOrObject => verifyIndex({ indexPathOrObject, publicKeyPem, zipDir: out });
  const envelope = JSON.parse(bytes);
  assert.equal(check(path).valid, true);
  assert.equal(check(envelope).valid, true);

  const tooLarge = /desktop download limit/;
  plan.pi.notes += 'x';
  assert.ok(Object.values(plan).every(item => item.notes.length <= 1000));
  const oversized = join(dir, 'oversized');
  assert.throws(() => buildUpdates(dir, plan, oversized, privateKey), tooLarge);
  assert.equal(existsSync(join(oversized, 'index.json')), false);

  // Padding outside the payload does not change the signature. Measure the
  // file itself even when parsing and re-encoding would strip that padding.
  writeFileSync(path, Buffer.concat([bytes, Buffer.from(' ')]));
  assert.throws(() => check(path), tooLarge);
  const payload = envelope.payload + ' ';
  const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
  assert.throws(() => check({ payload, signature }), tooLarge);
});

test('signing rejects a substituted session module even with a recomputed sidecar', t => {
  const dir = mkdtempSync(join(tmpdir(), 'substituted-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync('ed25519');
  const adapter = readAdapter('qoder');
  const files = fixtureFiles(adapter);
  files.set('session-host/index.mjs', Buffer.from('export {};'));
  publish(dir, filename('qoder', adapter.version), pack(files));
  const out = join(dir, 'updates');
  assert.throws(() => buildUpdates(dir, { qoder: { version: adapter.version, notes: 'Update' } },
    out, privateKey), /Session host source mismatch/);
  assert.equal(existsSync(join(out, 'index.json')), false);
});

test('even a correctly signed index cannot supply launch directives, URLs or unknown IDs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'invalid-index-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const entry = { version: '0.0.1.26.1225.1', notes: 'Test', sha256: 'a'.repeat(64), size_bytes: 5 };
  for (const [adapters, reason] of [
    [{ 'qoder-cn': entry }, /Unknown adapter/],
    [{ cursor: { ...entry, command: 'run' } }, /Unexpected index fields/],
    [{ hermes: { ...entry, url: 'https://example.org' } }, /Unexpected index fields/],
    [{ cline: { ...entry, size_bytes: 64 * 1024 * 1024 + 1 } }, /Invalid size_bytes/],
    [{ copilot: entry, cline: { ...entry, version: '0.0.1.26.1225.2' } }, /Mixed release versions/],
  ]) {
    const payload = JSON.stringify({ format: 'rovewire-windows-x64-r3-v1', adapters });
    const signature = sign(null, Buffer.from(payload), privateKey).toString('base64');
    assert.throws(() => verifyIndex({ indexPathOrObject: { payload, signature }, publicKeyPem, zipDir: dir }), reason);
  }
});
