// A strict stdio peer for the driver tests. No real hosts or network.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { crc32 } from 'node:zlib';

const scenario = process.argv[2];
const historyOnly = ['history', 'foreign', 'large-history'].includes(scenario);
const livePicker = ['catalog', 'image-updates'].includes(scenario);
const cwd = process.cwd();
const workspace = { workspacePath: cwd, workspaceKey: cwd };
const send = message => process.stdout.write(JSON.stringify(message) + '\r\n');
const reply = (id, result) => send({ id, result });
const feeds = new Map();
const commands = new Set();
const residentRow = rowId => ({kind:'assistantText',rowId,text:rowId+' '+'a'.repeat(8192)});
const history = [
  { kind: 'userInput', turnId: 'previous', rowId: 1, origin: 'realUser', text: 'Previous' },
  { kind: 'reasoning', turnId: 'previous', rowId: 2, text: 'hidden reasoning' },
  { kind: 'assistantText', turnId: 'previous', rowId: 3, text: 'Hello', state: 'complete',
    entityId: 'assistant-message', actions: { canFork: true } },
];
const catalog = {
  configOptions: [
    { id: 'mode', type: 'select', currentValue: 'build', options: [
      { value: 'build', name: 'Ask before changes' }, { value: 'guarded', name: 'Autonomous mode' },
      { value: 'plan', name: 'Plan mode' }, { value: 'yolo', name: 'Full access' },
    ] },
    { id: 'model', type: 'select', options: [
      { value: 'local/test', name: 'Test' }, { value: 'other/org/model', name: 'Another provider' },
    ] },
  ],
  slashCommands: [{ name: 'compact', description: 'Compact the conversation' }],
};
const baseConfig = { provider: 'local', model: 'test', thoughtLevels: ['low', 'high'], thought: 'low',
  mode: 'build', planEnabled: false, followupMode: 'queue' };
let sessionId, pendingCreate, state, channel, header, upload, connectionId;

function pickerModel(providerId, modelId, label, supportsImage) {
  return {
    ref: { providerId, modelId }, label,
    properties: {
      inputFormat: { supportsText: true, supportsImage, supportsVideo: false, supportsAudio: false, supportsPdf: false },
      outputFormat: { supportsText: true },
    },
  };
}

function modelUpdate(revision, supportsImage, extra = {}) {
  const current = pickerModel('local', 'test', 'Local', supportsImage);
  send({ method: 'state.updated', params: {
    type: 'state.updated', scope: 'session', sessionId, workspace, revision, reason: 'model_changed',
    patch: { mode: { current: 'yolo' }, model: { current: current.ref, available: [current] } },
    ...extra,
  } });
}

function wire(feed, payload, { from = feed.seq, seq = ++feed.seq, fragment = false } = {}) {
  const { topic, subscriptionId } = feed;
  const frame = { topic, subscriptionId, fromSeq: from, toSeq: seq, sentAt: Date.now(), payload };
  const shared = { wireVersion: 3, logicalFrameOrdinal: ++feed.ordinal,
    logicalFrameId: 'frame-' + feed.ordinal, deliveryKind: payload.kind === 'snapshot' ? 'initial' : 'online',
    topic, subscriptionId };
  const emit = part => send({ method: 'v4/conversation/frame', params: { ...shared, ...part } });
  if (!fragment) return emit({ kind: 'complete', frame });
  const data = Buffer.from(JSON.stringify(frame));
  const checksum = { algorithm: 'crc32', value: crc32(data).toString(16).padStart(8, '0') };
  const split = data.indexOf(Buffer.from('好')) + 1;
  assert.ok(split > 0);
  for (const [index, bytes] of [data.subarray(0, split), data.subarray(split)].entries()) {
    emit({ kind: 'fragment', logicalBytes: data.length, fragmentCount: 2, fragmentIndex: index,
      checksum, dataBase64: bytes.toString('base64') });
  }
}

function snapshot(feed, view, fragment = false) {
  wire(feed, { kind: 'snapshot', snapshot: { ...view, protocolVersion: 1, logEpoch: 'log', seq: feed.seq } },
    { from: 0, seq: feed.seq, fragment });
}

function deltas(...ops) {
  for (const op of ops) {
    if (op.op === 'state.updated') Object.assign(state, op.patch);
    if (op.op === 'row.appended') state.rows.window.push(op.row);
    if (op.op === 'row.upserted') {
      const index = state.rows.window.findIndex(r => r.rowId === op.row.rowId);
      state.rows.window[index] = op.row;
    }
    if (op.op === 'row.delta') state.rows.window.find(r => r.rowId === op.rowId).text += op.append;
  }
  state.rows.totalCount = state.rows.window.length;
  wire(channel, { kind: 'deltas', deltas: ops });
}

