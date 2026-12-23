import assert from 'node:assert/strict';
import childProcess from 'node:child_process';

function probe({ executable, cwd, env }, args) {
  // Probe output and native process errors can contain account details or paths.
  try {
    const result = childProcess.spawnSync(executable, args, {
      cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 4096,
    });
    if (!result.error && !result.signal) return result;
  } catch {
    // Report only the failed precondition below.
  }
}

export function checkVersion(options) {
  const result = probe(options, ['--version']);
  const version = result?.stdout?.trim();
  const match = /^1\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  assert.ok(result?.status === 0 && !!match && (+match[1] > 6 || (+match[1] === 6 && +match[2]>=1)), 'Expected agy 1.x >= 1.6.1.');
  return version;
}

export function requireSignedOut(options) {
  const result = probe(options, ['login', '--status']);
  // agy 1.6.1 also exits with 1 when the credential service cannot be reached.
  const signedOut = /^Error: not signed in; run 'agy login' to sign in(?:\r?\n)?$/;
  assert.ok(result?.status === 1 && result.stdout === '' && signedOut.test(result.stderr),
    'A verified signed-out agy profile is required. Use an isolated OS user or container without a saved session.');
}
