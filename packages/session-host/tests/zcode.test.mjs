import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { TurnWindow } from '@rovewire-labs/common/live-window';
import { Interactions } from '../interactions.mjs';
import { connect } from '../zcode.mjs';
import { configuration, configCommand, emitRows, interactionCommand, fileDiff, historyOf } from '../zcode-projection.mjs';
import { Subscription, TopicFrames, ZCodeRpc } from '../zcode-rpc.mjs';
import { zcodeLoopbackConfig } from './zcode-loopback.mjs';

const peer = fileURLToPath(new URL('./zcode-fixture.mjs', import.meta.url));
const limit = { timeout: 15000 };

async function driver(t, scenario, options = {}) {
  const events = [];
  const instance = await connect({
    agent: 'zcode', command: process.execPath, args: [peer, scenario, 'app-server', '--stdio'],
    cwd: process.cwd(), env: {}, onEvent: update => events.push(update),
    request: () => assert.fail('unexpected user interaction'), ...options,
  });
  t.after(() => instance.close());
  return { instance, events };
}

// Keep the normal stdio handshake. After open, separate command ACKs from
// the conversation frames so the test can order them around user replies.
async function controlledTurn(t, { mockTime = false } = {}) {
  const offers = [], commands = [];
  const refresh = Subscription.prototype.refresh;
  let feed;
  t.mock.method(Subscription.prototype, 'refresh', function () {
    if (this === feed) return Promise.resolve();
    if (this.params.topic.startsWith('conversation/')) feed = this;
    return refresh.call(this);
  });
  const { instance } = await driver(t, 'pending', {
    request(input) {
      const { promise, resolve } = Promise.withResolvers();
      offers.push({ input, resolve });
      return promise;
    },
  });
  const { id } = await instance.open();
  t.mock.method(feed.rpc, 'call', async (method, envelope) => {
    assert.equal(method, 'v4/command');
    commands.push(envelope);
    return { commandId: envelope.commandId, status: 'accepted', revisionAtDecision: 1,
      result: envelope.type === 'sendText' ? { type: 'inputAccepted', delivery: 'startNow' } : {} };
  });
  if (mockTime) t.mock.timers.enable({ apis: ['setTimeout'] });
  const controller = new AbortController();
  const result = instance.prompt({ text: 'Go', signal: controller.signal });
  await setImmediate();
  assert.equal(commands[0].type, 'sendText');
  const work = { kind: 'primaryTurn', sourceCommandId: commands[0].commandId, foregroundExecutionId: 'our-exec' };
  const update = (...patches) => feed.apply({ deltas: patches.map(patch => ({ op: 'state.updated', patch })) });
  const snapshot = pendingInteractions => feed.apply({ snapshot: {
    sessionId: id, revision: 2, logEpoch: 'log', config: { mode: 'build' },
    control: { phase: 'running', activeWorks: [work] }, rows: { window: [], totalCount: 0 }, pendingInteractions,
  } });
  return { controller, result, commands, offers, work, update, snapshot, exited: instance.exited };
}

test('list and resume a native workspace, retrieving earlier rows without emitting them live', limit, async t => {
  const { instance, events } = await driver(t, 'history');
  assert.equal(instance.capabilities.readOnlyReplay, true);
  assert.deepEqual(await instance.list({all:true}), { partial:true, items:[
    { id:'sess_old', title:'Older session', cwd:process.cwd(), updatedAt:1234 },
  ] });
  assert.deepEqual(await instance.list(), { items: [
    { id: 'sess_old', title: 'Older session', cwd: process.cwd(), updatedAt: 1234 },
  ] });
  const opened = await instance.open({ id: 'sess_old', replay: true });
  assert.deepEqual(opened.history, [
    { role: 'user', text: 'Previous' }, { role: 'assistant', text: 'Hello' },
  ]);
  assert.deepEqual(events, []);
  await assert.rejects(instance.open(), { code: 'invalid_request' });
});

test('explicit read binding cannot issue commands or answer old interactions', limit, async t => {
  const { instance } = await driver(t, 'history');
  const opened = await instance.open({ id: 'sess_old', replay: true, readOnly: true });
  assert.equal(opened.history.length, 2);
  assert.equal(Object.hasOwn(opened.config, 'imageInput'), false);
  await assert.rejects(instance.prompt({ text: 'Never send' }), { code: 'unsupported_capability' });
  await assert.rejects(instance.select('permission', 'build'), { code: 'unsupported_capability' });
  await assert.rejects(instance.rename('Project notes'), { code: 'unsupported_capability' });
});

test('a history-first read verifies workspace membership before subscribing', limit, async t => {
  const { instance } = await driver(t, 'foreign');
  await assert.rejects(instance.open({ id: 'sess_old', replay: true }), { code: 'history_unavailable' });
});

test('hosts without read-only paging do not claim safe import', limit, async t => {
  const { instance } = await driver(t, 'controls');
  assert.equal(instance.capabilities.readOnlyReplay, false);
  await assert.rejects(instance.open({ id: 'sess_old', replay: true, readOnly: true }),
    { code: 'unsupported_capability' });
});

