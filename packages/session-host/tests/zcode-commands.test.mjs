import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { connect } from '../zcode.mjs';

const limit = { timeout: 10000 };
const cwd = process.cwd();
const sessionId = 'session';
const workspace = { workspacePath: cwd, workspaceKey: cwd };
const conversation = 'conversation/' + sessionId;
const configTopic = 'workspace-config/' + cwd;
const builtin = name => ({ name, source: 'builtin', description: name });
const invocation = (commandId, commandArgs = '') => ({
  commandId, commandArgs, text: ('/' + commandId.replace(/^\//, '') + ' ' + commandArgs).trimEnd(),
});
const header = (sourceCommandId, rowId, state, executionKind = 'agent') => ({
  kind: 'turnHeader', turnId: 'turn-' + rowId, rowId, state, sourceCommandId, executionKind,
});
const answer = (turn, text) => ({ kind: 'assistantText', turnId: turn.turnId, rowId: turn.rowId + 1, text });
const marker = (sourceCommandId, status, rowId = 1) => ({
  kind: 'timelineMarker', turnId: 'turn-1', sourceCommandId, rowId,
  marker: { type: 'compact', origin: 'manual', status },
});
const idle = { phase: 'completedSuccess', activeWorks: [] };
const running = (...activeWorks) => ({ phase: 'running', activeWorks });
const goalWork = sourceCommandId => ({ kind: 'goalContinuation', sourceCommandId, foregroundExecutionId: 'loop' });

// In-memory stdio peer. Keep the real RPC, subscriptions, command IDs and
// resync path, while controlling the order of ACKs and native projections.
async function open(t, options = {}) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { pid: 123, stdin, stdout });
  stdin.once('finish', () => child.emit('exit', 0, null));
  const commands = [], events = [], offers = [], calls = [];
  const state = { sessionId, logEpoch: 'log', revision: 7, config: { mode: 'build' }, control: idle,
    inputRouting: { mode: 'startNow' }, availability: { compact: { allowed: true }, resumeGoal: { allowed: false } },
    rows: { window: [], totalCount: 0 }, ...options.state };
  const catalog = { workspaceId: cwd, logEpoch: 'log', config: { configOptions: [], slashCommands: [
    { ...builtin('compact'), description: 'Compact with optional instructions' },
    { ...builtin('goal'), description: 'Show, pause or clear a goal' },
    builtin('init'), builtin('workflow'), { name: 'team:review', source: 'custom' }, builtin('unknown'),
  ] } };
  const ordinals = new Map();
  const send = message => stdout.write(JSON.stringify(message) + '\n');
  function frame(topic, payload) {
    const fromSeq = ordinals.get(topic) ?? 0;
    ordinals.set(topic, fromSeq + 1);
    send({ method: 'v4/conversation/frame', params: {
      wireVersion: 3, kind: 'complete', topic, subscriptionId: topic, logicalFrameOrdinal: fromSeq + 1,
      frame: { topic, subscriptionId: topic, fromSeq, toSeq: fromSeq + 1, payload },
    } });
  }
  function update(patch, ...rows) {
    Object.assign(state, patch, { revision: state.revision + 1 });
    const deltas = rows.map(row => {
      const index = state.rows.window.findIndex(item => item.rowId === row.rowId);
      if (index < 0) state.rows.window.push(row);
      else state.rows.window[index] = row;
      return { op: index < 0 ? 'row.appended' : 'row.upserted', row };
    });
    state.rows.totalCount = state.rows.window.length;
    deltas.push({ op: 'state.updated', patch: { ...patch, revision: state.revision } });
    frame(conversation, { kind: 'deltas', deltas });
  }
  stdin.on('data', data => {
    const { id, method, params } = JSON.parse(data);
    calls.push(method);
    if (method === 'runtime/capabilities') {
      send({ id, result: { historyFirst: true, residentRowsRange: true, sessionLifecycleWorkspace: !!options.picker } });
    } else if (method === 'session/resume' && options.picker) {
      options.picker(result => send({ id, result }));
    } else if (method === 'session/list') {
      send({ id, result: { sessions: [{ sessionId, workspace }] } });
    } else if (method === 'v4/conversation/subscribe' || method === 'v4/conversation/resync') {
      const { topic } = params;
      send({ id, result: { ack: { mode: 'snapshot', logEpoch: 'log', subscriptionId: topic } } });
      frame(topic, { kind: 'snapshot', snapshot: topic === configTopic ? catalog : state });
    } else if (method === 'v4/command') {
      const ack = extra => send({ id, result: { commandId: params.commandId, revisionAtDecision: state.revision,
        status: 'accepted', ...extra } });
      commands.push({ ...params, ack });
      if (params.type === 'createSession') ack({ result: { type: 'createSession', sessionId } });
      else if (!options.defer || commands.length > 1) ack();
    } else {
      send({ id, error: { code: -32601 } });
    }
  });
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  const driver = await connect({ command: process.execPath, args: [], cwd, env: {},
    onEvent: event => events.push(event),
    request(input) {
      const { promise, resolve } = Promise.withResolvers();
      offers.push({ input, resolve });
      return promise;
    },
  }).finally(() => spawn.mock.restore());
  t.after(() => driver.close());
  const { id, config } = await driver.open({ id: sessionId, ...options.open });
  async function submit(input) {
    const count = commands.length;
    let dispatched = 0;
    const result = driver.prompt({ ...input, onDispatch: () => dispatched++ });
    await setImmediate();
    assert.equal(dispatched, 1);
    assert.equal(commands.length, count + 1);
    const command = commands[count];
    assert.equal(command.sessionId, sessionId);
    assert.deepEqual(command.workspace, workspace);
    return { result, command };
  }
  return { id, config, driver, submit, update, commands, events, offers, calls, frame, send };
}

