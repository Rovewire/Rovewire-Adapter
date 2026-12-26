import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { ZCodeRpc } from '../zcode-rpc.mjs';

const MiB = 1024 * 1024;
const limit = { timeout: 15000 };
const frame = message => JSON.stringify(message) + '\n';
const picker = { optionalModelPicker: true, onResult: assert.fail };

// Control the precise pipe boundaries without starting an app-server or
// allocating a separate image for each oversized response.
function channel(t) {
  const lifetime = new AbortController();
  const writes = [], events = [];
  const stdout = new PassThrough();
  const stdin = Object.assign(new EventEmitter(), {
    writable: true, writableLength: 0,
    write(line) { writes.push(line); return true; },
    end() { this.writable = false; },
    destroy() { this.destroyed = true; },
  });
  const child = Object.assign(new EventEmitter(), {
    pid: 42, exitCode: null, signalCode: null, stdin, stdout, kill: assert.fail,
  });
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  let rpc;
  try {
    rpc = new ZCodeRpc({
      command: process.execPath, args: [], env: {}, cwd: process.cwd(), signal: lifetime.signal,
    }, data => events.push(data));
  } finally {
    spawn.mock.restore();
  }
  t.after(async () => {
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await rpc.close();
    assert.equal(stdout.destroyed, true);
    assert.equal(stdin.destroyed, true);
    assert.equal(stdout.listenerCount('data'), 0);
    assert.equal(getEventListeners(lifetime.signal, 'abort').length, 0);
  });
  return { rpc, lifetime, writes, events, stdin, stdout };
}

function nativeRead(line) {
  const bytes = Buffer.from(line);
  assert.ok(bytes.every(byte => byte < 128));
  assert.equal(bytes.indexOf(10), bytes.length - 1);
  let text = '';
  for (let i = 0; i < bytes.length; i += 127) {
    text += bytes.subarray(i, i + 127).toString('utf8');
  }
  return JSON.parse(text);
}

const command = { commandId:'cmd', sessionId:null, type:'createSession', payload:{} };
const accepted = { commandId:'cmd', revisionAtDecision:1, status:'accepted', result:{sessionId:'s'} };

