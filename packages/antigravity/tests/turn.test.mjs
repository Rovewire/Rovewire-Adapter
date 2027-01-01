import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runTurn } from '../index.mjs';
import { checkVersion, requireSignedOut } from './preflight.mjs';

const fixture = fileURLToPath(new URL('./fixture.mjs', import.meta.url));
const id = 'e51f1303-b22d-4a22-9757-ffae6eb1e675';
const prompt = '/continue\n--option "example" 🌕';
const settings = { executable: 'agy', cwd: process.cwd(), prompt };

const signedOut = "Error: not signed in; run 'agy login' to sign in\n";

test('the signed-out check accepts only an explicit native rejection for the supplied profile', t => {
  const profile = { executable: 'agy', cwd: 'workspace', env: { HOME: 'profile' } };
  const probe = t.mock.method(childProcess, 'spawnSync', () => ({ status: 1, stdout: '', stderr: signedOut }));
  requireSignedOut(profile);
  assert.equal(probe.mock.callCount(), 1);
  const [executable, args, options] = probe.mock.calls[0].arguments;
  assert.equal(executable, profile.executable);
  assert.deepEqual(args, ['login', '--status']);
  assert.equal(options.cwd, profile.cwd);
  assert.equal(options.env, profile.env);
  assert.equal(options.shell, false);
  assert.equal(options.windowsHide, true);
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
});

test('login, proxy, ambiguous and interrupted probes fail without disclosing diagnostics', t => {
  const probe = t.mock.method(childProcess, 'spawnSync');
  const expected = /^A verified signed-out agy profile is required\. Use an isolated OS user or container without a saved session\.$/;
  for (const result of [
    { status: 0, stdout: 'private account', stderr: '' },
    { status: 0, stdout: '', stderr: signedOut },
    { status: 1, stdout: '', stderr: 'credential proxy connection refused' },
    { status: 1, stdout: '', stderr: '' },
    { status: 1, stdout: 'private detail', stderr: signedOut },
    { status: 1, stdout: '', stderr: signedOut + 'private detail' },
    { status: 1, stdout: '', stderr: signedOut, error: Error('private path') },
    { status: null, stdout: '', stderr: signedOut, signal: 'SIGKILL' },
  ]) {
    probe.mock.mockImplementation(() => result);
    assert.throws(() => requireSignedOut(settings), { message: expected, actual: false });
  }
  probe.mock.mockImplementation(() => { throw Error('private path'); });
  assert.throws(() => requireSignedOut(settings), { message: expected, actual: false });
});

test('the native version check never prints unexpected probe output', t => {
  const probe = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: '1.6.1\n' }));
  assert.equal(checkVersion(settings), '1.6.1');
  assert.deepEqual(probe.mock.calls[0].arguments[1], ['--version']);
  probe.mock.mockImplementation(() => ({ status: 0, stdout: 'private path' }));
  assert.throws(() => checkVersion(settings), { message: 'Expected a native agy release identifier.', actual: false });
});

function writer(t, mode) {
  const env = { ...process.env, SCENARIO: mode };
  const nativeSpawn = childProcess.spawn;
  const calls = [];
  const text = [];
  const ids = [];
  t.mock.method(childProcess, 'spawn', (file, args, options) => {
    assert.equal(file, settings.executable);
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, false);
    assert.equal(options.cwd, settings.cwd);
    assert.equal(options.env, env);
    assert.equal(options.detached, process.platform !== 'win32');
    const child = nativeSpawn(process.execPath, [fixture, ...args], options);
    calls.push(child);
    return child;
  });
  return {
    calls, text, ids,
    options: { ...settings, env, onText: delta => text.push(delta), onConversation: value => ids.push(value) },
  };
}

for (const mode of ['stream', 'resume']) {
  test(mode + ' keeps the prompt on stdin and returns only response deltas and usage', async t => {
    const { calls, text, ids, options } = writer(t, mode);
    if (mode === 'resume') options.conversationId = id;
    const result = await runTurn(options);
    assert.deepEqual(ids, [id]);
    assert.deepEqual(text, ['go', 'go', ' 🌕']);
    assert.deepEqual(result, { conversationId: id, text: 'gogo 🌕', model: 'fixture', usage: { total_tokens: 12 } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].exitCode, 0);
  });
}

test('only emits the missing response suffix', async t => {
  const { text, options } = writer(t, 'tail');
  assert.equal((await runTurn(options)).text, 'gone');
  assert.deepEqual(text, ['go', 'ne']);
});

test('accepts the exact prompt budget and a final result without a newline', async t => {
  const { text, options } = writer(t, 'exact');
  options.prompt = 'x'.repeat(64 * 1024);
  assert.equal((await runTurn(options)).text, 'complete');
  assert.deepEqual(text, ['complete']);
});