for (const [scenario,requireModels,deadlineMs,waitMs] of [
  ['ordinary open',false,100_000,1_000],
  ['model selection',true,100_000,15_000],
  ['limited time left after startup',false,85_500,500],
]) {
  test('a confirmed create accepts a late picker during the first turn: ' + scenario, limit, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(performance, 'now', () => 80_000);
    const request = new AbortController();
    const picker = Promise.withResolvers();
    const opening = open(t, {
      open: { id: undefined, requireModels, deadlineMs, signal: request.signal },
      state: { config: { mode: 'build', provider: 'local', model: 'test' } },
      picker: picker.resolve,
    });
    const reply = await picker.promise;
    t.mock.timers.tick(waitMs - 1);
    assert.equal(await Promise.race([opening, setImmediate(null)]), null);
    t.mock.timers.tick(1);
    const { id, config, commands, events, submit, update, send } = await opening;
    assert.equal(id, sessionId);
    assert.deepEqual(config.models.map(v => v.id), ['local/test']);
    assert.deepEqual(commands.map(c => c.type), ['createSession']);
    assert.equal(getEventListeners(request.signal, 'abort').length, 0);
    request.abort(); // Normal socket teardown after delivery.

    const { result, command } = await submit({ text: 'Continue' });
    const ref = { providerId: 'local', modelId: 'test' };
    send({ method: 'state.updated', params: { type: 'state.updated', scope: 'session', sessionId, revision: 8,
      patch: { model: { available: [{ ref, properties: { inputFormat: { supportsImage: false } } }] } } } });
    t.mock.timers.tick(10_000);
    reply({ session: { sessionId }, runtime: { stateRevision: 7 }, settings: { model: { available: [
      { ref, properties: { inputFormat: { supportsImage: true } } },
      { ref: { providerId: 'other', modelId: 'new' } },
    ] } } });
    const changed = events.at(-1);
    assert.equal(changed.type, 'config');
    assert.deepEqual(changed.config.models.map(v => v.id), ['local/test', 'other/new']);
    assert.equal(changed.config.model, 'local/test');
    assert.equal(changed.config.imageInput, false);
    update({}, header(command.commandId, 1, 'completedSuccess'));
    assert.deepEqual(await result, { stopReason: 'end_turn' });
    assert.deepEqual(commands.map(c => c.type), ['createSession', 'sendText']);
  });
}

test('cold startup time counts toward discovery even without a host deadline', limit, async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { id, calls } = await open(t, {
    open: { id: undefined, onDispatch: () => { now = 96_000; } },
    picker: assert.fail,
  });
  assert.equal(id, sessionId);
  assert.equal(calls.includes('session/resume'), false);
});