const append = row => ({ op: 'row.appended', row });
const upsert = row => ({ op: 'row.upserted', row });
const patch = fields => ({ op: 'state.updated', patch: { ...fields, revision: state.revision + 1 } });
const answer = text => ({ kind: 'assistantText', text, turnId: 'turn', rowId: 12, entityId: 'out' });
const call = { kind: 'toolCall', turnId: 'turn', rowId: 11, toolCallId: 'tool-1',
  toolName: 'Edit', status: 'pendingApproval', inputText: '{"path":"a.txt"}' };

function done(phase = 'completedSuccess') {
  deltas(upsert({ ...header, state: phase === 'error' ? 'failed' : phase }),
    patch({ control: { phase, activeWorks: [], lastError: phase === 'error'
      ? { code: 'credential_error', message: 'private provider diagnostic' } : null },
      pendingInteractions: [], inputRouting: { mode: 'startNow' } }));
}

function start(sourceCommandId) {
  if (scenario === 'image-updates') {
    modelUpdate(21, true, { sessionId: 'sess_unrelated' });
    modelUpdate(22, true, { workspace: { ...workspace, workspaceKey: 'elsewhere' } });
    modelUpdate(23, true, { scope: 'workspace' });
    modelUpdate(6, true);
    modelUpdate(4, false);
    modelUpdate(7, 'false');
    modelUpdate(8, false);
    modelUpdate(9, false);
    modelUpdate(10, true, { patch: { model: {
      current: { providerId: 'local', modelId: 'test' }, available: [],
    } } });
  }
  if (scenario === 'catalog') {
    // Native model changes can arrive independently of a local select command.
    deltas(patch({ config: { ...state.config, provider: 'local', model: 'test' } }));
    deltas(patch({ config: { ...state.config, provider: 'other', model: 'test' } }));
    deltas(patch({ config: { ...state.config, provider: 'unlisted', model: 'test' } }));
  }
  if (scenario === 'rename') {
    wire(channel, { kind: 'deltas', deltas: [{ op: 'state.updated', patch: {
      revision: 1, meta: { title: 'Stale title', titleSource: 'custom' },
    } }] });
    deltas(patch({ meta: { title: 'Late suggestion', titleSource: 'generated' } }));
    deltas(patch({ meta: { title: 'External edit', titleSource: 'custom' } }));
    deltas(patch({ meta: state.meta }));
  }
  header = { kind: 'turnHeader', turnId: 'turn', rowId: 9, entityId: 'turn', sourceCommandId, state: 'running' };
  const work = { kind: 'primaryTurn', sourceCommandId, foregroundExecutionId: 'foreground' };
  deltas(append(header), append({ kind: 'reasoning', turnId: 'turn', rowId: 10, text: 'Thinking' }),
    patch({ control: { phase: 'running', activeWorks: [work] }, inputRouting: { mode: 'enqueue' } }));
  if (scenario === 'interactions') {
    const permission = { interactionId: 'permission', kind: 'permission', payload: {
      kind: 'permission', summary: 'Edit a.txt?', toolName: 'Edit', detail: { path: 'a.txt' },
      options: [{ optionId: 'allowOnce', label: 'This edit', kind: 'allowOnce' },
        { optionId: 'custom-project', label: 'For this project', kind: 'allowAlways' },
        { optionId: 'deny', label: 'No', kind: 'deny' }],
      fullAccessOption: { optionId: 'fullAccess', label: 'Full access', kind: 'custom' },
    } };
    send({ id: 'pending-v3', method: 'interaction/requestPermission', params: { sessionId } });
    deltas(append(call), patch({ pendingInteractions: [permission] }));
    deltas(patch({ pendingInteractions: [permission] }));
  } else if (scenario === 'continuation') {
    // A length stop with no tool calls reopens the completed row. The next
    // response keeps its cumulative text but gets a new transcript identity.
    const first = { ...answer('上半段'), assistantResponseId: 'out', state: 'complete' };
    const next = { ...first, entityId: 'next', assistantResponseId: 'next', state: 'streaming' };
    deltas(append(first));
    deltas(upsert(next));
    deltas({ op: 'row.delta', rowId: next.rowId, path: 'text', append: '下半段' });
    deltas(upsert({ ...next, text: '上半段下半段', state: 'complete' }));
    // A separate part of the same message gets its own row.
    deltas(append({ ...next, rowId: 13, text: '结尾', state: 'complete' }));
    done();
  } else if (scenario === 'gap' || scenario === 'lost-tail') {
    deltas(append(answer('你')));
    wire(channel, { kind: 'deltas', deltas: [append(answer('wrong'))] },
      { from: channel.seq - 1, seq: channel.seq });
    wire(channel, { kind: 'deltas', deltas: [append(answer('lost'))] },
      { from: channel.seq + 1, seq: channel.seq + 2 });
    channel.seq += 2;
    state.rows.window[state.rows.window.length - 1] = answer('你好');
    if (scenario === 'lost-tail') {
      state.rows.window[0] = { ...header, state: 'completedSuccess' };
      state.rows.window.push({ ...answer('!'), rowId: 13, entityId: 'later' });
      state.rows.totalCount = state.rows.window.length;
      state.control = { phase: 'completedSuccess', activeWorks: [] };
    }
  } else if (scenario === 'error') {
    done('error');
  } else if (scenario === 'exit') {
    process.exit(17);
  } else if (!['cancel', 'steer', 'pending'].includes(scenario)) {
    deltas(append(answer('A')), patch({
      plan: { items: [{ content: 'Write', status: 'inProgress' }], updatedAt: 2 },
      usage: { contextWindow: { usedTokens: 82, maxTokens: 200 } },
    }));
    deltas({ op: 'row.delta', rowId: 12, path: 'text', append: 'B' });
    deltas(upsert({ ...answer('ABC'), state: 'complete' }));
    done();
  }
}

