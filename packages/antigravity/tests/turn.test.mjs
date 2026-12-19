import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runTurn } from '../index.mjs';

const fixture = fileURLToPath(new URL('./fixture.mjs', import.meta.url));
const id = 'e51f1303-b22d-4a22-9757-ffae6eb1e675';
const prompt = '/continue\n--option "example" 🌕';
const settings = { executable: 'agy', cwd: process.cwd(), prompt };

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