// Drive root exit and the inherited pipes independently, without a real helper.
function inheritedPipes(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: assert.fail,
  });
  t.mock.method(childProcess, 'spawn', () => child);
  const controller = new AbortController();
  const text = [];
  const pending = runTurn({ ...settings, signal: controller.signal, onText: delta => text.push(delta) });
  const init = { event: 'init', conversation_id: id, init: { permission_mode: 'request-review' } };
  child.stdout.write(JSON.stringify(init) + '\n');
  function exit(code = 0, signal = null) {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
  }
  return { child, controller, exit, pending, text };
}

function success(response) {
  return JSON.stringify({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response } });
}

test('normal close delivers the trailing result without advancing the drain clock', async t => {
  const { child, exit, pending } = inheritedPipes(t);
  exit();
  const ended = Promise.all([once(child.stdout, 'end'), once(child.stderr, 'end')]);
  child.stdout.end(success('ok') + '\n');
  child.stderr.end();
  await ended;
  child.emit('close', 0, null);
  assert.equal((await pending).text, 'ok');
});

test('root exit drains split output and a complete final result even if both pipes stay open', async t => {
  const { child, exit, pending, text } = inheritedPipes(t);
  const step = { conversation_id: id, step_type: 'agent_response', text_delta: 'go 🌕' };
  const tail = Buffer.from(JSON.stringify({ event: 'step_update', step_update: step }) + '\n' + success('go 🌕!'));
  const split = tail.indexOf('🌕') + 1;
  child.stdout.write(tail.subarray(0, split));
  exit();
  t.mock.timers.tick(250);
  child.stdout.write(tail.subarray(split));
  assert.deepEqual(text, ['go 🌕']);
  t.mock.timers.tick(250);
  assert.deepEqual(await pending, { conversationId: id, text: 'go 🌕!' });
  assert.deepEqual(text, ['go 🌕', '!']);
  assert.ok(child.stdin.destroyed && child.stdout.destroyed && child.stderr.destroyed);
});

test('inherited stderr cannot turn a timely clean exit into a timeout or late cancellation', async t => {
  const { child, controller, exit, pending } = inheritedPipes(t);
  const ended = once(child.stdout, 'end');
  child.stdout.end(success('ok'));
  await ended;
  t.mock.timers.tick(4999);
  exit();
  controller.abort();
  t.mock.timers.tick(500);
  assert.equal((await pending).text, 'ok');
  assert.equal(child.stderr.destroyed, true);
});

for (const [code, signal] of [[1, null], [null, 'SIGTERM']]) {
  test('a success frame cannot override root exit ' + (signal ?? code) + ' with inherited pipes', async t => {
    const { child, exit, pending, text } = inheritedPipes(t);
    child.stdout.write(success('unconfirmed') + '\n');
    exit(code, signal);
    t.mock.timers.tick(500);
    await assert.rejects(pending, { code: 'outcome_unknown' });
    assert.deepEqual(text, []);
  });
}

for (const [reason, tail] of [
  ['missing result', ''],
  ['truncated JSON', success('ok') + '\n{"event":'],
  ['truncated UTF-8', Buffer.from(success('ok') + '\n🌕').subarray(0, -1)],
]) {
  test('a clean root exit cannot hide ' + reason + ' at the drain limit', async t => {
    const { child, exit, pending, text } = inheritedPipes(t);
    exit();
    child.stdout.write(tail);
    t.mock.timers.tick(500);
    await assert.rejects(pending, { code: 'outcome_unknown' });
    assert.deepEqual(text, []);
  });
}

test('late cancellation preserves a complete result without a newline after clean exit', async t => {
  const { child, controller, exit, pending, text } = inheritedPipes(t);
  child.stdout.write(success('ok'));
  exit();
  controller.abort();
  t.mock.timers.tick(500);
  assert.equal((await pending).text, 'ok');
  assert.deepEqual(text, ['ok']);
});

test('late cancellation still rejects data following a buffered result', async t => {
  const { child, controller, exit, pending, text } = inheritedPipes(t);
  child.stdout.write(success('ok'));
  exit();
  controller.abort();
  child.stdout.write('\n' + success('extra'));
  t.mock.timers.tick(500);
  await assert.rejects(pending, { code: 'outcome_unknown' });
  assert.deepEqual(text, []);
});

test('late cancellation wins if the result is incomplete when cancelled', async t => {
  const { child, controller, exit, pending, text } = inheritedPipes(t);
  child.stdout.write(success('ok').slice(0, -1));
  exit();
  controller.abort();
  child.stdout.write('}');
  t.mock.timers.tick(500);
  await assert.rejects(pending, { code: 'cancelled' });
  assert.deepEqual(text, []);
});

