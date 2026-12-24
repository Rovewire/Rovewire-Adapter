import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encode, inspect, pack, sha256 } from './archive.mjs';
import { ADAPTER_VERSION_RE, filename, ids, json, readAdapter } from './validate-contracts.mjs';

export function buildUpdates(source, releases, out, key) {
  assert.equal(key.asymmetricKeyType, 'ed25519');
  assert.ok(Object.keys(releases).length);
  mkdirSync(out);
  const adapters = {};
  for (const [id, { version, notes }] of Object.entries(releases)) {
    assert.ok(ids.includes(id));
    assert.match(version, ADAPTER_VERSION_RE,
      'version must have 1-6 numeric components of 1-6 digits each');
    assert.ok(typeof notes === 'string' && notes.trim() && notes.length <= 1000);
    const expected = readAdapter(id);
    const sourceName = filename(id, expected.version);
    const original = readFileSync(join(source, sourceName));
    assert.equal(readFileSync(join(source, sourceName + '.sha256'), 'utf8').trim(),
      sha256(original) + '  ' + sourceName);
    const files = inspect(original, ['adapter.json','launch.mjs','licenses/Apache-2.0.txt',
      'node_modules/@rovewire-labs/common/package.json']);
    const manifest = JSON.parse(files.get('adapter.json'));
    assert.deepEqual(manifest, expected);
    files.set('adapter.json', encode({...manifest, version}));
    const pkg = JSON.parse(files.get('package.json'));
    assert.equal(pkg.version, manifest.version);
    files.set('package.json', encode({...pkg, version}));
    const bytes = pack(files);
    assert.ok(bytes.length <= 64*1024*1024);
    writeFileSync(join(out, filename(id, version)), bytes);
    adapters[id] = {version, notes, size_bytes:bytes.length, sha256:sha256(bytes)};
  }
  const payload = JSON.stringify({format:'rovewire-windows-x64-r3-v1', adapters});
  const signature = sign(null, Buffer.from(payload), key).toString('base64');
  writeFileSync(join(out,'index.json'), encode({payload, signature}));
}

if (import.meta.main) {
  const [, , source, plan, out] = process.argv;
  buildUpdates(source, json(plan), out, createPrivateKey(readFileSync(0)));
}