test('fork uses the stable assistant target and binds only the returned child', limit, async t => {
  const { instance } = await driver(t, 'fork');
  const opened = await instance.open({ id: 'sess_old', fork: true, replay: true });
  assert.equal(opened.id, 'sess_child');
  assert.equal(opened.history.at(-1).text, 'Hello');
  assert.equal((await instance.prompt({ text: 'Continue' })).stopReason, 'end_turn');
});

test('expiry during a parent read blocks the fork before dispatch', limit, async t => {
  const { instance } = await driver(t, 'fork');
  const controller = new AbortController();
  const refresh = Subscription.prototype.refresh;
  t.mock.method(Subscription.prototype, 'refresh', async function () {
    const result = await refresh.call(this);
    if (this.params.topic.startsWith('conversation/')) controller.abort();
    return result;
  });
  let writes = 0;
  await assert.rejects(instance.open({id:'sess_old', fork:true, replay:true,
    signal:controller.signal, onDispatch:() => writes++}), {code:'cancelled'});
  assert.equal(writes,0);
});

test('a lost child snapshot after a fork ACK cannot report no effect', limit, async t => {
  const { instance } = await driver(t, 'fork');
  const refresh = Subscription.prototype.refresh;
  t.mock.method(Subscription.prototype, 'refresh', function () {
    if (this.params.topic.startsWith('conversation/sess_child')) throw new Error('missing child');
    return refresh.call(this);
  });
  let writes = 0;
  await assert.rejects(instance.open({id:'sess_old', fork:true, replay:true,
    onDispatch:() => writes++}), {code:'outcome_unknown'});
  assert.equal(writes,1);
});

test('rename confirms an early custom title and ignores stale, generated and duplicate updates', limit, async t => {
  const { instance, events } = await driver(t, 'rename');
  assert.equal(instance.capabilities.rename, true);
  await instance.list();
  await instance.open({ id: 'sess_old' });
  assert.equal(await instance.rename('Project notes'), 'Project notes');
  assert.deepEqual(events, [{ type: 'title', title: 'Project notes' }]);
  assert.equal((await instance.list()).items[0].title, 'Project notes');
  await instance.prompt({ text: 'Continue' });
  assert.deepEqual(events.filter(e => e.type === 'title').map(e => e.title), ['Project notes', 'External edit']);
});

test('rename reobserves the stored title when the ACK precedes publication', limit, async t => {
  const { instance, events } = await driver(t, 'rename-resync');
  await instance.open();
  assert.equal(await instance.rename('Project notes'), 'Project notes');
  assert.deepEqual(events, [{ type: 'title', title: 'Project notes' }]);
});

for (const scenario of ['rename-unconfirmed', 'rename-generated', 'rename-bad-ack', 'rename-behind']) {
  test(scenario + ' cannot commit a local title', limit, async t => {
    const { instance, events } = await driver(t, scenario);
    await instance.open();
    await assert.rejects(instance.rename('Project notes'), { code: 'outcome_unknown' });
    assert.deepEqual(events, []);
  });
}

test('select uses confirmed CAS projections and keeps planning independent of the access preset', limit, async t => {
  const { instance, events } = await driver(t, 'controls');
  const { config } = await instance.open();
  assert.deepEqual(config.permissions.map(v => v.id), ['build', 'guarded', 'yolo']);
  assert.equal(config.commands[0].id, 'compact');
  assert.equal((await instance.select('permission', 'yolo')).permission, 'yolo');
  const planning = await instance.select('mode', 'plan');
  assert.equal(planning.permission, 'yolo');
  assert.equal(planning.mode, 'plan');
  assert.equal((await instance.select('mode', 'yolo')).mode, 'yolo');
  assert.equal((await instance.select('model', 'other/org/model')).model, 'other/org/model');
  assert.equal((await instance.select('reasoning', 'high')).reasoning, 'high');
  assert.equal(events.at(-1).config.reasoning, 'high');
  await assert.rejects(instance.select('model', 'missing'), { code: 'model_unavailable' });
});

for (const [scenario, code] of [['unconfirmed', 'outcome_unknown'], ['stale', 'stale_revision']]) {
  test('a ' + scenario + ' selection does not change the effective config', limit, async t => {
    const { instance, events } = await driver(t, scenario);
    await instance.open();
    await assert.rejects(instance.select('permission', 'guarded'), { code });
    assert.equal(events.length, 0);
  });
}

for (const requireModels of [false, true]) {
  test('a slow 0.18 picker only holds opens that need a model selection: ' + requireModels, limit, async t => {
    const {instance,events} = await driver(t,'catalog');
    const requested = Promise.withResolvers(), resume = Promise.withResolvers(), delivered = Promise.withResolvers();
    const call = ZCodeRpc.prototype.call;
    t.mock.method(ZCodeRpc.prototype,'call', async function (method, ...args) {
      if (method !== 'session/resume') return call.call(this,method,...args);
      requested.resolve();
      await resume.promise;
      const result = await call.call(this,method,...args);
      delivered.resolve();
      return result;
    });
    t.mock.timers.enable({apis:['setTimeout']});
    const opening = instance.open({requireModels});
    try {
      await requested.promise;
      t.mock.timers.tick(1000);
      const first = await Promise.race([opening,setImmediate()]);
      if (requireModels) assert.equal(first,undefined);
      else {
        assert.equal(first?.config.model,'local/test');
        assert.deepEqual(first.config.models.map(m => m.id),['local/test']);
      }
    } finally {
      t.mock.timers.reset();
      resume.resolve();
      await delivered.promise;
    }
    const opened = await opening;
    const config = requireModels ? opened.config : events.find(e => e.type === 'config')?.config;
    assert.equal(config?.imageInput,true);
    assert.equal(config?.models[1].id,'other/org/model');
    assert.equal((await instance.select('model','other/org/model')).model,'other/org/model');
  });
}

