import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { root } from './validate-contracts.mjs';

export const EXPECTED_PUBLIC_KEY_FINGERPRINT =
  '8547649765aaac7b4a39cd2117e1b557e99297179acd4f3115cc2f38947c4917';

export function spkiFingerprint(keyInput) {
  const key = keyInput && typeof keyInput === 'object' && keyInput.type === 'public'
    ? keyInput
    : createPublicKey(keyInput);
  assert.equal(key.asymmetricKeyType, 'ed25519', 'Signing public key must be Ed25519');
  const der = key.export({ format: 'der', type: 'spki' });
  return createHash('sha256').update(der).digest('hex');
}

export function runBuildUpdates({
  sourceDir,
  planPath,
  outDir,
  privateKeyPem,
  cwd = root,
  allowEphemeralKey = false,
}) {
  assert.equal(typeof privateKeyPem, 'string', 'Private key PEM string is required');
  const privateKey = createPrivateKey(privateKeyPem);
  assert.equal(privateKey.asymmetricKeyType, 'ed25519', 'Signing private key must be Ed25519');
  if (!allowEphemeralKey) {
    const fingerprint = spkiFingerprint(createPublicKey(privateKey));
    const trustedPemPath = join(root, 'keys', 'adapter-index-public.pem');
    const trustedFingerprint = spkiFingerprint(readFileSync(trustedPemPath, 'utf8'));
    assert.equal(trustedFingerprint, EXPECTED_PUBLIC_KEY_FINGERPRINT, 'Checked-in public key fingerprint mismatch');
    assert.equal(fingerprint, EXPECTED_PUBLIC_KEY_FINGERPRINT,
      'Signing private key does not match keys/adapter-index-public.pem');
    assert.equal(fingerprint, trustedFingerprint);
  }
  assert.ok(!existsSync(outDir), 'Output directory must not exist yet: ' + outDir);
  assert.ok(existsSync(dirname(resolve(outDir))), 'Parent of output directory must exist: ' + dirname(outDir));

  const result = spawnSync(process.execPath,
    ['scripts/build-updates.mjs', sourceDir, planPath, outDir], {
      cwd,
      input: privateKeyPem,
      stdio: ['pipe', 'pipe', 'pipe'],
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '', ADAPTER_INDEX_SIGNING_KEY: '' },
    });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.status !== 0) {
    const detail = result.stderr || (result.error ? result.error.message : 'unknown error');
    throw new Error('build-updates.mjs failed with status ' + result.status + ': ' + detail);
  }
  if (result.stderr) process.stderr.write(result.stderr);
  return { outDir, status: result.status };
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'ephemeral-key': { type: 'boolean', default: false },
      'public-key-out': { type: 'string' },
      'public-key-output': { type: 'string' },
    },
  });
  const [sourceDir, planPath, outDir] = positionals;
  assert.ok(sourceDir && planPath && outDir, 'Usage: node scripts/sign-updates.mjs <sourceDir> <plan.json> <outDir> [--ephemeral-key --public-key-out <pem>]');

  let privateKeyPem;
  if (values['ephemeral-key']) {
    const pair = generateKeyPairSync('ed25519');
    privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyOut = values['public-key-out'] || values['public-key-output']
      || join(dirname(resolve(outDir)), 'ephemeral-public.pem');
    assert.ok(!existsSync(publicKeyOut), 'Public key output file already exists: ' + publicKeyOut);
    writeFileSync(publicKeyOut, pair.publicKey.export({ type: 'spki', format: 'pem' }));
    console.warn('Dry-run ephemeral signing key generated in memory; private key was never written to disk or argv');
  } else {
    privateKeyPem = process.env.ADAPTER_INDEX_SIGNING_KEY;
    assert.ok(privateKeyPem, 'ADAPTER_INDEX_SIGNING_KEY environment variable is required');
  }

  runBuildUpdates({
    sourceDir,
    planPath,
    outDir,
    privateKeyPem,
    cwd: root,
    allowEphemeralKey: Boolean(values['ephemeral-key']),
  });
  console.log('Signed adapter update index written to ' + outDir);
}
