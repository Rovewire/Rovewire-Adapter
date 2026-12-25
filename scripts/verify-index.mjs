import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { encode, sha256 } from './archive.mjs';
import { maxAdapterBytes } from './adapter-archive.mjs';
import { RELEASE_VERSION_RE, ids, filename, validateIndexSize } from './validate-contracts.mjs';

function validateIndexPayload(payload) {
  assert.deepEqual(Object.keys(payload).sort(), ['adapters', 'format'], 'Unexpected index payload fields');
  assert.equal(payload.format, 'rovewire-windows-x64-r3-v1', 'Unexpected index payload format');
  assert.ok(payload.adapters && typeof payload.adapters === 'object' && !Array.isArray(payload.adapters),
    'Index payload adapters must be an object');
  const entries = Object.entries(payload.adapters);
  assert.ok(entries.length > 0, 'Index contains no adapters');
  for (const [id, entry] of entries) {
    assert.ok(ids.includes(id), 'Unknown adapter ' + id);
    assert.deepEqual(Object.keys(entry).sort(), ['notes', 'sha256', 'size_bytes', 'version'],
      'Unexpected index fields for ' + id);
    assert.equal(entry.version, entries[0][1].version, 'Mixed release versions');
    assert.match(entry.version, RELEASE_VERSION_RE, 'Invalid adapter version in index for ' + id);
    assert.ok(typeof entry.notes === 'string' && entry.notes.trim() && entry.notes.length <= 1000,
      'Invalid update notes for ' + id);
    assert.ok(Number.isInteger(entry.size_bytes) && entry.size_bytes > 0 && entry.size_bytes <= maxAdapterBytes,
      'Invalid size_bytes for ' + id);
    assert.match(entry.sha256, /^[a-f0-9]{64}$/, 'Invalid sha256 for ' + id);
  }
}

export function verifySignedPayload(input, publicKeyPem) {
  // Measure downloaded files before parsing, since re-encoding can discard
  // whitespace. For an in-memory envelope use the producer's serialization.
  const raw = Buffer.isBuffer(input);
  validateIndexSize((raw ? input : encode(input)).byteLength);
  const envelope = raw ? JSON.parse(input) : input;
  assert.ok(envelope && typeof envelope === 'object', 'Index envelope object is required');
  assert.deepEqual(Object.keys(envelope).sort(), ['payload', 'signature'], 'Unexpected index envelope fields');
  assert.equal(typeof envelope.payload, 'string', 'Index payload must be a string');
  assert.equal(typeof envelope.signature, 'string', 'Index signature must be a string');
  const publicKey = createPublicKey(publicKeyPem);
  assert.equal(publicKey.asymmetricKeyType, 'ed25519', 'Index public key must be Ed25519');
  const signature = Buffer.from(envelope.signature, 'base64');
  assert.ok(signature.length === 64 && signature.toString('base64') === envelope.signature,
    'Invalid index signature encoding');
  assert.ok(verify(null, Buffer.from(envelope.payload, 'utf8'), publicKey, signature),
    'Index signature verification failed');

  const payload = JSON.parse(envelope.payload);
  validateIndexPayload(payload);
  return payload;
}

export function verifyIndex({
  indexPathOrObject,
  publicKeyPem,
  zipDir,
  freshDir,
  freshZipDir,
}) {
  let envelope = indexPathOrObject;
  if (typeof indexPathOrObject === 'string') {
    validateIndexSize(statSync(indexPathOrObject).size);
    envelope = readFileSync(indexPathOrObject);
  }
  const payload = verifySignedPayload(envelope, publicKeyPem);
  const freshRoot = freshDir || freshZipDir;
  for (const [id, entry] of Object.entries(payload.adapters)) {
    const name = filename(id, entry.version);
    const zipPath = join(zipDir, name);
    const stat = lstatSync(zipPath);
    assert.ok(stat.isFile() && stat.size === entry.size_bytes, 'Size mismatch for ' + name);
    const bytes = readFileSync(zipPath);
    assert.equal(bytes.length, entry.size_bytes, 'Size mismatch for ' + name);
    assert.equal(sha256(bytes), entry.sha256, 'SHA-256 mismatch for ' + name);
    if (freshRoot) {
      const freshPath = join(freshRoot, name);
      const fresh = lstatSync(freshPath);
      assert.ok(fresh.isFile() && fresh.size === bytes.length && readFileSync(freshPath).equals(bytes),
        'Update ZIP differs from initial ZIP for ' + id);
    }
  }
  return { valid: true, format: payload.format, adapters: payload.adapters };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      index: { type: 'string' },
      'public-key': { type: 'string' },
      'zip-dir': { type: 'string' },
      'fresh-dir': { type: 'string' },
    },
  });
  const index = values.index || positionals[0];
  const publicKeyPath = values['public-key'] || positionals[1];
  const zipDir = values['zip-dir'] || positionals[2];
  const freshDir = values['fresh-dir'] || positionals[3];
  if (!index || !publicKeyPath || !zipDir) {
    console.error('Usage: node scripts/verify-index.mjs <index.json> <public-key.pem> <zip-dir> [fresh-dir]');
    process.exit(2);
  }
  const result = verifyIndex({
    indexPathOrObject: index,
    publicKeyPem: readFileSync(publicKeyPath, 'utf8'),
    zipDir,
    freshDir,
  });
  console.log('Verified signed index for ' + Object.keys(result.adapters).length + ' adapter(s)');
}