test('only the current catalog can authorize an explicit command, with accurate v4 descriptions', limit, async t => {
  const { driver, config, events, commands, frame, update } = await open(t);
  assert.deepEqual(config.commands.map(c => c.id), ['compact', 'goal', 'init', 'workflow', 'team:review']);
  assert.doesNotMatch(config.commands[0].description, /instructions/);
  assert.doesNotMatch(config.commands[1].description, /show|pause|clear|resume/i);
  update({ availability: { compact: { allowed: false }, resumeGoal: { allowed: true } } });
  assert.equal(events.at(-1).config.commands.some(c => c.id === 'compact'), false);
  assert.match(events.at(-1).config.commands.find(c => c.id === 'goal').description, /resume/);
  await assert.rejects(driver.prompt(invocation('compact')), { code: 'unsupported_capability' });
  frame(configTopic, { kind: 'deltas', deltas: [{ op: 'config.updated', config: {
    configOptions: [], slashCommands: [builtin('init')],
  } }] });
  await assert.rejects(driver.prompt(invocation('goal', 'Do work')), { code: 'unsupported_capability' });
  assert.deepEqual(commands, []);
});

test('unsupported forms, mismatched text, images and oversize inputs never dispatch or upload', limit, async t => {
  const { driver, calls } = await open(t);
  const before = calls.length;
  for (const args of ['pause', 'SHOW', 'clear all', 'resume extra']) {
    await assert.rejects(driver.prompt(invocation('goal', args)), { code: 'unsupported_semantics' });
  }
  for (const args of ['', '  ', 'replace ']) {
    await assert.rejects(driver.prompt(invocation('goal', args)), { code: 'invalid_request' });
  }
  for (const input of [invocation('compress'), invocation('unknown'), invocation('goal', 'resume')]) {
    await assert.rejects(driver.prompt(input), { code: 'unsupported_capability' });
  }
  await assert.rejects(driver.prompt(invocation('compact', 'keep my notes')), { code: 'unsupported_semantics' });
  await assert.rejects(driver.prompt({ ...invocation('goal', 'first'), text: '/goal second' }), { code: 'invalid_request' });
  await assert.rejects(driver.prompt({ ...invocation('compact'), images: [{ mimeType: 'image/png', data: 'YQ==' }] }),
    { code: 'unsupported_semantics' });
  await assert.rejects(driver.prompt(invocation('goal', '🗺'.repeat(4001))), { code: 'payload_too_large' });
  await assert.rejects(driver.prompt(invocation('init', '界'.repeat(21844))), { code: 'payload_too_large' });
  await assert.rejects(driver.prompt({ ...invocation('compact'), signal: AbortSignal.abort() }), { code: 'cancelled' });
  assert.equal(calls.length, before);
});

test('plain text stays literal and the prompt resolver receives init, workflow and custom invocations', limit, async t => {
  const { submit, update } = await open(t);
  let row = 0;
  for (const input of [{ text: '/goal keep this literal' }, { text: '/compact' },
    invocation('init', 'Use TypeScript'), invocation('workflow', 'Build and review'), invocation('team:review', 'src')]) {
    const { result, command } = await submit(input);
    assert.equal(command.type, 'sendText');
    assert.deepEqual(command.payload, { text: input.text });
    update({}, header(command.commandId, ++row, 'completedSuccess'));
    assert.deepEqual(await result, { stopReason: 'end_turn' });
  }
});

test('compact waits for both the native ACK and its own terminal evidence', limit, async t => {
  const { submit, update, driver, events } = await open(t, { defer: true });
  const { result, command } = await submit(invocation('compact'));
  assert.equal(command.type, 'compact');
  assert.deepEqual(command.payload, {});
  const unrelated = header('other', 1, 'completedSuccess');
  update({ control: idle }, unrelated, answer(unrelated, 'unrelated'), marker('other', 'success', 3),
    marker(command.commandId, 'running', 4));
  command.ack();
  await setImmediate();
  await assert.rejects(driver.prompt({ text: 'still busy' }), { code: 'session_busy' });
  update({ usage: { contextWindow: { usedTokens: 42, maxTokens: 4096 } } }, marker(command.commandId, 'success', 4));
  assert.deepEqual(await result, { stopReason: 'end_turn' });
  assert.deepEqual(events, [{ type: 'usage', used: 42, total: 4096 }]);
});