test('a delayed command ACK still settles the write while the inbox lookup is in flight', limit, async t => {
  const {rpc, stdout, writes} = channel(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const reply = rpc.command(command);
  t.mock.timers.tick(60_000);
  const [write, lookup] = writes.map(nativeRead);
  assert.equal(write.method, 'v4/command');
  assert.equal(lookup.method, 'v4/commands/query');
  assert.deepEqual(lookup.params.commands, [{commandId:'cmd', sessionId:null}]);
  stdout.write(frame({id:write.id, result:accepted}));
  assert.deepEqual(await reply, accepted);
  stdout.write(frame({id:lookup.id, result:{results:[]}}));
  t.mock.timers.tick(30_000);
  assert.equal(writes.length, 2);
});

test('an inbox receipt can win, but a missing or unrelated receipt cannot mask the ACK', limit, async t => {
  const {rpc, stdout, writes} = channel(t);
  t.mock.timers.enable({apis:['setTimeout']});
  for (const match of ['missing','other-session','other-command','match']) {
    const reply = rpc.command(command);
    t.mock.timers.tick(60_000);
    const [write, lookup] = writes.splice(0).map(nativeRead);
    const key = {commandId:'cmd', sessionId:match === 'other-session' ? 'other' : null};
    const result = {...accepted, commandId:match === 'other-command' ? 'other' : 'cmd'};
    const results = match === 'missing' ? [] : [{key, result}];
    stdout.write(frame({id:lookup.id, result:{results}}));
    if (match === 'match') assert.deepEqual(await reply, accepted);
    const later = {...accepted, revisionAtDecision:2};
    stdout.write(frame({id:write.id, result:later}));
    if (match !== 'match') assert.deepEqual(await reply, later);
  }
});

test('a missing command and inbox ACK share one budget without replaying the write', limit, async t => {
  const {rpc, writes} = channel(t);
  t.mock.timers.enable({apis:['setTimeout']});
  const reply = assert.rejects(rpc.command(command, {remainingMs:6000}), {code:'outcome_unknown'});
  t.mock.timers.tick(4000);
  assert.deepEqual(writes.map(line => nativeRead(line).method), ['v4/command','v4/commands/query']);
  t.mock.timers.tick(2000);
  await reply;
  await assert.rejects(rpc.command(command, {remainingMs:0}), {code:'timeout'});
  assert.equal(writes.length, 2);
});

test('the native chunk decoder receives exact Unicode commands and reply IDs', limit, async t => {
  const { rpc, stdout, writes } = channel(t);
  const params = {
    type: 'sendText', workspace: { workspacePath: '/项目/资料🚀' },
    payload: { text: '中文🙂𝄞\u2028e\u0301\n"\\u4e2d'.repeat(5000), '标题': '\ud800' },
  };
  const result = rpc.call('v4/command', params);
  assert.deepEqual(nativeRead(writes[0]), { id: 1, method: 'v4/command', params });
  const id = 'server-中文🌏';
  const output = Buffer.from(frame({ id, method: 'session/readReplyLanguage' }) +
    frame({ id: 1, result: '完成' }));
  for (let i = 0; i < output.length; i++) stdout.write(output.subarray(i, i + 1));
  assert.equal(await result, '完成');
  assert.equal(writes.length, 2);
  assert.deepEqual(nativeRead(writes[1]), { id, result: { language: null } });
});

test('escaped wire bytes count towards the line and queue limits before dispatch', limit, async t => {
  const { rpc, stdin, writes, stdout } = channel(t);
  const method = 'v4/command';
  const overhead = frame({ id: 1, method, params: { text: '' } }).length;
  const text = '汉'.repeat(Math.floor((16 * MiB - overhead) / 6) + 1);
  assert.ok(Buffer.byteLength(text) + overhead < 16 * MiB);
  await assert.rejects(rpc.call(method, { text }, { onDispatch: assert.fail }), { code: 'payload_too_large' });

  stdin.writableLength = 32 * MiB - overhead - 11;
  await assert.rejects(rpc.call(method, { text: '🌏' }, { onDispatch: assert.fail }), { code: 'unavailable' });
  assert.equal(writes.length, 0);
  stdin.writableLength--;
  const queued = rpc.call(method, { text: '🌏' });
  assert.equal(writes[0].length, overhead + 12);
  stdout.write(frame({ id: 3, result: true }));
  assert.equal(await queued, true);
});

const block = Buffer.alloc(MiB, 65);
function imageBytes(stdout, count = 16) {
  for (let i = 0; i < count; i++) stdout.write(block);
}

test('a large optional picker fails alone and preserves the following V4 ACK and frame', limit, async t => {
  const { rpc, stdout, stdin, writes, events } = channel(t);
  const signal = new AbortController().signal;
  const ack = rpc.call('v4/command', { type: 'sendText' }, { onResult: value => events.push(value) });
  const skipped = assert.rejects(rpc.call('session/resume', { sessionId: 's' }, { ...picker, signal }),
    { code: 'payload_too_large' });
  assert.deepEqual(JSON.parse(writes[1]), { id: 2, method: 'session/resume', params: { sessionId: 's' } });
  stdout.write('{"id":');
  stdout.write('2,"res');
  stdout.write('ult":{"messages":[{"parts":[{"type":"file","url":"data:image/png;base64,');
  imageBytes(stdout);
  stdout.write('","name":"escaped\\');
  stdout.write('"quote');
  const end = Buffer.from('图片"}]}],"session":{"sessionId":"s"}}}');
  stdout.write(end.subarray(0, 1));
  stdout.write(end.subarray(1));
  assert.equal(getEventListeners(signal, 'abort').length, 1);
  assert.equal(stdin.writable, true);
  stdout.write('\n' + frame({ id: 1, result: 'accepted' }) +
    frame({ method: 'v4/conversation/frame', params: '后续消息' }));
  await skipped;
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(await ack, 'accepted');
  assert.deepEqual(events, ['accepted', '后续消息']);
  const next = rpc.call('session/resume', { sessionId: 's' }, { optionalModelPicker: true });
  const snapshot = { settings: { model: { available: [{ label: '长'.repeat(512) }] } } };
  stdout.write(frame({ id: 3, result: snapshot }));
  assert.deepEqual(await next, snapshot);
});

const resume = '{"id":1,"result":{"messages":["';

test('explicit directory readers share the original picker and leave independently', limit, async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const {rpc, stdout, writes} = channel(t);
  const applied = [];
  const open = rpc.modelPicker({sessionId:'s'}, {waitMs:1000, onResult:v => applied.push(v)});
  t.mock.timers.tick(1000);
  await open;
  const controller = new AbortController();
  const listing = rpc.waitForModels({waitMs:3000});
  const abandoning = rpc.waitForModels({waitMs:3000,signal:controller.signal});
  const expiring = rpc.waitForModels({waitMs:200});
  controller.abort();
  await abandoning;
  t.mock.timers.tick(200);
  await expiring;
  assert.equal(getEventListeners(controller.signal,'abort').length,0);
  assert.equal(writes.length,1);
  assert.deepEqual(applied,[]);
  stdout.write(frame({id:1,result:{complete:true}}));
  await listing;
  assert.deepEqual(applied,[{complete:true}]);
  await rpc.waitForModels({waitMs:3000});
  assert.equal(writes.length,1);
});

test('returning the open receipt during an oversized picker keeps its drain and the next ACK intact', limit, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { rpc, stdout, stdin } = channel(t);
  const delivered = [];
  const wait = rpc.modelPicker({ sessionId: 's' }, { waitMs: 10, onResult: value => delivered.push(value) });
  stdout.write(resume);
  imageBytes(stdout);
  t.mock.timers.tick(10);
  await wait;
  assert.equal(stdin.writable, true);
  const command = rpc.call('v4/command', { type: 'sendText' });
  stdout.write('"]}}\n' + frame({ id: 2, result: 'accepted' }));
  assert.equal(await command, 'accepted');
  assert.deepEqual(delivered, []);
});

