import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readAdapterArchive } from './adapter-archive.mjs';
import { encode } from './archive.mjs';
import { RELEASE_VERSION_RE, filename, ids, json, readAdapter, validateIndexSize } from './validate-contracts.mjs';

export function buildUpdates(source, releases, out, key) {
  assert.equal(key.asymmetricKeyType, 'ed25519');
  assert.ok(releases && typeof releases === 'object' && !Array.isArray(releases) && Object.keys(releases).length);
  for (const id of Object.keys(releases)) assert.ok(ids.includes(id), 'Unknown adapter ' + id);
  mkdirSync(out);
  const adapters = {};
  for (const id of ids) {
    if (!Object.hasOwn(releases, id)) continue;
    const { version, notes } = releases[id];
    assert.deepEqual(releases[id], { version, notes }, 'Unexpected update plan fields for ' + id);
    assert.match(version, RELEASE_VERSION_RE,
      'version must have six numeric components of 1-6 digits each');
    assert.ok(typeof notes === 'string' && notes.trim() && notes.length <= 1000);
    const expected = readAdapter(id);
    assert.equal(version, expected.version, 'Plan version must match the initial ZIP');
    const { bytes, digest } = readAdapterArchive(source, expected);
    writeFileSync(join(out, filename(id, version)), bytes);
    adapters[id] = { version, notes, size_bytes: bytes.length, sha256: digest };
  }
  const payload = JSON.stringify({ format: 'rovewire-windows-x64-r3-v1', adapters });
  const signature = sign(null, Buffer.from(payload), key).toString('base64');
  const index = encode({ payload, signature });
  validateIndexSize(index.byteLength);
  writeFileSync(join(out, 'index.json'), index);
}

if (import.meta.main) {
  const [, , source, plan, out] = process.argv;
  buildUpdates(source, json(plan), out, createPrivateKey(readFileSync(0)));
}