test('the 0.18 picker supplies image support for the confirmed provider and model', limit, async t => {
  const { instance, events } = await driver(t, 'catalog');
  const { config, history } = await instance.open({ replay: true });
  assert.equal(config.permission, 'build');
  assert.equal(config.imageInput, true);
  assert.equal(config.models[1].id, 'other/org/model');
  assert.equal(config.models[1].label, 'Other');
  assert.deepEqual(history, []);
  assert.doesNotMatch(JSON.stringify(config), /private provider|inputFormat|supportsImage/);
  const selected = await instance.select('model', 'other/org/model');
  assert.equal(selected.model, 'other/org/model');
  assert.equal(selected.reasoning, 'high');
  assert.equal(selected.imageInput, false);
  assert.deepEqual(events.at(-1), { type: 'config', config: selected });
  assert.equal((await instance.select('model', 'local/test')).imageInput, true);
});

test('resume and native model changes refresh image input even for identical model names', limit, async t => {
  const { instance, events } = await driver(t, 'catalog');
  const { config } = await instance.open({ id: 'sess_old' });
  assert.equal(config.model, 'other/org/model');
  assert.equal(config.imageInput, false);
  await instance.prompt({ text: 'Continue' });
  const changes = events.filter(e => e.type === 'config').map(e => e.config);
  assert.deepEqual(changes.map(c => [c.model, c.imageInput]), [
    ['local/test', true], ['other/test', false], ['unlisted/test', undefined],
  ]);
  assert.equal(Object.hasOwn(changes.at(-1), 'imageInput'), false);
});

test('current-only updates refresh image support without replacing the picker or v4 selection', limit, async t => {
  const { instance, events } = await driver(t, 'image-updates');
  const { config } = await instance.open();
  // A newer settings notification arrived before the picker snapshot.
  assert.equal(config.imageInput, false);
  assert.equal(config.models.length, 3);
  assert.deepEqual(events, []);
  await instance.prompt({ text: 'Continue' });
  const changes = events.filter(e => e.type === 'config').map(e => e.config);
  assert.deepEqual(changes.map(c => c.imageInput), [true, undefined, false, undefined]);
  assert.equal(Object.hasOwn(changes[1], 'imageInput'), false);
  assert.equal(Object.hasOwn(changes[3], 'imageInput'), false);
  for (const change of changes) {
    assert.equal(change.model, 'local/test');
    assert.equal(change.permission, 'build');
    assert.deepEqual(change.models, config.models);
  }
  const selected = await instance.select('model', 'other/org/model');
  assert.equal(selected.reasoning, 'high');
  assert.equal(selected.imageInput, false);
});

test('workspace model metadata must supply a literal boolean for the active model', () => {
  const state = { provider: 'other', model: 'org/model', mode: 'build' };
  const entry = { value: 'other/org/model', name: 'Model', modelProviderId: 'other' };
  const project = option => configuration(state, {
    configOptions: [{ id: 'model', options: [option] }], slashCommands: [],
  });
  for (const supportsImage of [true, false]) {
    const properties = { inputFormat: { supportsImage } };
    assert.equal(project({ ...entry, properties }).imageInput, supportsImage);
    assert.equal(Object.hasOwn(project({ ...entry, properties, modelProviderId: 'other/org' }), 'imageInput'), false);
  }
  for (const supportsImage of [undefined, null, 'false', 0, 1]) {
    const config = project({ ...entry, properties: { inputFormat: { supportsImage } } });
    assert.equal(Object.hasOwn(config, 'imageInput'), false);
  }
});

test('0.18 mode-only catalogs retain observed model, effort and edit mode', () => {
  const config = configuration({
    provider: 'provider', model: 'org/name', thoughtLevels: ['low', 'high'], thought: 'high',
    mode: 'edit', planEnabled: false,
  }, {
    configOptions: [{ id: 'mode', options: [{ value: 'build', name: 'Ask before changes' }] }],
    slashCommands: [],
  });
  assert.equal(config.models[0].id, 'provider/org/name');
  assert.equal(config.permission, 'edit');
  assert.deepEqual(config.permissions.map(v => v.id), ['build']);
  assert.deepEqual(config.reasoningOptions.map(v => v.id), ['low', 'high']);
});