test('ending the open wait cannot exempt an invalid late picker from validation', limit, async t => {
  const { rpc, stdout, stdin } = channel(t);
  const request = new AbortController();
  const wait = rpc.modelPicker({ sessionId: 's' }, { signal: request.signal, waitMs: 1000 });
  request.abort();
  await wait;
  assert.equal(getEventListeners(request.signal, 'abort').length, 0);
  const next = assert.rejects(rpc.call('v4/command', {}), { code: 'invalid_response' });
  stdout.write(resume);
  imageBytes(stdout);
  assert.equal(stdin.writable, true);
  stdout.write('"]},"id":2}\n');
  await next;
  assert.equal(stdin.writable, false);
});

test('a detached picker still expires at the original RPC deadline without losing the session', limit, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { rpc, stdout } = channel(t);
  const delivered = [];
  const wait = rpc.modelPicker({ sessionId: 's' }, { waitMs: 1000, onResult: value => delivered.push(value) });
  t.mock.timers.tick(1000);
  await wait;
  t.mock.timers.tick(29_000);
  const command = rpc.call('v4/command', { type: 'sendText' });
  stdout.write(frame({ id: 1, result: { session: { sessionId: 's' } } }) + frame({ id: 2, result: 'accepted' }));
  assert.equal(await command, 'accepted');
  assert.deepEqual(delivered, []);
});

for (const [name, method, options, prefix, suffix] of [
  ['required resume', 'session/resume', {}, resume],
  ['marked V4 call', 'v4/command', picker, resume],
  ['unknown ID', 'session/resume', picker, '{"id":12,"result":{"messages":["'],
  ['string ID', 'session/resume', picker, '{"id":"1","result":{"messages":["'],
  ['notification with a nested ID', 'session/resume', picker, '{"method":"v4/conversation/frame","params":' + resume],
  ['reverse request', 'session/resume', picker, '{"id":1,"method":"interaction/requestPermission","params":{"text":"'],
  ['error reply', 'session/resume', picker, '{"error":{"message":"'],
  ['mixed envelope', 'session/resume', picker, resume, '"]},"method":"interaction/requestPermission"}\n'],
  ['overridden ID', 'session/resume', picker, resume, '"]},"id":2}\n'],
  ['broken JSON', 'session/resume', picker, resume, '"]}\n'],
  ['invalid UTF-8', 'session/resume', picker, resume, Buffer.from([0xff, 34, 93, 125, 125, 10])],
]) {
  test('an oversized ' + name + ' closes the transport', limit, async t => {
    const { rpc, stdout, stdin, events, writes } = channel(t);
    const pending = assert.rejects(rpc.call(method, {}, options), { code: 'invalid_response' });
    stdout.write(prefix);
    imageBytes(stdout);
    if (suffix) stdout.write(suffix);
    assert.equal(stdin.writable, false);
    await pending;
    assert.equal(writes.length, 1);
    assert.deepEqual(events, []);
    await assert.rejects(rpc.call('v4/command', {}), { code: 'unavailable' });
  });
}

test('an expired picker cannot exempt a later oversized response', limit, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { rpc, stdout } = channel(t);
  const expired = assert.rejects(rpc.call('session/resume', {}, { ...picker, timeoutMs: 10 }), { code: 'timeout' });
  t.mock.timers.tick(10);
  await expired;
  const pending = assert.rejects(rpc.call('session/resume', {}, picker), { code: 'invalid_response' });
  stdout.write(resume);
  imageBytes(stdout);
  await pending;
});

test('an unterminated optional response has a hard byte limit', limit, async t => {
  const { rpc, stdout, stdin } = channel(t);
  const pending = assert.rejects(rpc.call('session/resume', {}, picker), { code: 'invalid_response' });
  stdout.write(resume);
  imageBytes(stdout, 63);
  assert.equal(stdin.writable, true);
  imageBytes(stdout, 1);
  assert.equal(stdin.writable, false);
  await pending;
});

test('a stalled oversized line cannot outlive the original picker deadline', limit, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { rpc, stdout, stdin } = channel(t);
  const expired = assert.rejects(rpc.call('session/resume', {}, { ...picker, timeoutMs: 10 }), { code: 'timeout' });
  const command = assert.rejects(rpc.call('v4/command', {}), { code: 'invalid_response' });
  t.mock.timers.tick(9);
  stdout.write(resume);
  imageBytes(stdout);
  assert.equal(stdin.writable, true);
  t.mock.timers.tick(1);
  assert.equal(stdout.listenerCount('data'), 0);
  await Promise.all([expired, command]);
});

test('lifetime cancellation during an oversized response discards the partial line and every pending call',
  limit, async t => {
    const { rpc, stdout, lifetime } = channel(t);
    const aborted = ['session/resume', 'v4/command'].map(method =>
      assert.rejects(rpc.call(method, {}, picker), { code: 'cancelled' }));
    stdout.write(resume);
    imageBytes(stdout);
    lifetime.abort();
    await Promise.all(aborted);
    assert.equal(stdout.listenerCount('data'), 0);
  });