function command(id, envelope) {
  const { commandId, clientId, type, payload } = envelope;
  assert.ok(commandId && clientId && envelope.issuedAt);
  assert.equal(commands.has(commandId), false);
  commands.add(commandId);
  assert.deepEqual(envelope.workspace, workspace);
  const ack = (result, extra) => reply(id, { commandId, status: 'accepted',
    revisionAtDecision: state?.revision ?? 0, result, ...extra });
  if (type === 'createSession') {
    assert.equal(envelope.sessionId, null);
    assert.deepEqual(payload, { workspaceId: cwd, permissionScope: 'session' });
    pendingCreate = id;
    send({ id: 'preferences', method: 'session/requestRuntimePreferences', params: {
      sessionId: 'sess_new', scope: 'runtime-materialization' } });
    return;
  }
  assert.equal(envelope.sessionId, sessionId);
  if (['forkAssistant', 'switchModelConfig', 'switchCollaborationMode'].includes(type)) {
    assert.equal(envelope.baseRevision, state.revision);
    assert.equal(envelope.baseLogEpoch, 'log');
  }
  if (type === 'forkAssistant') {
    assert.deepEqual(payload.target, { rowId: 3, entityId: 'assistant-message' });
    return ack({ type, sessionId: 'sess_child' });
  }
  if (type === 'renameSession') {
    assert.deepEqual(payload, { title: 'Project notes' });
    if (scenario === 'rename-unconfirmed') return ack();
    const meta = { title: payload.title, titleSource: scenario === 'rename-generated' ? 'generated' : 'custom' };
    if (scenario === 'rename-resync') Object.assign(state, patch({ meta }).patch);
    else deltas(patch({ meta }));
    if (scenario === 'rename-bad-ack') return ack(undefined, { commandId: 'unrelated' });
    if (scenario === 'rename-behind') return ack(undefined, { revisionAtDecision: state.revision + 1 });
    return ack();
  }
  if (type === 'switchModelConfig' || type === 'switchCollaborationMode') {
    if (scenario === 'unconfirmed') return ack();
    if (scenario === 'stale') return ack(undefined, { status: 'stale' });
    const config = { ...state.config };
    if (type === 'switchCollaborationMode') {
      config.planEnabled = payload.mode === 'plan';
      if (!config.planEnabled) config.mode = payload.mode;
    } else {
      assert.ok(payload.provider && payload.model);
      Object.assign(config, payload);
      config.thought ||= 'low';
    }
    deltas(patch({ config }));
    return ack();
  }
  if (type === 'sendText') {
    if (payload.requestedDelivery === 'guide') {
      assert.equal(payload.text, 'Also check this');
      deltas(append({ kind: 'userInput', turnId: 'turn', rowId: 13, guided: true,
        sourceCommandId: commandId, origin: 'realUser', text: payload.text }));
      ack({ type: 'inputAccepted', delivery: 'queue', inputId: commandId });
      return done();
    }
    if (scenario === 'image') {
      assert.deepEqual(payload.attachments, [{ ref: 'attachment://image', mime: 'image/png',
        fileName: 'image-1.png', bytes: upload.totalBytes }]);
    }
    if (scenario === 'rejected') return ack(undefined, { status: 'rejected',
      reasonCode: 'modelUnavailable', message: 'private provider diagnostic' });
    if (scenario === 'early') start(commandId);
    ack({ type: 'inputAccepted', delivery: 'startNow', inputId: commandId });
    if (scenario !== 'early') start(commandId);
    return;
  }
  if (type === 'stop') {
    assert.equal(payload.expectedForegroundExecutionId, 'foreground');
    ack();
    return done('completedInterrupted');
  }
  assert.equal(type, 'resolveInteraction');
  if (payload.interactionId === 'permission') {
    assert.deepEqual(payload.answer, { optionId: 'custom-project' });
    ack({ type, resolvedBy: { clientId, optionId: 'custom-project' } });
    const question = { interactionId: 'question', kind: 'userInput', payload: {
      kind: 'userInput', prompt: 'Review', freeText: true, questions: [
        { question: 'Which?', options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }], multiSelect: true },
        { question: 'Why?', options: [] },
      ],
    } };
    send({ id: 'pending-v3-q', method: 'interaction/requestUserInput', params: { sessionId } });
    deltas(upsert({ ...call, status: 'running' }), patch({ pendingInteractions: [question] }));
  } else {
    assert.deepEqual(payload.answer, { action: 'accept', content: { answers: { 'Which?': ['x', 'y'], 'Why?': 'ok' } } });
    ack();
    deltas(upsert({ ...call, status: 'success', output: { text: 'edited', display: {
      kind: 'file_diff', filePath: 'a.txt', structuredPatch: [
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-before', '+after'] },
      ],
    } } }), patch({ pendingInteractions: [] }));
    done();
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  assert.ok(!Object.hasOwn(msg, 'jsonrpc'));
  const { method, id, params } = msg;
  if (historyOnly) assert.ok(['runtime/capabilities', 'session/list', 'v4/conversation/subscribe',
    'v4/conversation/rowsRange'].includes(method), 'unexpected operation in history import');
  if (id === 'preferences') {
    assert.equal(msg.result.nativeSearchEnhancementsEnabled, true);
    reply(pendingCreate, { commandId: [...commands].at(-1), status: 'accepted', revisionAtDecision: 0,
      result: { type: 'createSession', sessionId: 'sess_new' } });
  } else if (method === 'runtime/capabilities') {
    reply(id, { sessionLifecycleWorkspace: true, sessionWorkspaceRouting: true,
      pluginDiscoveryUi: true, independentPlanState: true, historyFirst: historyOnly,
      residentRowsRange: true });
  } else if (method === 'session/list') {
    if (params.limit) {
      assert.deepEqual(params, { limit:4096 });
      reply(id, { sessions:[
        { sessionId:'sess_old', workspace, title:'Older session', updatedAt:1234 },
        { sessionId:'no-workspace' },
      ] });
      continue;
    }
    assert.deepEqual(params, { workspace, sessionIds: ['sess_old'] });
    reply(id, { sessions: scenario === 'foreign' ? [] : [{ sessionId: 'sess_old', workspace }] });
  } else if (method === 'session/resume') {
    assert.ok(livePicker);
    assert.equal(params.sessionId, sessionId);
    assert.deepEqual(params.workspace, workspace);
    if (scenario === 'image-updates') modelUpdate(5, false);
    reply(id, { session: { sessionId }, runtime: { stateRevision: 4 }, settings: {
      mode: { current: 'yolo' }, model: { available: [
        pickerModel('local', 'test', 'Local', true),
        { ...pickerModel('other', 'org/model', 'Other', false),
          reasoning: { defaultLevel: 'high' }, extension: 'private provider diagnostic' },
        pickerModel('other', 'test', 'Local', false),
      ] },
    }, messages: [{ role: 'user', text: 'unrelated' }] });
  } else if (method === 'v4/command') {
    command(id, params);
  } else if (method === 'v4/conversation/subscribe') {
    assert.deepEqual(params.workspace, workspace);
    assert.equal(params.clientMode, 'desktop-continuous');
    connectionId ??= params.connectionId;
    assert.equal(params.connectionId, connectionId);
    const { topic } = params;
    const feed = { topic, subscriptionId: 'sub:' + topic, seq: 0, ordinal: 0 };
    feeds.set(topic, feed);
    reply(id, { ack: { subscriptionId: feed.subscriptionId, mode: 'snapshot', logEpoch: 'log' } });
    if (topic === 'sessions-index/' + cwd) {
      snapshot(feed, { workspaceId: cwd, sessions: [{ workspaceId: cwd, sessionId: 'sess_old',
        lastActivityAt: 1234, title: 'Older session' }] });
    } else if (topic === 'workspace-config/' + cwd) {
      snapshot(feed, { workspaceId: cwd, config: livePicker
        ? { ...catalog, configOptions: catalog.configOptions.slice(0, 1) } : catalog });
    } else {
      assert.ok(topic.startsWith('conversation/'));
      if (historyOnly) {
        assert.equal(params.historyFirst, true);
        assert.equal(params.pluginDiscoveryUi, undefined);
      }
      sessionId = topic.slice(13);
      channel = feed;
      const config = scenario === 'catalog' && sessionId === 'sess_old'
        ? { ...baseConfig, provider: 'other', model: 'org/model' } : baseConfig;
      state = { sessionId, revision: 1, config, control: { phase: 'draft' },
        meta: { title: 'Older session', titleSource: 'generated' },
        inputRouting: { mode: 'startNow' }, pendingInteractions: [], queue: { items: [] },
        rows: sessionId === 'sess_new' ? { window: [], totalCount: 0 } : { window: history.slice(-1), totalCount: 3 } };
      if (scenario==='large-history') {
        const totalCount=Number(process.env.FIXTURE_ROWS ?? 131072);
        state.rows={window:Array.from({length:8},(_,i)=>residentRow(totalCount-7+i)),totalCount};
      }
      if (historyOnly) {
        state.runtimeInitialization = { status: 'initializing', attemptId: 'background' };
        state.pendingInteractions = [{ interactionId: 'old', kind: 'permission',
          payload: { kind: 'permission', summary: 'Old approval', options: [] } }];
        send({ id: 'background-request', method: 'session/requestRuntimePreferences', params: { sessionId } });
        send({ id: 'old-permission', method: 'interaction/requestPermission', params: { sessionId } });
      }
      snapshot(feed, state);
    }
  } else if (method === 'v4/conversation/rowsRange') {
    if (scenario === 'lost-tail') {
      assert.equal(params.beforeRowId, 13);
      reply(id, { rows: state.rows.window.slice(0, -1), atLogEpoch: 'log',
        atRevision: state.revision, hasMore: false });
      continue;
    }
    if(scenario==='large-history') {
      assert.equal(params.residency,'resident-only');
      assert.equal(params.limit,64);
      assert.ok(params.beforeRowId>=131001 && params.beforeRowId<=131067);
      reply(id,{rows:Array.from({length:64},(_,i)=>residentRow(params.beforeRowId-64+i)),
        atLogEpoch:'log',atRevision:1,hasMore:true});
      continue;
    }
    assert.equal(params.beforeRowId, 3);
    assert.equal(params.sessionId, sessionId);
    if (historyOnly) assert.equal(params.residency, 'resident-only');
    reply(id, { rows: history.slice(0, 2), atLogEpoch: 'log', atRevision: 1, hasMore: false });
  } else if (method === 'v4/conversation/resync') {
    const feed = feeds.get(params.topic);
    assert.equal(params.subscriptionId, feed.subscriptionId);
    assert.ok(params.forceSnapshot && params.base === null);
    reply(id, { ack: { subscriptionId: feed.subscriptionId, mode: 'snapshot', logEpoch: 'log' } });
    if (scenario === 'lost-tail') {
      snapshot(feed, { ...state, rows: { ...state.rows, window: state.rows.window.slice(-1) } });
    } else snapshot(feed, state, scenario === 'gap');
    if (scenario === 'gap') done();
  } else if (method === 'v4/conversation/unsubscribe') {
    feeds.delete(params.topic);
    reply(id, {});
  } else if (method === 'v4/attachment/begin') {
    assert.equal(params.connectionId, connectionId);
    assert.equal(params.sessionId, sessionId);
    upload = { ...params, chunks: [] };
    reply(id, { uploadId: params.uploadId, state: 'staging', nextChunkIndex: 0 });
  } else if (method === 'v4/attachment/chunk') {
    assert.equal(params.chunkIndex, upload.chunks.length);
    upload.chunks.push(Buffer.from(params.dataBase64, 'base64'));
    reply(id, { uploadId: params.uploadId, nextChunkIndex: params.chunkIndex + 1 });
  } else if (method === 'v4/attachment/commit') {
    assert.equal(upload.chunks.length, 2);
    assert.equal(upload.totalChunks, 2);
    const data = Buffer.concat(upload.chunks);
    assert.equal(upload.totalBytes, data.length);
    assert.equal(upload.checksum, 'sha256:' + createHash('sha256').update(data).digest('hex'));
    reply(id, { ref: 'attachment://image' });
  } else assert.fail('unexpected request or legacy interaction reply');
}