test('an effective preset absent from the catalog cannot be selected via permission or plan exit', () => {
  const config = configuration({ mode: 'edit', planEnabled: true }, {
    configOptions: [{ id: 'mode', options: [
      { value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' },
    ] }], slashCommands: [],
  });
  assert.equal(config.permission, 'edit');
  assert.equal(config.mode, 'plan');
  assert.deepEqual(config.permissions.map(v => v.id), ['build']);
  assert.deepEqual(config.modes.map(v => v.id), ['plan']);
  for (const kind of ['permission', 'mode']) {
    assert.throws(() => configCommand(config, kind, 'edit'), { code: 'unsupported_capability' });
  }
});

test('terminal projection may precede sendText ACK, including cumulative text, plan and usage', limit, async t => {
  const { instance, events } = await driver(t, 'early');
  await instance.open();
  assert.deepEqual(await instance.prompt({ text: 'Go' }), { stopReason: 'end_turn' });
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.text), ['A', 'B', 'C']);
  assert.equal(events.find(e => e.type === 'reasoning').text, 'Thinking');
  assert.deepEqual(events.find(e => e.type === 'plan').items, [{ text: 'Write', state: 'in_progress' }]);
  assert.deepEqual(events.find(e => e.type === 'usage'), { type: 'usage', used: 82, total: 200 });
});

test('a length continuation keeps the row cursor when the transcript ID changes', limit, async t => {
  const { instance, events } = await driver(t, 'continuation');
  await instance.open();
  assert.deepEqual(await instance.prompt({ text: 'Continue' }), { stopReason: 'end_turn' });
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.text), ['上半段', '下半段', '结尾']);
});

test('reasoning parts with one message ID remain distinct across snapshots', () => {
  const turn = { id: 't', sent: new Map() }, events = [];
  const first = { kind: 'reasoning', turnId: 't', entityId: 'response', assistantResponseId: 'response',
    rowId: 1, text: 'First', state: 'complete' };
  const second = { ...first, rowId: 2, text: 'Second' };
  const emit = event => events.push(event);
  emitRows(turn, [first, second], emit);
  emitRows(turn, structuredClone([first, second]), emit);
  assert.deepEqual(events.map(e => e.text), ['First', 'Second']);
});

test('gap recovery joins checksummed UTF-8 fragments, ignores duplicates and emits only the missing suffix', limit, async t => {
  const { instance, events } = await driver(t, 'gap');
  await instance.open();
  await instance.prompt({ text: 'Go' });
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.text), ['你', '好']);
});

test('a terminal recovery snapshot with an evicted turn header is backfilled in order', limit, async t => {
  const { instance, events } = await driver(t, 'lost-tail');
  await instance.open();
  await instance.prompt({ text: 'Go' });
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.text), ['你', '好', '!']);
});

test('invalid fragments cannot inject an unverified frame', () => {
  const decoder = new TopicFrames(assert.fail);
  try {
    assert.throws(() => decoder.decode({
      wireVersion: 3, kind: 'fragment', logicalFrameId: 'a', logicalFrameOrdinal: 1,
      fragmentIndex: 0, fragmentCount: 1, logicalBytes: 2, dataBase64: 'e30=',
      checksum: { algorithm: 'crc32', value: '00000000' },
    }), { code: 'invalid_response' });
  } finally { decoder.clear(); }
});

test('the v4 broker owns repeated legacy requests, option IDs, multiple questions and tools', limit, async t => {
  const offers = [];
  const { instance, events } = await driver(t, 'interactions', {
    request: async input => {
      offers.push(input);
      return input.kind === 'approval' ? 'custom-project' : { answers: [['x', 'y'], ['ok']] };
    },
  });
  await instance.open();
  await instance.prompt({ text: 'Edit' });
  assert.equal(offers.length, 2);
  assert.deepEqual(offers[0].options.map(v => v.id), ['allowOnce', 'custom-project', 'deny', 'fullAccess']);
  assert.deepEqual(offers[0].options.map(v => v.kind), ['allow_once', 'allow_always', 'reject_once', 'custom']);
  assert.equal(offers[1].questions[0].multiple, true);
  assert.equal(offers[1].questions[0].options[0].id, 'x');
  assert.deepEqual(events.filter(e => e.type === 'tool').map(v => v.status), ['pending', 'running', 'completed']);
  assert.deepEqual(events.find(e => e.type === 'diff'), {
    type: 'diff', path: 'a.txt', oldText: 'before\n', newText: 'after\n',
  });
});

test('custom and unknown permission actions are literal choices, never generic rejections', async () => {
  const options = [
    { optionId: 'workflowRefine', kind: 'custom', label: 'Refine' },
    { optionId: 'rejectAlways', kind: 'custom', label: 'Custom action' },
    { optionId: 'other-project', kind: 'futureKind', label: 'Project action' },
    { optionId: 'deny', kind: 'deny', label: 'Deny' },
  ];
  const command = await interactionCommand({ interactionId: 'p', payload: {
    kind: 'permission', summary: 'Choose', options,
  } }, async input => {
    assert.deepEqual(input.options.map(v => v.kind), ['custom', 'custom', 'custom', 'reject_once']);
    assert.deepEqual(input.options.map(v => v.id), options.map(v => v.optionId));
    return 'other-project';
  });
  assert.deepEqual(command.payload.answer, { optionId: 'other-project' });
});

test('a tool cancelled by ZCode stays cancelled across repeated projections', () => {
  const turn = { id: 't', sent: new Map() }, events = [];
  const row = { kind: 'toolCall', turnId: 't', rowId: 1, toolCallId: 'call', toolName: 'Edit',
    inputText: '{}', status: 'running' };
  const emit = event => events.push(event);
  emitRows(turn, [row], emit);
  row.status = 'cancelled';
  emitRows(turn, [row], emit);
  emitRows(turn, [{ ...row }], emit);
  assert.deepEqual(events.map(v => v.status), ['running', 'cancelled']);
});

