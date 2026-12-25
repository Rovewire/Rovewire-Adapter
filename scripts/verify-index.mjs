import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { sha256 } from './archive.mjs';
import { RELEASE_VERSION_RE, ids, filename, json } from './validate-contracts.mjs';

export function verifyIndex({
  indexPathOrObject,
  publicKeyPem,
  zipDir,
  freshDir,
  freshZipDir,
}) {
  const envelope = typeof indexPathOrObject === 'string'
    ? json(indexPathOrObject)
    : indexPathOrObject;
  assert.ok(envelope && typeof envelope === 'object', 'Index envelope object is required');
  assert.equal(typeof envelope.payload, 'string', 'Index payload must be a string');
  assert.equal(typeof envelope.signature, 'string', 'Index signature must be a string');
  const publicKey = createPublicKey(publicKeyPem);
  assert.equal(publicKey.asymmetricKeyType, 'ed25519', 'Index public key must be Ed25519');
  const signature = Buffer.from(envelope.signature, 'base64');
  assert.ok(verify(null, Buffer.from(envelope.payload, 'utf8'), publicKey, signature),
    'Index signature verification failed');

  const payload = JSON.parse(envelope.payload);
  assert.equal(payload.format, 'rovewire-windows-x64-r3-v1', 'Unexpected index payload format');
  assert.ok(payload.adapters && typeof payload.adapters === 'object' && !Array.isArray(payload.adapters),
    'Index payload adapters must be an object');
  const freshRoot = freshDir || freshZipDir;
  const entries = Object.entries(payload.adapters);
  assert.ok(entries.length > 0, 'Index contains no adapters');
  for (const [id, entry] of entries) {
    assert.ok(ids.includes(id), 'Unknown adapter ' + id);
    assert.equal(entry.version, entries[0][1].version, 'Mixed release versions');
    assert.match(entry.version, RELEASE_VERSION_RE, 'Invalid adapter version in index for ' + id);
    assert.ok(Number.isInteger(entry.size_bytes) && entry.size_bytes > 0, 'Invalid size_bytes for ' + id);
    assert.match(entry.sha256, /^[a-f0-9]{64}$/, 'Invalid sha256 for ' + id);
    const name = filename(id, entry.version);
    const zipPath = join(zipDir, name);
    const bytes = readFileSync(zipPath);
    assert.equal(bytes.length, entry.size_bytes, 'Size mismatch for ' + name);
    assert.equal(sha256(bytes), entry.sha256, 'SHA-256 mismatch for ' + name);
    if (freshRoot) {
      const freshBytes = readFileSync(join(freshRoot, name));
      assert.equal(sha256(freshBytes), sha256(bytes), 'Update ZIP differs from initial ZIP for ' + id);
      assert.equal(freshBytes.length, bytes.length, 'Update ZIP size differs from initial ZIP for ' + id);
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
