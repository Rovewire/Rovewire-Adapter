import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildUpdates } from './build-updates.mjs';
import { verifyIndex } from './verify-index.mjs';
import { encode, inspect, pack, publish, sha256 } from './archive.mjs';
import { filename, readAdapter } from './validate-contracts.mjs';

function writeSourceZip(dir, id) {
  const adapter = readAdapter(id);
  const name = filename(id, adapter.version);
  const files = new Map([
    ['adapter.json', encode(adapter)],
    ['package.json', encode({ version: adapter.version })],
    ['launch.mjs', Buffer.from('export {};')],
    ['licenses/Apache-2.0.txt', Buffer.from('test')],
    ['node_modules/@rovewire-labs/common/package.json', encode({})],
  ]);
  publish(dir, name, pack(files));
}

test('sign original bytes and refuse modified input', t => {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const adapterVersion = readAdapter('pi').version;
  const name = filename('pi', adapterVersion);
  const files = new Map([
    ['adapter.json', encode(readAdapter('pi'))],
    ['package.json', encode({ version: adapterVersion })],
    ['launch.mjs', Buffer.from('export {};')],
    ['licenses/Apache-2.0.txt', Buffer.from('test')],
    ['node_modules/@rovewire-labs/common/package.json', encode({})],
  ]);
  publish(dir, name, pack(files));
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