test('pending interaction revisions withdraw only stale cards and ignore their late replies', limit, async t => {
  const { update, work, offers, commands, result } = await controlledTurn(t);
  const question = prompt => ({ interactionId: 'q', kind: 'userInput',
    payload: { kind: 'userInput', prompt, freeText: true } });
  const other = { ...question('Independent?'), interactionId: 'other' };
  const pending = (...items) => ({ pendingInteractions: items });
  update({ control: { phase: 'running', activeWorks: [work] } }, pending(question('Old?'), other));
  update(pending(question('Old?'), structuredClone(other)));
  assert.equal(offers.length, 2);
  const [old, independent] = offers;
  assert.ok(old.input.signal instanceof AbortSignal);
  assert.notEqual(old.input.signal, independent.input.signal);

  // A response already queued when the question changes is stale too.
  old.resolve({ answers: [['old']] });
  update(pending(question('New?'), other));
  assert.equal(old.input.signal.aborted, true);
  assert.equal(independent.input.signal.aborted, false);
  assert.equal(offers[2].input.questions[0].label, 'New?');
  // The shared layer returns null for a withdrawal. Even identical content
  // can belong to a fresh card if its ID disappeared within this frame.
  offers[2].input.signal.addEventListener('abort', () => offers[2].resolve(null), { once: true });
  update(pending(other), pending(question('New?'), other));
  assert.equal(offers[2].input.signal.aborted, true);
  assert.equal(offers.length, 4);
  assert.equal(offers[3].input.signal.aborted, false);
  await setImmediate();
  assert.deepEqual(commands.map(v => v.type), ['sendText']);
  offers[3].resolve({ answers: [['current']] });
  await setImmediate();
  update(pending(question('New?'), other));
  assert.equal(offers.length, 4);
  assert.deepEqual(commands.map(v => v.type), ['sendText', 'resolveInteraction']);
  assert.deepEqual(commands[1].payload, { interactionId: 'q',
    answer: { action: 'accept', content: { answers: { 'New?': 'current' } } } });

  update({ control: { phase: 'completedSuccess', activeWorks: [] } });
  assert.equal((await result).stopReason, 'end_turn');
  assert.equal(independent.input.signal.aborted, true);
  independent.resolve(null);
  await setImmediate();
  assert.equal(commands.length, 2);
});

test('a recovery snapshot can withdraw a follow-up question without cancelling the native interaction', limit, async t => {
  const { snapshot, update, offers, commands, result } = await controlledTurn(t);
  const approval = { interactionId: 'workflow', payload: { kind: 'permission', summary: 'Plan',
    options: [{ optionId: 'workflowRefine', kind: 'custom', label: 'Refine' }] } };
  snapshot([approval]);
  offers[0].resolve('workflowRefine');
  await setImmediate();
  assert.equal(offers[1].input.kind, 'question');
  snapshot([]);
  assert.equal(offers[1].input.signal.aborted, true);
  snapshot([structuredClone(approval)]);
  offers[1].resolve(null);
  await setImmediate();
  assert.equal(offers.length, 3);
  assert.equal(offers[2].input.signal.aborted, false);
  assert.deepEqual(commands.map(v => v.type), ['sendText']);
  offers[2].resolve(null);
  await setImmediate();
  assert.deepEqual(commands[1].payload, { interactionId: 'workflow', answer: { action: 'cancel' } });
  update({ control: { phase: 'completedSuccess', activeWorks: [] }, pendingInteractions: [] });
  assert.equal((await result).stopReason, 'end_turn');
});

test('an explicit cancellation grants nothing, while an advertised full-access ID is sent literally', async () => {
  const item = { interactionId: 'approval', payload: { kind: 'permission', summary: 'Allow?',
    detail: { password: 'sensitive detail' },
    options: [{ optionId: 'allowOnce', kind: 'allowOnce', label: 'Once' }],
    fullAccessOption: { optionId: 'fullAccess', kind: 'custom', label: 'Full access' },
  } };
  const declined = await interactionCommand(item, async input => {
    assert.match(input.description, /Full access/);
    assert.doesNotMatch(input.description, /password|sensitive detail/);
    return null;
  });
  assert.deepEqual(declined.payload.answer, { action: 'cancel' });
  const full = await interactionCommand(item, async () => 'fullAccess');
  assert.deepEqual(full.payload.answer, { optionId: 'fullAccess' });
  await assert.rejects(interactionCommand(item, async () => 'invalid'), { code: 'invalid_response' });
  assert.deepEqual((await interactionCommand({ interactionId: 'q',
    payload: { kind: 'userInput', prompt: 'Text?', freeText: true } }, async () => null)).payload.answer,
  { action: 'cancel' });
});