test('cancellation during drain releases inherited pipes without waiting for close', async t => {
  const { child, controller, exit, pending } = inheritedPipes(t);
  exit();
  controller.abort();
  await assert.rejects(pending, { code: 'cancelled' });
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
});

test('invalid requests and pre-cancellation never start a writer', async t => {
  const { calls, options } = writer(t, 'stream');
  for (const input of [{ prompt: '  ' }, { prompt: '🌕'.repeat(16385) }, { cwd: '' },
    { conversationId: '' }, { conversationId: '--continue' }, { conversationId: 'any\nother' },
    { conversationId: null }, { executable: '' }]) {
    await assert.rejects(runTurn({ ...options, ...input }), { code: 'invalid_request' });
  }
  await assert.rejects(runTurn({ ...options, signal: AbortSignal.abort() }), { code: 'cancelled' });
  assert.equal(calls.length, 0);
});

test('a missing explicit binary fails without fallback', async () => {
  await assert.rejects(runTurn({ ...settings, executable: fixture + '.missing' }), { code: 'execution_failed' });
});

test('cancel stops the writer and waits for exit', { timeout: 10000 }, async t => {
  const { calls, options } = writer(t, 'hang');
  const controller = new AbortController();
  options.signal = controller.signal;
  options.onConversation = () => controller.abort();
  await assert.rejects(runTurn(options), { code: 'cancelled' });
  assert.ok(calls[0].exitCode !== null || calls[0].signalCode !== null);
});

for (const mode of ['stream', 'conflict', 'stalled-exit']) {
  test('late cancellation preserves terminal evidence: ' + mode, { timeout: 12000 }, async t => {
    const { calls, options } = writer(t, mode);
    const controller = new AbortController();
    const pending = runTurn({ ...options, signal: controller.signal });
    // Observe the same pipe after the driver has parsed the complete result line.
    let output = '';
    calls[0].stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('"event":"result"') && output.endsWith('\n')) controller.abort();
    });
    if (mode === 'stream') assert.equal((await pending).text, 'gogo 🌕');
    else await assert.rejects(pending, { code: 'outcome_unknown' });
    assert.equal(controller.signal.aborted, true);
    assert.ok(calls[0].exitCode !== null || calls[0].signalCode !== null);
  });
}

test('a resumed writer must announce the same conversation before publishing output', async t => {
  const { text, ids, options } = writer(t, 'mismatch');
  options.conversationId = 'different';
  await assert.rejects(runTurn(options), { code: 'outcome_unknown' });
  assert.deepEqual(ids, []);
  assert.deepEqual(text, []);
});

test('a subscriber exception stops the writer without exposing callback details', async t => {
  const { options } = writer(t, 'stream');
  options.onText = () => { throw new Error('private'); };
  await assert.rejects(runTurn(options), { code: 'outcome_unknown', message: 'Antigravity turn: outcome_unknown' });
});

test('a subscriber rejecting the final text cannot report provider ineligibility', async t => {
  const { options } = writer(t, 'tail');
  options.onText = delta => {
    if (delta === 'ne') throw Object.assign(Error('private'), { code: 'provider_ineligible' });
  };
  await assert.rejects(runTurn(options), { code: 'outcome_unknown', message: 'Antigravity turn: outcome_unknown' });
});

const errors = {
  missing: 'execution_failed', cancel: 'cancelled', login: 'authentication',
  ineligible: 'provider_ineligible', eligibilityUnavailable: 'execution_failed', resultLogin: 'authentication',
  unsafe: 'outcome_unknown', wrongStep: 'outcome_unknown', wrongResult: 'outcome_unknown',
  repeat: 'outcome_unknown', partial: 'outcome_unknown', lost: 'outcome_unknown',
  conflict: 'outcome_unknown', invalid: 'outcome_unknown', utf8: 'outcome_unknown',
  long: 'outcome_unknown', limit: 'outcome_unknown', stderr: 'outcome_unknown',
};
for (const [mode, code] of Object.entries(errors)) {
  test(mode + ' fails closed and never replays the turn', { timeout: 10000 }, async t => {
    const { text, calls, options } = writer(t, mode);
    await assert.rejects(runTurn(options), { code, message: 'Antigravity turn: ' + code });
    assert.deepEqual(text, []);
    assert.equal(calls.length, 1);
  });
}

test('only explicit approval bypass emits the native flag and verifies init', async t => {
  const { options } = writer(t, 'proceed');
  const modes = [];
  await runTurn({ ...options, permissionMode:'always-proceed', onPermissionMode:m => modes.push(m) });
  assert.deepEqual(modes, ['always-proceed']);
});

test('a native permission mismatch cannot silently satisfy selection', async t => {
  const { options } = writer(t, 'ignored');
  await assert.rejects(runTurn({ ...options, permissionMode:'always-proceed' }), { code:'outcome_unknown' });
});
