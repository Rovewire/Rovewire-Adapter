import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { writeSourceZip } from './adapter-fixture.mjs';
import { spkiFingerprint, runBuildUpdates, EXPECTED_PUBLIC_KEY_FINGERPRINT } from './sign-updates.mjs';
import { verifyIndex } from './verify-index.mjs';
import { json, root } from './validate-contracts.mjs';

test('checked-in adapter-index public key has expected Ed25519 type and SPKI sha256 fingerprint', () => {
  const pem = readFileSync(join(root, 'keys', 'adapter-index-public.pem'), 'utf8');
  const key = createPublicKey(pem);
  assert.equal(key.asymmetricKeyType, 'ed25519');
  assert.equal(spkiFingerprint(key), EXPECTED_PUBLIC_KEY_FINGERPRINT);
  assert.equal(pem.endsWith('-----END PUBLIC KEY-----\n'), true);
});

test('runBuildUpdates signs through stdin end-to-end without touching argv or private key files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sign-upd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sourceDir = join(dir, 'source');
  mkdirSync(sourceDir);
  const manifest = writeSourceZip(sourceDir, 'pi');
  const planPath = join(dir, 'plan.json');
  writeFileSync(planPath, JSON.stringify({ pi: { version: manifest.version, notes: '修复连接稳定性问题。' } }));
  const outDir = join(dir, 'out');
  const { privateKey } = generateKeyPairSync('ed25519');
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  // Non-ephemeral guard rejects an ephemeral key before invoking the child.
  assert.throws(() => runBuildUpdates({ sourceDir, planPath, outDir, privateKeyPem }),
    /does not match keys\/adapter-index-public\.pem/);
  assert.ok(!existsSync(outDir));

  const result = runBuildUpdates({ sourceDir, planPath, outDir, privateKeyPem, allowEphemeralKey: true });
  assert.equal(result.status, 0);
  const checked = verifyIndex({
    indexPathOrObject: join(outDir, 'index.json'),
    publicKeyPem: generatePublicFromPrivate(privateKeyPem),
    zipDir: outDir,
  });
  assert.equal(checked.adapters.pi.version, manifest.version);
  assert.equal(json(planPath).pi.notes, '修复连接稳定性问题。');

  // Existing outDir is refused so mkdirSync non-recursive semantics stay clean.
  assert.throws(() => runBuildUpdates({
    sourceDir, planPath, outDir, privateKeyPem, allowEphemeralKey: true,
  }), /must not exist yet/);
});

function generatePublicFromPrivate(privateKeyPem) {
  return createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' });
}

test('CLI --ephemeral-key writes only public PEM to public-key-out and produces verifiable output', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sign-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sourceDir = join(dir, 'source');
  mkdirSync(sourceDir);
  const manifest = writeSourceZip(sourceDir, 'dsh');
  const planPath = join(dir, 'plan.json');
  writeFileSync(planPath, JSON.stringify({ dsh: { version: manifest.version, notes: '更新摘要' } }));
  const outDir = join(dir, 'out');
  const pubOut = join(dir, 'public.pem');
  execFileSync(process.execPath, [join(root, 'scripts/sign-updates.mjs'), sourceDir, planPath, outDir,
    '--ephemeral-key', '--public-key-out', pubOut], { cwd: root, stdio: 'pipe' });
  assert.ok(existsSync(pubOut));
  verifyIndex({ indexPathOrObject: join(outDir, 'index.json'), publicKeyPem: readFileSync(pubOut, 'utf8'), zipDir: outDir });
});