// Exercise the actual card and reply parser between a V4 pending interaction
// and the resolveInteraction command, including optional and reordered fields.
function nativeCard(payload) {
  const pending = new Interactions(new TurnWindow('attempt', 'turn'), () => {});
  const item = { interactionId: 'native', kind: payload.kind, anchorRowId: 11, createdAt: 1234, payload };
  const command = interactionCommand(item, input => pending.offer(input));
  const [card] = pending.cards;
  const respond = answer => {
    pending.prepare({
      body: { interaction_id: card.interaction_id, revision: card.revision, answer },
      if_match: { interaction_revision: card.revision },
    })();
    return command;
  };
  return { card, respond };
}

test('ExitPlanMode shows the plan and sends approval or feedback independently of the event reason', async () => {
  const prompt = 'ExitPlanMode changes session mode after user plan approval';
  const plan = '## Migration\n\n1. 备份数据\n2. Verify the import.';
  const payload = {
    kind: 'userInput', prompt, freeText: true, toolCallId: 'plan-1', toolName: 'ExitPlanMode',
    input: { plan }, schema: { interaction: 'plan_approval', toolName: 'ExitPlanMode' },
    questions: [{ header: 'Plan', question: prompt, options: [
      { value: 'approve', label: 'Approve', description: 'Exit plan mode and start implementation.' },
    ] }],
  };
  for (const value of ['approve', '  Keep the old files.\nWait for review.  ']) {
    const { card, respond } = nativeCard(payload);
    assert.ok(card.prompt.includes(plan));
    assert.match(card.prompt, /Exit plan mode and start implementation/);
    assert.equal(card.questions[0].text, prompt);
    assert.deepEqual(card.questions[0].options, [{ id: 'approve', label: 'Approve' }]);
    const choice = value === 'approve' ? { selected_ids: [value] } : { selected_ids: [], custom: value };
    assert.deepEqual(await respond({ answers: [{ id: 'answer_0', ...choice }] }), {
      type: 'resolveInteraction',
      payload: { interactionId: 'native', answer: { action: 'accept', content: { answer_0: value } } },
    });
  }
  const { respond } = nativeCard(payload);
  assert.deepEqual((await respond({ decision: 'cancel' })).payload.answer, { action: 'cancel' });
});

test('modeSwitch exposes only advertised mode grants and keeps them out of one-time shortcuts', async () => {
  const once = { optionId: 'allowOnce', label: 'Allow once', kind: 'allowOnce', response: { decision: 'allow' } };
  const deny = { optionId: 'deny', label: 'Deny', kind: 'deny', response: { decision: 'deny' } };
  const permission = { kind: 'permission', toolCallId: 'edit-1', toolName: 'Edit',
    summary: 'Edit a.txt?', detail: { path: 'a.txt' }, freeText: true, options: [once, deny] };
  const choose = { ...permission, modeSwitch: 'choose',
    options: [once, { optionId: 'allowAlways', label: 'Always allow in this project', kind: 'allowAlways' }, deny],
    fullAccessOption: { optionId: 'fullAccess', label: 'Full access', kind: 'custom',
      response: { decision: 'deny', reason: 'Full access requires V4 approval' } },
  };
  for (const id of ['allowAndSwitchGuarded', 'fullAccess', 'allowAlways']) {
    const { card, respond } = nativeCard(choose);
    assert.deepEqual(card.choices.map(o => o.id),
      ['allowOnce', 'allowAlways', 'deny', 'allowAndSwitchGuarded', 'fullAccess']);
    assert.equal(card.choices[1].label, 'Always allow in this project');
    assert.deepEqual(card.available_decisions, ['allow_once', 'decline', 'cancel']);
    assert.match(card.prompt, /a\.txt/);
    assert.match(card.prompt, /Autonomous mode/);
    assert.match(card.prompt, /Full access/);
    assert.match(card.prompt, /queued inputs/);
    assert.deepEqual((await respond({ value: id })).payload.answer, { optionId: id });
  }
  const fullOnly = { ...permission, modeSwitch: 'fullAccessOnly' };
  const { card, respond } = nativeCard(fullOnly);
  assert.deepEqual(card.choices.map(v => v.id), ['allowOnce', 'deny', 'fullAccess']);
  assert.throws(() => respond({ value: 'allowAndSwitchGuarded' }), { message: 'unsupported_semantics' });
  assert.deepEqual((await respond({ value: 'fullAccess' })).payload.answer, { optionId: 'fullAccess' });
  const plain = nativeCard(permission);
  assert.deepEqual(plain.card.choices.map(v => v.id), ['allowOnce', 'deny']);
  assert.deepEqual((await plain.respond({ decision: 'allow_once' })).payload.answer, { optionId: 'allowOnce' });
  const guarded = { optionId: 'allowAndSwitchGuarded', label: 'Allow and switch to Autonomous mode', kind: 'custom' };
  const expanded = nativeCard({ ...choose, options: [...choose.options, guarded, choose.fullAccessOption] });
  assert.deepEqual(expanded.card.choices.filter(v => v.id === guarded.optionId),
    [{ id: guarded.optionId, label: guarded.label }]);
  assert.equal(expanded.card.choices.filter(v => v.id === 'fullAccess').length, 1);
  assert.deepEqual((await expanded.respond({ decision: 'cancel' })).payload.answer, { action: 'cancel' });
});