test('compact does not report a successful marker before the associated turn ends', limit, async t => {
  const { submit, update, driver } = await open(t);
  const { result, command } = await submit(invocation('compact'));
  const turn = header(command.commandId, 1, 'running');
  update({ control: running({ kind: 'compact' }) }, turn, marker(command.commandId, 'success', 2));
  await assert.rejects(driver.prompt({ text: 'still busy' }), { code: 'session_busy' });
  update({ control: { phase: 'error', activeWorks: [] } }, { ...turn, state: 'failed' });
  await assert.rejects(result, { code: 'execution_failed' });
});

test('compact never sends an unscoped stop when the projection omits the execution ID', limit, async t => {
  const { submit, update, commands } = await open(t);
  const cancel = new AbortController();
  const { result, command } = await submit({ ...invocation('compact'), signal: cancel.signal });
  update({ control: running({ kind: 'compact' }, goalWork('other')) }, marker(command.commandId, 'running'));
  cancel.abort();
  update({ control: idle }, marker(command.commandId, 'cancelled'));
  assert.deepEqual(await result, { stopReason: 'cancelled' });
  assert.deepEqual(commands.map(c => c.type), ['compact']);
});

test('goal replace skips control-only completion and streams every correlated continuation once', limit, async t => {
  const { submit, update, driver, events } = await open(t);
  const objective = 'Fix the bug\n  and keep the tests';
  const input = invocation('goal', 'RePlace  ' + objective);
  const { command, result } = await submit(input);
  const id = command.commandId;
  assert.equal(command.type, 'sendGoalCommand');
  assert.deepEqual(command.payload, { text: objective, displayText: input.text });
  update({ control: idle }, header(id, 1, 'completedSuccess', 'controlOnly'),
    { kind: 'userInput', rowId: 2, turnId: 'turn-1', inputKind: 'sendGoalCommand', sourceCommandId: id });
  await assert.rejects(driver.prompt({ text: 'not started' }), { code: 'session_busy' });
  const first = header(id, 3, 'completedSuccess'), second = header(id, 5, 'completedSuccess');
  update({ goal: { status: 'active' } }, first, answer(first, 'first'));
  await assert.rejects(driver.prompt({ text: 'before verification' }), { code: 'session_busy' });
  const foreign = header('someone-else', 7, 'completedSuccess');
  update({ goal: { status: 'verifying' }, control: running({ kind: 'goalVerifier' }) },
    second, answer(second, 'second'), foreign, answer(foreign, 'unrelated'));
  update({ goal: { status: 'verified' }, control: idle });
  assert.deepEqual(await result, { stopReason: 'end_turn' });
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.text), ['first', 'second']);
});

test('goal resume is a versioned command and a native rejection wins over early projections', limit, async t => {
  const { submit, commands, update } = await open(t, { defer: true, state: {
    availability: { resumeGoal: { allowed: true } }, goal: { status: 'paused' },
  } });
  update({ revision: 8 });
  const { command, result } = await submit(invocation('goal', 'Resume'));
  assert.equal(command.type, 'resumeGoal');
  assert.equal(command.baseRevision, 8);
  assert.equal(command.baseLogEpoch, 'log');
  assert.deepEqual(command.payload, {});
  update({ goal: { status: 'verified' } }, header(command.commandId, 1, 'completedSuccess'));
  command.ack({ status: 'stale' });
  await assert.rejects(result, { code: 'stale_revision', admissionRejected: true });
  assert.equal(commands.length, 1);
});

test('goal keeps native plan checks and counts Unicode code points without truncation', limit, async t => {
  const { submit, commands } = await open(t, { defer: true, state: { config: { mode: 'build', planEnabled: true } } });
  const objective = '🗺'.repeat(4000);
  const { command, result } = await submit(invocation('goal', objective));
  assert.deepEqual(command.payload, { text: objective, displayText: '/goal ' + objective });
  command.ack({ status: 'failed', reasonCode: 'guard.planGoalMutuallyExclusive' });
  await assert.rejects(result, { code: 'execution_failed' });
  assert.deepEqual(commands.map(c => c.type), ['sendGoalCommand']);
});

