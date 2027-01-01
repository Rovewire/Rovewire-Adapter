/**
 * Gateway wire contract: framing, negotiation, envelopes, and typed failures.
 *
 * These tests pin the parts of the P2B contract that are easy to get subtly
 * wrong: the 4-byte length prefix and FIN, the frame caps, the acceptance
 * rules for a Hello, and the mapping from a peer error code to a local class
 * a caller can branch on.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  FrameDecoder,
  FrameReader,
  GatewayError,
  HELLO_FRAME_LIMIT,
  REPLY_FRAME_LIMIT,
  decodeGatewayFrame,
  decodeHelloAck,
  decodeReply,
  encodeGatewayFrame,
  encodeHello,
  encodeRequest,
  hostSessionRevision,
  isDetailRef,
  isGatewayError,
  isSessionId,
  isSha256,
  mapWireError,
  parseEventBatch,
  parseLogEntry,
  parseLookup,
  parseSnapshotPage,
  parseTurnOutcome,
  validR4Reply,
  validR4Request,
} from '@rovewire-labs/common/gateway-wire';
import { idle, TurnWindow } from '@rovewire-labs/common/live-window';

const SESSION = '00000000-0000-4000-8000-000000000010';
const TASK = '00000000-0000-4000-8000-000000000011';

function entry(cursor: number, sessionId = SESSION): Record<string, unknown> {
  return {
    schema: 'roverire.session-event.v1',
    session_id: sessionId,
    session_cursor: cursor,
    event_kind: 'user_input',
    occurred_at: 1_700_000_000 + cursor,
    payload: { text: 'x' },
  };
}

test('a frame round-trips through its length prefix', () => {
  const text = encodeRequest('events_after', { session_id: SESSION, saved_cursor: 4, max_entries: 2 });
  const bytes = encodeGatewayFrame(text, REPLY_FRAME_LIMIT);
  assert.equal(Buffer.from(bytes).readUInt32BE(0), Buffer.byteLength(text));
  assert.equal(decodeGatewayFrame(bytes, REPLY_FRAME_LIMIT), text);
});

test('a frame over its cap is rejected before and after transmission', () => {
  const oversized = 'x'.repeat(HELLO_FRAME_LIMIT + 1);
  assert.throws(
    () => encodeGatewayFrame(oversized, HELLO_FRAME_LIMIT),
    (error: unknown) => isGatewayError(error) && error.code === 'payload_too_large',
  );
  const header = Buffer.alloc(4);
  header.writeUInt32BE(HELLO_FRAME_LIMIT + 1, 0);
  assert.throws(
    () => decodeGatewayFrame(Buffer.concat([header, Buffer.from('x'.repeat(10))]), HELLO_FRAME_LIMIT),
    (error: unknown) => isGatewayError(error) && error.code === 'payload_too_large',
  );
});

test('a truncated or over-long frame is a protocol failure', () => {
  const bytes = encodeGatewayFrame('{"a":1}', REPLY_FRAME_LIMIT);
  assert.throws(
    () => decodeGatewayFrame(bytes.subarray(0, bytes.length - 1), REPLY_FRAME_LIMIT),
    (error: unknown) => isGatewayError(error) && error.code === 'invalid_request',
  );
  assert.throws(
    () => decodeGatewayFrame(Buffer.concat([bytes, Buffer.from('extra')]), REPLY_FRAME_LIMIT),
    (error: unknown) => isGatewayError(error) && error.code === 'invalid_request',
  );
});

test('the single-frame reader tolerates chunking and rejects a second frame', () => {
  const reader = new FrameReader(REPLY_FRAME_LIMIT);
  const bytes = encodeGatewayFrame('{"status":"ok"}', REPLY_FRAME_LIMIT);
  assert.equal(reader.push(bytes.subarray(0, 2)), undefined);
  assert.equal(reader.push(bytes.subarray(2, 5)), undefined);
  assert.equal(reader.push(bytes.subarray(5)), '{"status":"ok"}');
  reader.finish();
  assert.throws(
    () => reader.push(Buffer.from(bytes)),
    (error: unknown) => isGatewayError(error) && error.code === 'invalid_request',
  );

  const short = new FrameReader(REPLY_FRAME_LIMIT);
  short.push(bytes.subarray(0, 4));
  assert.throws(() => short.finish(), (error: unknown) => isGatewayError(error) && error.code === 'invalid_request');
});

test('the multi-frame decoder keeps the remainder buffered', () => {
  const first = Buffer.from(encodeGatewayFrame('{"n":1}', REPLY_FRAME_LIMIT));
  const second = Buffer.from(encodeGatewayFrame('{"n":2}', REPLY_FRAME_LIMIT));
  const decoder = new FrameDecoder(REPLY_FRAME_LIMIT);
  assert.deepEqual(decoder.push(Buffer.concat([first, second]).subarray(0, first.length + 3)), ['{"n":1}']);
  assert.deepEqual(decoder.push(Buffer.concat([first, second]).subarray(first.length + 3)), ['{"n":2}']);
  decoder.finish();
  const partial = new FrameDecoder(REPLY_FRAME_LIMIT);
  partial.push(first.subarray(0, 6));
  assert.throws(() => partial.finish(), (error: unknown) => isGatewayError(error) && error.code === 'invalid_request');
});

test('Hello requires R3, offers R4 and follows only the capabilities selected on this link', () => {
  const required = ['host_session_v1_r3'];
  const optional = ['host_session_v1_r4'];
  assert.deepEqual(JSON.parse(encodeHello()), { revision: '1', required, optional });
  assert.deepEqual(JSON.parse(encodeHello(required, [])), { revision: '1', required, optional: [] });
  assert.deepEqual(JSON.parse(encodeHello([...required, ...optional])).optional, []);
  assert.throws(() => encodeHello(required, required), {code:'invalid_request'});
  assert.throws(() => encodeHello(['native_api', 'session_pull']), /requires/);
  assert.throws(() => decodeHelloAck(JSON.stringify({status:'ok',body:['native_api']}), required), /Missing R3/);
  const ack = (body: string[], revision?: string) => JSON.stringify({status:'ok', body, revision});
  assert.equal(hostSessionRevision(decodeHelloAck(ack(required), required).capabilities), 3);
  assert.equal(hostSessionRevision(decodeHelloAck(ack([...required, ...optional]), required).capabilities), 4);
  assert.throws(() => decodeHelloAck(ack(optional), required), {code:'unsupported_capability'});
  assert.throws(() => decodeHelloAck(ack([...required, ...optional]), required, []), {code:'protocol_error'});
  assert.throws(() => decodeHelloAck(ack([...optional, ...required]), required), {code:'protocol_error'});
  assert.throws(() => decodeHelloAck(ack([...required, ...required]), required), {code:'protocol_error'});
  assert.throws(() => decodeHelloAck(ack(required, '4'), required), {code:'protocol_error'});
});

test('success and failure envelopes are decoded strictly', () => {
  const data = decodeReply(JSON.stringify({ status: 'ok', body: { method: 'events_after', data: { entries: [] } } }), 'events_after');
  assert.deepEqual(data, { entries: [] });
  assert.equal(decodeReply(JSON.stringify({ status: 'ok', body: { method: 'ack_cursor' } }), 'ack_cursor'), null);
  assert.throws(
    () => decodeReply(JSON.stringify({ status: 'ok', body: { method: 'lookup', data: {} } }), 'events_after'),
    (error: unknown) => isGatewayError(error) && error.code === 'protocol_error',
  );
  assert.throws(
    () => decodeReply(JSON.stringify({ status: 'ok', body: { method: 'lookup' } }), 'lookup'),
    (error: unknown) => isGatewayError(error) && error.code === 'invalid_request',
  );
  assert.throws(
    () => decodeReply(JSON.stringify({ status: 'error', body: { code: 'stale_cursor', message: 'ahead' } }), 'events_after'),
    (error: unknown) => isGatewayError(error) && error.code === 'stale_cursor' && error.method === 'events_after',
  );
});

test('the failure classes this phase requires stay distinguishable', () => {
  const required = [
    'disconnected',
    'timeout',
    'authentication',
    'grant_denied',
    'stale_cursor',
    'unsupported_capability',
    'gateway_unavailable',
    'revoked',
    'execution_failed',
  ];
  const seen = new Set<string>();
  for (const code of required) {
    const error = mapWireError({ code, message: code + ' failure' });
    assert.equal(error.code, code);
    assert.equal(error.remoteCode, code);
    seen.add(error.code);
  }
  assert.equal(seen.size, required.length);
  const unknown = mapWireError({ code: 'brand_new', message: 'later' });
  assert.equal(unknown.code, 'remote_error');
  assert.equal(unknown.remoteCode, 'brand_new');
  // ingress_rejected is a local verdict: a peer reports a rejected ingress
  // identity as execution_failed, so a peer that sends the local name is not
  // silently trusted as one this build understands.
  const local = mapWireError({ code: 'ingress_rejected', message: 'local only' });
  assert.equal(local.code, 'remote_error');
  assert.equal(local.remoteCode, 'ingress_rejected');
  assert.equal(mapWireError({ code: 'disconnected', message: 'x' }).retriable, true);
  assert.equal(mapWireError({ code: 'grant_denied', message: 'x' }).retriable, false);
  assert.ok(mapWireError({ code: 'disconnected', message: 'x' }) instanceof GatewayError);
});

test('log entries are validated before they can be stored', () => {
  const parsed = parseLogEntry(entry(3));
  assert.equal(parsed.session_cursor, 3);
  assert.throws(() => parseLogEntry({ ...entry(3), schema: 'other' }), /schema/);
  assert.throws(() => parseLogEntry({ ...entry(3), session_cursor: 0 }), /positive/);
  assert.throws(() => parseLogEntry({ ...entry(3), session_id: 'nope' }), /session identity/);
  assert.throws(() => parseLogEntry({ ...entry(3), payload: undefined }), /payload/);
  assert.throws(() => parseLogEntry({ ...entry(3), task_id: 'not-a-uuid' }), /task_id/);
});

test('event batches, snapshots, and lookups are shape-checked', () => {
  const batch = parseEventBatch({ entries: [entry(1), entry(2)], latest_cursor: 2 });
  assert.equal(batch.entries.length, 2);
  assert.equal(batch.latestCursor, 2);
  assert.throws(() => parseEventBatch({ entries: 'no', latest_cursor: 1 }), /entries/);
  assert.throws(() => parseEventBatch({ entries: [], latest_cursor: -1 }), /latest_cursor/);

  assert.deepEqual(parseLookup({ kind: 'not_found' }), { kind: 'not_found', record: undefined });
  assert.equal(parseLookup({ kind: 'task', record: { task_id: TASK } }).record?.task_id, TASK);
  assert.throws(() => parseLookup({ kind: 'task' }), /record/);
  assert.throws(() => parseLookup({ kind: 'other' }), /lookup kind/);

  const outcome = parseTurnOutcome({ task_id: TASK, attempt_id: null, state: 'running' });
  assert.equal(outcome.state, 'running');
  assert.throws(() => parseTurnOutcome({ task_id: 'nope', state: 'running' }), /task_id/);
});

test('a snapshot page carries exactly the six frozen members', () => {
  const page = {
    session: { schema: 'roverire.session.v1', session_id: SESSION, workspace_id: 'w', owner: 'o', created_at: 1 },
    tasks: [
      {
        task_id: TASK,
        state: 'running',
        attempts: [
          { attempt_id: '00000000-0000-4000-8000-000000000012', outcome: 'running', resumes_attempt_id: null },
        ],
      },
    ],
    log: [entry(1), entry(2)],
    next_cursor: 2,
    snapshot_cursor: 5,
    has_more: true,
  };
  const parsed = parseSnapshotPage(page, { sessionId: SESSION, afterCursor: 0, maxEntries: 2 });
  assert.equal(parsed.nextCursor, 2);
  assert.equal(parsed.snapshotCursor, 5);
  assert.equal(parsed.hasMore, true);
  assert.equal(parsed.log.length, 2);

  // The reply has no snapshot schema tag of its own: the Session record does.
  const withTag = parseSnapshotPage(
    { ...page, schema: 'roverire.session-snapshot.v1' },
    { sessionId: SESSION, afterCursor: 0, maxEntries: 2 },
  );
  assert.equal('schema' in withTag, false);

  const withoutFlag: Record<string, unknown> = { ...page };
  delete withoutFlag.has_more;
  assert.throws(
    () => parseSnapshotPage(withoutFlag, { sessionId: SESSION, afterCursor: 0, maxEntries: 2 }),
    (error: unknown) => isGatewayError(error) && error.code === 'invalid_request',
  );
  assert.throws(
    () =>
      parseSnapshotPage(page, {
        sessionId: '00000000-0000-4000-8000-000000000099',
        afterCursor: 0,
        maxEntries: 2,
      }),
    (error: unknown) => isGatewayError(error) && error.code === 'protocol_error',
  );
  assert.throws(
    () => parseSnapshotPage(page, { sessionId: SESSION, afterCursor: 0, maxEntries: 1 }),
    (error: unknown) => isGatewayError(error) && error.code === 'payload_too_large',
  );
});

test('identity helpers reject values the contract never produces', () => {
  assert.equal(isSessionId(SESSION), true);
  assert.equal(isSessionId('00000000-0000-4000-8000-00000000001A'), false);
  assert.equal(isDetailRef('detail-1'), true);
  assert.equal(isDetailRef(''), false);
  assert.equal(isSha256('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'), true);
  assert.equal(isSha256('2CF24DBA5FB0A30E26E83B2AC5B9E29E1B161E5C1FA7425E73043362938B9824'), false);
});

const target = { session_id: 'session-a', binding_id: 'grant-a' };
const request = (op: string, body = {}) => ({
  method: 'host_exchange', revision: 4, request_id: TASK, op, target, body,
});
const reply = (op: string, result: unknown) => ({
  revision: 4, request_id: TASK, op, result,
  projection: { version: 1, ...target, source: op.startsWith('live.') ? 'connector' : 'gateway' },
});

test('R4 reuses all registered R3 request, success and error shapes with a closed projection on four reads', () => {
  const fixtures = JSON.parse(readFileSync('../contract-fixtures.json', 'utf8'));
  for (const fixture of fixtures) {
    const input = { ...fixture.request, revision: 4 };
    const { op, request_id } = input;
    const data = { ...fixture.data, revision: 4 };
    // The generic R3 fixture uses a placeholder epoch. The idle connector has no live cut.
    if (op === 'live.baseline') data.result = { ...data.result, epoch:null };
    const source = ['history.page', 'sync.pull'].includes(op) ? 'gateway'
      : ['live.baseline', 'live.pull'].includes(op) ? 'connector' : undefined;
    const projection = { version: 1, ...input.target, source: source ?? 'gateway' };
    const success = source ? { ...data, projection } : data;
    assert.equal(validR4Request(input), true, op);
    assert.equal(validR4Reply(input, success), true, op);
    assert.equal(validR4Reply(input, source ? data : { ...data, projection }), false, op);
    assert.equal(validR4Request({ ...input, body: { ...input.body, unexpected: 1 } }), false, op);
    assert.equal(validR4Reply(input, { ...success, result: { ...success.result, unexpected: 1 } }), false, op);
    const error = { code: 'grant_denied', message: 'denied', stage: 'authorization', retryable: false, effect: 'none' };
    const failure = { revision: 4, op, request_id, error };
    assert.equal(validR4Reply(input, failure), true, op);
    assert.equal(validR4Reply(input, { ...failure, projection }), false, op);
    assert.equal(validR4Reply(input, { ...success, error }), false, op);
  }
});

test('R4 binds every read to the supplied session, grant and source, including empty pages and resets', () => {
  const samples = [
    [request('history.page'), {view_id:'v', head:'h', cut:'0', records:[], has_more:false}],
    [request('sync.pull', {view_id:'v', after:'3'}),
      {resync_required:true, reason:'history_reverted', view_id:'v2', head:'h', restart:'history.page'}],
    [request('live.baseline'), idle()],
    [request('live.pull', {epoch:'e', after:'7'}), {rebaseline_required:true, reason:'epoch_changed'}],
  ] as const;
  for (const [input, result] of samples) {
    const success = reply(input.op, result);
    const p = success.projection;
    assert.equal(validR4Reply(input, success), true);
    for (const value of [null, [], { ...p, version: '1' }, { ...p, version: 2 }, { ...p, view_id: 'v' },
      { ...p, session_id: 'other' }, { ...p, binding_id: 'other' },
      { ...p, source: p.source === 'gateway' ? 'connector' : 'gateway' }]) {
      assert.equal(validR4Reply(input, { ...success, projection: value }), false, input.op);
    }
    for (const key of ['session_id', 'binding_id']) {
      for (const bad of [undefined, null, 1, '', ' ', 'bad\n', '长'.repeat(86)]) {
        const invalid = { ...input, target: { ...target, [key]: bad } };
        assert.equal(validR4Request(invalid), false, key);
        assert.equal(validR4Reply(invalid, success), false, key);
      }
    }
  }
});

test('R4 command receipts and lookups correlate to the original submission, including the saved result', () => {
  const cmd = { ...request('command.invoke', {command_id:'status', arguments:''}),
    if_match:{profile_epoch:'epoch', head:'head'} };
  const receipt = { receipt_id:TASK, state:'completed', effect:'applied' };
  const result = { command_id:'status', receipt };
  const data = { revision:4, op:cmd.op, request_id:TASK, result };
  assert.equal(validR4Reply(cmd, data), true);
  for (const change of [{receipt_id:SESSION}, {state:'accepted'}, {effect:'unknown'}, {state:'queued', effect:'admitted'}]) {
    assert.equal(validR4Reply(cmd, { ...data, result:{ ...result, receipt:{ ...receipt, ...change } } }), false);
  }
  const lookup = { ...request('request.lookup', {original_request_id:TASK}), target:{}, request_id:SESSION };
  const found = { found:true, receipt, result };
  const response = { revision:4, op:lookup.op, request_id:SESSION, result:found };
  assert.equal(validR4Reply(lookup, response), true);
  const other = { ...receipt, receipt_id:SESSION };
  assert.equal(validR4Reply(lookup, { ...response, result:{ ...found, receipt:other } }), false);
  assert.equal(validR4Reply(lookup, { ...response, result:{ ...found, result:{ ...result, receipt:other } } }), false);
});

function event(cursor: string) {
  return { version: 1, view_id: 'view', session_id: target.session_id, event_id: 'e' + cursor, cursor,
    kind: 'message.committed', entity_id: 'm' + cursor, entity_revision: '1', occurred_at: '0', time_source: 'host',
    payload: { message_id: 'm' + cursor, role: 'assistant', blocks: [] } };
}

test('history binds older pages to the original cut and exclusive before, checking both edges and every row', () => {
  const body = { view_id: 'view', before: '5', through: '8', limit: 2 };
  const input = request('history.page', body);
  const page = { view_id: 'view', head: '10', cut: '8', records: [event('3'), event('4')], has_more: true, next: '3' };
  const check = (result: unknown) => validR4Reply(input, reply(input.op, result));
  assert.equal(check(page), true);
  assert.equal(validR4Reply(request(input.op), reply(input.op, { ...page, cut: '4' })), true);
  assert.equal(validR4Reply(request(input.op), reply(input.op, page)), false);
  for (const invalid of [{ before: '2' }, { through: '1', before: '2' }, { view_id: 'view' },
    { ...body, through: '2' }, { ...body, before: '0' }, { ...body, before: '01' }]) {
    assert.equal(validR4Request(request(input.op, invalid)), false);
  }
  for (const change of [{ view_id: 'other', records: page.records.map(e => ({ ...e, view_id:'other' })) },
    { cut: '9' }, { records: [] }, { records: [event('2'), event('4')] }, { records: [event('5')] },
    { records: [event('2'), ...page.records], next: '2' }, { records: [event('3'), { ...event('4'), view_id: 'other' }] },
    { records: [{ ...event('3'), session_id: 'other' }, event('4')] }, { next: '4' }, { next: undefined },
    { has_more: false }, { resync_required: false }, { resync_required: true }]) {
    assert.equal(check({ ...page, ...change }), false, JSON.stringify(change));
  }
  const last = request(input.op, { ...body, before: page.next });
  assert.equal(validR4Reply(last, reply(input.op, {
    view_id:'view', head:'11', cut:'8', records:[event('1'),event('2')], has_more:false,
  })), true);
});

test('tail-anchored history can end above one only in its reserved range', () => {
  const input = request('history.page');
  const check = (cut: bigint) => validR4Reply(input, reply(input.op, {
    view_id:'view', head:'11', cut:String(cut), records:[event(String(cut-1n)),event(String(cut))], has_more:false,
  }));
  assert.equal(check(2n**48n), true);
  assert.equal(check(2n**47n), false);
  assert.equal(check(2n**49n), false);
  assert.equal(check(5n), false);
});

test('sync checks the complete suffix from after through latest_cursor without losing 64-bit precision', () => {
  const body = { view_id: 'view', after: '9007199254740992', limit: 2 };
  const input = request('sync.pull', body);
  const first = event('9007199254740993'), second = event('9007199254740994');
  const page = { view_id: 'view', events: [first, second], latest_cursor: second.cursor, has_more: true };
  const check = (result: unknown) => validR4Reply(input, reply(input.op, result));
  assert.equal(check(page), true);
  assert.equal(check({ ...page, events: [], latest_cursor: body.after, has_more: false }), true);
  for (const change of [{ events: [], latest_cursor: body.after }, { latest_cursor: first.cursor }, { events: [second] },
    { events: [first, first] }, { events: [first, { ...second, session_id:'elsewhere' }] },
    { events: [{ ...first, view_id:'other' }, second] }, { view_id:'other', events:[], latest_cursor:body.after, has_more:false },
    { resync_required:true }, { reset_required:false }]) {
    assert.equal(check({ ...page, ...change }), false);
  }
  const reset = {resync_required:true, reason:'cursor_expired', view_id:'new', head:'0', restart:'history.page'};
  assert.equal(check(reset), true);
  for (const change of [{ resync_required:false }, { view_id:body.view_id }, { restart:'sync.pull' },
    { events:[] }, { reason:'turn_ended' }]) {
    assert.equal(check({ ...reset, ...change }), false);
  }
  assert.equal(validR4Request(request(input.op, { ...body, after: '9223372036854775808' })), false);
});

test('live uses connector baselines and contiguous frame spans, or a standalone rebaseline signal', () => {
  const window = new TurnWindow('attempt', 'turn');
  window.text('a', 'text', 'first');
  const baseline = window.baseline();
  const base = request('live.baseline');
  const validBase = (result: unknown) => validR4Reply(base, reply(base.op, result));
  assert.equal(validBase(baseline), true);
  assert.equal(validBase({ ...baseline, epoch: null }), false);
  assert.equal(validBase({ ...baseline, attempt_id: undefined }), false);
  assert.equal(validBase({ ...baseline, active: false }), false);
  for (const change of [{epoch:'old'}, {turn_id:'old'}, {attempt_id:'old'}, {after:'1'}, {blocks:baseline.blocks}]) {
    assert.equal(validBase({ ...idle(), ...change }), false);
  }
  const body = { epoch: window.epoch, after: '1' };
  const input = request('live.pull', body);
  const check = (result: unknown) => validR4Reply(input, reply(input.op, result));
  assert.equal(check(window.pull(body)), true);
  window.text('a', 'text', ' next');
  window.text('b', 'text', 'last');
  const page = window.pull(body);
  assert.equal(check(page), true);
  const [a, b] = page.frames as [object, object];
  assert.equal(check({ ...page, frames: [{ ...a, through_index:'3' }, { ...b, index:'4', through_index:'5' }], next:'5' }), true);
  for (const change of [{ epoch:'other' }, { next:'2' }, { frames:[], next:'1', has_more:true },
    { frames:[b] }, { frames:[a, a] }, { frames:[a, { ...b, through_index:'2' }] },
    { frames:[a, { ...b, epoch:'other' }] }, { frames:[a, { ...b, turn_id:'other' }] },
    { frames:[{ ...a, attempt_id:'other' }, b] }, { frames:[{ ...a, session_id:'other' }, b] },
    { rebaseline_required:false }, { rebaseline_required:true, reason:'epoch_changed' }]) {
    assert.equal(check({ ...page, ...change }), false, JSON.stringify(change));
  }
  assert.equal(validR4Reply(request(input.op, { ...body, limit:1 }), reply(input.op, page)), false);
  window.close();
  assert.equal(check(window.pull(body)), true);
  assert.equal(check({rebaseline_required:false, reason:'turn_ended'}), false);
  assert.equal(check({rebaseline_required:true, reason:'cursor_expired'}), false);
});