test('MCP elicitation keeps field positions, native values and omitted fields with duplicate descriptions', async () => {
  const requestedSchema = { type: 'object', required: ['from', 'to', 'overwrite'], properties: {
    from: { type: 'string', title: 'Source', description: 'Location' },
    note: { type: 'string', description: 'Optional note' },
    to: { type: 'string', title: 'Destination', description: 'Location', enum: ['a/1', 'a/2'], enumNames: ['A', 'B'] },
    overwrite: { type: 'boolean', description: 'Overwrite?' },
    suffix: { type: 'string', description: 'Suffix' },
  } };
  const prompt = 'Copy settings', serverName = 'local';
  const entry = [{ value: '__zcode_free_text__', label: 'Type your answer' }];
  const payload = {
    kind: 'userInput', prompt, toolName: 'McpElicitation', toolCallId: 'copy-1', freeText: true,
    input: { message: prompt, serverName, requestedSchema },
    schema: { interaction: 'mcp_elicitation', serverName, requestedSchema },
    questions: [
      { header: 'Source', question: 'Location', options: entry },
      { header: 'note', question: 'Optional note', options: entry },
      { header: 'Destination', question: 'Location', options: [{ value: 'a/1', label: 'A' }, { value: 'a/2', label: 'B' }] },
      { header: 'overwrite', question: 'Overwrite?', options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] },
      { header: 'suffix', question: 'Suffix', options: entry },
    ],
  };
  const { card, respond } = nativeCard(payload);
  assert.equal(card.questions[0].text, 'Source\nLocation');
  assert.equal(card.questions[2].text, 'Destination\nLocation');
  assert.deepEqual(card.questions[0].options, []);
  assert.equal(card.questions[0].allow_custom, true);
  assert.deepEqual(card.questions[2].options[1], { id: 'a/2', label: 'B' });
  assert.deepEqual(card.available_decisions, ['decline', 'cancel']);
  const answers = [
    { id: 'answer_4', selected_ids: [], custom: '' },
    { id: 'answer_3', selected_ids: ['false'] },
    { id: 'answer_2', selected_ids: ['a/2'] },
  ];
  assert.throws(() => respond({ answers }), { message: 'unsupported_semantics' });
  answers.push({ id: 'answer_0', selected_ids: [], custom: '  输入  ' });
  assert.deepEqual((await respond({ answers })).payload.answer, {
    action: 'accept', content: { answer_0: '  输入  ', answer_2: 'a/2', answer_3: 'false', answer_4: '' },
  });
  for (const decision of ['cancel', 'decline']) {
    const reply = await nativeCard(payload).respond({ decision });
    assert.deepEqual(reply.payload.answer, { action: decision });
  }
});

test('image content is uploaded with its digest, then sent by reference only', limit, async t => {
  const { instance } = await driver(t, 'image');
  await instance.open();
  const data = Buffer.alloc(512 * 1024 + 1, 9).toString('base64');
  assert.equal((await instance.prompt({ text: 'Image', images: [{ mimeType: 'image/png', data }] })).stopReason, 'end_turn');
});

test('strictly correlated stop interrupts the active native execution', limit, async t => {
  const controller = new AbortController();
  const { instance } = await driver(t, 'cancel', {
    onEvent: event => { if (event.type === 'reasoning') controller.abort(); },
  });
  await instance.open();
  const result = await instance.prompt({ text: 'Go', signal: controller.signal });
  assert.equal(result.stopReason, 'cancelled');
  await assert.rejects(instance.prompt({ text: 'Later', signal: controller.signal }), { code: 'cancelled' });
});

test('post-ACK cancellation waits for the matching execution and stops it exactly once', limit, async t => {
  const { controller, commands, update, work, result } = await controlledTurn(t);
  const running = (...activeWorks) => update({ control: { phase: 'running', activeWorks } });
  const unrelated = { ...work, sourceCommandId: 'other', foregroundExecutionId: 'other-exec' };
  controller.abort();
  running(unrelated);
  running(unrelated, { ...work, foregroundExecutionId: undefined });
  running({ ...work, foregroundExecutionId: ' ' });
  assert.deepEqual(commands.map(v => v.type), ['sendText']);
  running(unrelated, work);
  running(work);
  await setImmediate();
  assert.deepEqual(commands.map(v => v.type), ['sendText', 'stop']);
  assert.deepEqual(commands[1].payload, { expectedForegroundExecutionId: 'our-exec' });
  update({ control: { phase: 'completedInterrupted', activeWorks: [] } });
  assert.equal((await result).stopReason, 'cancelled');
});

test('missing execution evidence times out without stopping another command', limit, async t => {
  const { controller, commands, update, work, result, exited } = await controlledTurn(t, { mockTime: true });
  const rejected = assert.rejects(result, { code: 'outcome_unknown' });
  controller.abort();
  t.mock.timers.tick(10000);
  update({ control: { phase: 'running', activeWorks: [
    { ...work, sourceCommandId: 'other' }, { ...work, foregroundExecutionId: '' },
  ] } });
  t.mock.timers.tick(5000);
  await rejected;
  assert.deepEqual(commands.map(v => v.type), ['sendText']);
  await exited;
  t.mock.timers.reset();
});