test('goal loop yielding without verification reconciles final rows before completion', limit, async t => {
  const { submit, update, send, calls } = await open(t);
  const { command, result } = await submit(invocation('goal', 'Plan a route'));
  const notification = (revision, reason, id = sessionId) => send({ method: 'state.updated', params: {
    type: 'state.updated', scope: 'session', sessionId: id, workspace, reason, revision, patch: {},
  } });
  notification(11, 'goal_set');
  update({ goal: { status: 'active' } }, header(command.commandId, 1, 'completedSuccess'));
  notification(10, 'goal_continuation_completed');
  notification(12, 'goal_continuation_failed', 'other');
  assert.equal(calls.includes('v4/conversation/resync'), false);
  notification(12, 'goal_continuation_completed');
  assert.deepEqual(await result, { stopReason: 'end_turn' });
  assert.equal(calls.at(-1), 'v4/conversation/resync');
});

test('a control-only goal with no execution evidence resyncs once and stays uncertain', limit, async t => {
  const { submit, update, commands, calls } = await open(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { command, result } = await submit(invocation('goal', 'Investigate'));
  const rejected = assert.rejects(result, { code: 'outcome_unknown' });
  update({ goal: { status: 'active' } }, header(command.commandId, 1, 'completedSuccess', 'controlOnly'));
  t.mock.timers.tick(30000);
  await rejected;
  assert.equal(calls.filter(m => m === 'v4/conversation/resync').length, 1);
  assert.equal(commands.length, 1);
});

test('goal forwards the selected native approval unchanged and reports verifier failure', limit, async t => {
  const { submit, update, commands, offers } = await open(t);
  const { command, result } = await submit(invocation('goal', 'Review the diff'));
  const turn = header(command.commandId, 1, 'running');
  update({ goal: { status: 'active' }, control: running(goalWork(command.commandId)), pendingInteractions: [{
    interactionId: 'approve', payload: { kind: 'permission', summary: 'Review?',
      options: [{ optionId: 'native-a', label: 'First' }, { optionId: 'native-b', label: 'Second' }] },
  }] }, turn);
  assert.equal(commands.length, 1);
  assert.deepEqual(offers[0].input.options.map(o => o.id), ['native-a', 'native-b']);
  offers[0].resolve('native-b');
  await setImmediate();
  assert.deepEqual(commands.map(c => c.type), ['sendGoalCommand', 'resolveInteraction']);
  assert.deepEqual(commands[1].payload, { interactionId: 'approve', answer: { optionId: 'native-b' } });
  update({ control: { phase: 'error', activeWorks: [] }, goal: { status: 'failed' }, pendingInteractions: [] },
    { ...turn, state: 'completedSuccess' });
  await assert.rejects(result, { code: 'execution_failed' });
});

test('goal verifier cancellation targets the same execution and withdraws an unanswered request', limit, async t => {
  const { submit, update, commands, offers } = await open(t);
  const cancel = new AbortController();
  const { command, result } = await submit({ ...invocation('goal', 'Run the checks'), signal: cancel.signal });
  const turn = header(command.commandId, 1, 'running');
  update({ control: running(goalWork(command.commandId)), goal: { status: 'active' }, pendingInteractions: [{
    interactionId: 'decision', payload: { kind: 'permission', summary: 'Run the checks?',
      options: [{ optionId: 'native-choice', label: 'Proceed', kind: 'allowOnce' }] },
  }] }, turn);
  assert.equal(offers[0].input.options[0].id, 'native-choice');
  update({ goal: { status: 'verifying' }, control: running(
    { kind: 'goalVerifier', foregroundExecutionId: 'unrelated' },
    { kind: 'goalVerifier', foregroundExecutionId: 'loop' }) }, { ...turn, state: 'completedSuccess' });
  cancel.abort();
  assert.equal(offers[0].input.signal.aborted, true);
  offers[0].resolve('native-choice');
  await setImmediate();
  assert.deepEqual(commands.map(c => c.type), ['sendGoalCommand', 'stop']);
  assert.deepEqual(commands[1].payload, { expectedForegroundExecutionId: 'loop' });
  update({ control: { phase: 'completedInterrupted', activeWorks: [] }, goal: { status: 'paused' } });
  assert.deepEqual(await result, { stopReason: 'cancelled' });
});

test('read-only history cannot activate a command, even when the command would be known', limit, async t => {
  const { driver, calls } = await open(t, { open: { readOnly: true, replay: true } });
  const before = calls.length;
  await assert.rejects(driver.prompt(invocation('goal', 'Do work')), { code: 'unsupported_capability' });
  assert.equal(calls.length, before);
});