test('turn cancellation withdraws unanswered approvals without sending an interaction decision', limit, async t => {
  const { controller, commands, offers, update, work, result } = await controlledTurn(t);
  update({ control: { phase: 'running', activeWorks: [work] }, pendingInteractions: [{
    interactionId: 'approval', payload: { kind: 'permission', summary: 'Edit?',
      options: [{ optionId: 'once', kind: 'allowOnce', label: 'Allow once' }] },
  }] });
  controller.abort();
  assert.equal(offers[0].input.signal.aborted, true);
  offers[0].resolve('once');
  await setImmediate();
  assert.deepEqual(commands.map(v => v.type), ['sendText', 'stop']);
  update({ control: { phase: 'completedInterrupted', activeWorks: [] } });
  assert.equal((await result).stopReason, 'cancelled');
});

test('a guided input is confirmed from the matching projected user row', limit, async t => {
  const running = Promise.withResolvers();
  const { instance } = await driver(t, 'steer', {
    onEvent: event => { if (event.type === 'reasoning') running.resolve(); },
  });
  await instance.open();
  const result = instance.prompt({ text: 'Go' });
  await running.promise;
  const guide = await instance.steer('Also check this');
  assert.match(guide.commandId,/^[a-f0-9-]{36}$/);
  assert.equal((await result).stopReason, 'end_turn');
});

for (const [scenario, code] of [
  ['error', 'authentication_required'], ['rejected', 'model_unavailable'], ['exit', 'outcome_unknown'],
]) {
  test('sanitize native failure on ' + scenario, limit, async t => {
    const { instance } = await driver(t, scenario);
    await instance.open();
    await assert.rejects(instance.prompt({ text: 'Go' }), error => {
      assert.equal(error.code, code);
      assert.equal(error.message, code);
      assert.doesNotMatch(JSON.stringify(error), /private provider/);
      return true;
    });
  });
}

test('lifetime abort closes the process and rejects an unfinished prompt', limit, async t => {
  const controller = new AbortController();
  const { instance } = await driver(t, 'pending', {
    signal: controller.signal, onEvent: event => { if (event.type === 'reasoning') controller.abort(); },
  });
  await instance.open();
  await assert.rejects(instance.prompt({ text: 'Go' }), { code: 'cancelled' });
  await instance.exited;
  await instance.close();
});

test('a discontinuous patch is never reported as a complete version of a file', () => {
  assert.equal(fileDiff('path', [{ oldStart: 10, newStart: 10, oldLines: 1, newLines: 1,
    lines: ['-before', '+after'] }]), undefined);
});

test('loopback config targets only the supplied isolated provider', () => {
  const provider = { openAIBaseURL: 'http://127.0.0.1:1234/v1', model: 'sample', apiKey: 'test-only' };
  const { config } = zcodeLoopbackConfig(provider, 'rovewire-other');
  const [rule] = config.providerConfigRules.providerRules;
  assert.equal(rule.config.api.baseUrl, provider.openAIBaseURL);
  assert.equal(rule.config.api.type, 'openai-chat-completions');
  assert.deepEqual(rule.config.personalModelIds, ['sample', 'rovewire-other']);
  assert.equal(rule.providerId, 'test');
  assert.deepEqual(config.modelConfigRules, {
    providerModelRules: ['sample', 'rovewire-other'].map(modelId => ({
      providerId: 'test', modelId, config: { properties: { inputFormat: { supportsImage: true } } },
    })),
    manualProviderModelRules: [],
  });
  assert.equal(zcodeLoopbackConfig(provider, provider.model).config.modelConfigRules.providerModelRules.length, 1);
  assert.deepEqual(config.defaultModelSelection, { providerId: rule.providerId, modelId: provider.model,
    options: { reasoningLevel: 'enabled' } });
  assert.throws(() => zcodeLoopbackConfig({ ...provider, openAIBaseURL: 'https://example.org' }));
});

test('guide replay prefers direct identity and never marks ordinary inputs or synthetic messages', () => {
  const row = {kind:'userInput', origin:'realUser', guided:true, text:'again', rootSourceCommandId:'original'};
  const normal = {role:'user',text:'again'};
  assert.deepEqual(historyOf([
    row,{...row,sourceCommandId:'edited'}, {...row,guided:false},
    {...row,origin:'synthetic'}, {...row,rootSourceCommandId:undefined},
  ]),[{...normal,guide:'original'},{...normal,guide:'edited'},normal,normal]);
});

test('native picker availability survives ZCode model and plan projection', () => {
  const cfg = configuration({mode:'custom', provider:'local', model:'test',thoughtLevels:['high']}, {
    configOptions:[
      {id:'thought_level',options:[{value:'high',selectable:false}]},
      {id:'mode',options:[{value:'custom'},{value:'plan',selectable:false}]},
      {id:'model',options:[{value:'local/test'},{value:'local/offline',available:false}]},
    ], slashCommands:[],
  });
  assert.equal(cfg.modes[0].selectable,false);
  assert.equal(cfg.models[1].selectable,false);
  assert.equal(configCommand(cfg,'permission','custom').payload.mode,'custom');
  assert.throws(() => configCommand(cfg,'mode','plan'),{code:'unsupported_capability'});
  assert.throws(() => configCommand(cfg,'reasoning','high'),{code:'unsupported_capability'});
  assert.throws(() => configCommand(cfg,'model','local/offline'),{code:'model_unavailable'});
});
