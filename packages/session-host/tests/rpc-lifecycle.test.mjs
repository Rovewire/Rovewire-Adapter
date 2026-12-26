import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { connect } from '../acp.mjs';
import { StdioRpc } from '../rpc.mjs';
import { ZCodeRpc } from '../zcode-rpc.mjs';

const MiB = 1024 * 1024;
const limit = { timeout:10000 };

// Order exit, stdout and write failures independently. A real OS pipe cannot
// reliably force all of these orderings, even with a child that exits at once.
function pipes() {
  const stdout = new PassThrough();
  const stdin = Object.assign(new EventEmitter(), {
    writableLength:0, writes:0, writable:true,
    write(line, done) {
      this.writes++;
      this.bytes = Buffer.byteLength(line);
      done?.();
      return true;
    },
    end() { this.writable = false; },
    destroy() { this.destroyed = true; },
  });
  const child = Object.assign(new EventEmitter(), {
    pid:123, exitCode:null, signalCode:null, stdout, stdin, kill:assert.fail,
  });
  function exit() {
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    child.emit('exit', 0, null);
  }
  return { child, stdin, stdout, exit };
}

function channel(t, Rpc) {
  const lifetime = new AbortController();
  const { child, stdin, stdout, exit } = pipes();
  const events = [];
  const options = {
    command:process.execPath, args:[], env:{}, cwd:process.cwd(), signal:lifetime.signal,
    onNotification:(_, data) => events.push(data), onRequest:() => events.push('unexpected request'),
  };
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  let rpc;
  try { rpc = new Rpc(options, data => events.push(data)); }
  finally { spawn.mock.restore(); }
  t.after(() => { exit(); return rpc.close(); });
  const frame = message => JSON.stringify(Rpc === StdioRpc ? { jsonrpc:'2.0', ...message } : message) + '\n';
  return { rpc, lifetime, child, stdin, stdout, events, exit, frame };
}

for (const [name, Rpc] of [['ACP', StdioRpc], ['ZCode', ZCodeRpc]]) {
  const method = Rpc === StdioRpc ? 'session/prompt' : 'v4/command';

  test(name + ' drains a split final reply and notifications after root exit, with no new writes', limit, async t => {
    const {rpc, lifetime, stdin, stdout, events, exit, frame} = channel(t, Rpc);
    const result = rpc.call(method, {}, {
      onDispatch:() => events.push('queued'), onResult:value => events.push(value),
    });
    assert.deepEqual(events, ['queued']);
    const notification = Rpc === StdioRpc ? 'session/update' : 'v4/conversation/frame';
    const output = Buffer.from(frame({method:notification, params:'before'}) +
      frame({id:1, result:'完成'}) +
      frame({id:7, method:Rpc === StdioRpc ? 'session/request_permission' : 'session/readReplyLanguage'}) +
      frame({method:notification, params:'after'}));
    const split = output.indexOf(Buffer.from('完')) + 1;
    stdout.write(output.subarray(0, split));
    exit();
    assert.equal(stdout.destroyed, false);
    await assert.rejects(rpc.call(method, {}, {onDispatch:assert.fail}), {code:'unavailable'});
    stdout.end(output.subarray(split));
    assert.equal(await result, '完成');
    await rpc.exited;
    assert.deepEqual(events, ['queued', 'before', '完成', 'after']);
    assert.equal(stdin.writes, 1);
    assert.equal(stdout.destroyed, true);
    assert.equal(getEventListeners(lifetime.signal, 'abort').length, 0);
  });

  test(name + ' bounds inherited stdout and never accepts a partial final line', limit, async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const {rpc, lifetime, stdout, exit, frame} = channel(t, Rpc);
    const pending = assert.rejects(rpc.call(method, {}, {onResult:assert.fail}), {code:'unavailable'});
    exit();
    stdout.write(frame({id:1, result:'missing delimiter'}).trimEnd());
    t.mock.timers.tick(1000);
    await pending;
    await rpc.exited;
    assert.equal(stdout.destroyed, true);
    assert.equal(stdout.listenerCount('data'), 0);
    assert.equal(getEventListeners(lifetime.signal, 'abort').length, 0);
  });

  test(name + ' lifetime abort during final drain releases the pipe immediately', limit, async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const {rpc, lifetime, stdout, exit} = channel(t, Rpc);
    const pending = assert.rejects(rpc.call(method, {}), {code:'cancelled'});
    exit();
    lifetime.abort();
    await pending;
    await rpc.exited;
    assert.equal(stdout.destroyed, true);
    t.mock.timers.tick(5000);
  });

  test(name + ' a failed signal during shutdown neither crashes nor substitutes for exit', limit, async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const {rpc,child,exit} = channel(t,Rpc);
    const sent = [];
    child.kill = signal => {
      sent.push(signal);
      if (signal === 'SIGTERM') throw new Error('signal failed');
      return false;
    };
    let released = false;
    const closing = rpc.close().then(() => { released = true; });
    t.mock.timers.tick(4000);
    await Promise.resolve();
    assert.deepEqual(sent,['SIGTERM','SIGKILL']);
    assert.equal(released,false);
    exit();
    await closing;
    assert.equal(released,true);
  });

  test(name + ' stdout EOF alone does not settle process ownership', limit, async t => {
    const {rpc, stdout, exit} = channel(t, Rpc);
    let released = false;
    const done = rpc.exited.then(() => { released = true; });
    const result = assert.rejects(rpc.call(method, {}), {code:'unavailable'});
    stdout.end();
    await result;
    assert.equal(released, false);
    exit();
    await done;
    assert.equal(released, true);
  });

  test(name + ' dispatch is synchronous on a queued write even when the stream later fails', limit, async t => {
    const {rpc, stdin, events, exit} = channel(t, Rpc);
    stdin.write = () => { events.push('write'); return false; };
    const result = rpc.call(method, {}, {onDispatch:() => events.push('dispatch')});
    assert.deepEqual(events, ['write', 'dispatch']);
    const failed = assert.rejects(result, {code:'unavailable'});
    stdin.emit('error', new Error('broken pipe'));
    exit();
    await failed;
    assert.deepEqual(events, ['write', 'dispatch']);
  });

  test(name + ' pre-abort, queue overflow and synchronous write errors never dispatch', limit, async t => {
    const {rpc, stdin} = channel(t, Rpc);
    let dispatched = 0;
    const onDispatch = () => dispatched++;
    await assert.rejects(rpc.call(method, {}, {onDispatch, signal:AbortSignal.abort()}), {code:'cancelled'});
    stdin.writable = false;
    await assert.rejects(rpc.call(method, {}, {onDispatch}), {code:'unavailable'});
    stdin.writable = true;
    stdin.writableLength = 32 * MiB;
    await assert.rejects(rpc.call(method, {}, {onDispatch}), {
      code:Rpc === StdioRpc ? 'backpressure' : 'unavailable',
    });
    assert.equal(stdin.writes, 0);
    stdin.writableLength = 0;
    stdin.write = () => { throw new Error('synchronous failure'); };
    await assert.rejects(rpc.call(method, {}, {onDispatch}));
    assert.equal(dispatched, 0);
  });
}

test('ZCode can apply a last command ACK and terminal frame before exit recovery', limit, async t => {
  const {rpc, events, stdout, exit, frame} = channel(t, ZCodeRpc);
  const command = rpc.call('v4/command', {type:'sendText'}).then(ack => ack.status);
  const admission = command.then(status => events.push(status));
  const recovery = rpc.exited.then(() => events.push('exit'));
  exit();
  stdout.write(frame({method:'v4/conversation/frame', params:'terminal'}) +
    frame({id:1, result:{status:'accepted'}}));
  // Deliver EOF before the command continuation has had a turn to run.
  stdout.emit('end');
  await Promise.all([admission, recovery]);
  assert.deepEqual(events, ['terminal', 'accepted', 'exit']);
});

test('ACP prompt cancellation after exit preserves the final success reply', limit, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {child, stdin, stdout, exit} = pipes();
  t.mock.method(childProcess, 'spawn', () => child);
  const reply = (id, result) => JSON.stringify({jsonrpc:'2.0', id, result}) + '\n';
  const connecting = connect({agent:'opencode', command:process.execPath, args:[], env:{}, cwd:process.cwd()});
  stdout.write(reply(1, {protocolVersion:1}));
  const driver = await connecting;
  t.after(() => { exit(); return driver.close(); });
  const opening = driver.open();
  stdout.write(reply(2, {sessionId:'s'}));
  await opening;

  const cancel = new AbortController();
  const pending = driver.prompt({text:'work', signal:cancel.signal});
  stdout.write(reply(3, {stopReason:'end_turn'}).slice(0, -1));
  exit();
  cancel.abort();
  // Let the rejected cancel write reach its handler before the delimiter.
  setImmediate(() => stdout.end('\n'));
  assert.deepEqual(await pending, {stopReason:'end_turn'});
  await driver.exited;
  assert.equal(stdin.writes, 3);
});

test('ACP admits two maximum-size images in one prompt with a bounded queue', limit, async t => {
  const {rpc, stdin, stdout, frame} = channel(t, StdioRpc);
  const image = {type:'image', mimeType:'image/png', data:'A'.repeat(4 * Math.ceil(8 * MiB / 3) - 1) + '='};
  let dispatched = 0;
  const onDispatch = () => dispatched++;
  const params = {prompt:[{type:'text', text:'inspect'}, image, image]};
  const result = rpc.call('session/prompt', params, {onDispatch});
  assert.equal(dispatched, 1);
  assert.ok(stdin.bytes > 16 * MiB && stdin.bytes <= 24 * MiB + 1);
  stdin.writableLength = 24 * MiB;
  await assert.rejects(rpc.call('session/prompt', {prompt:[{...image, data:'YQ=='}]}, {onDispatch}),
    {code:'backpressure'});
  stdout.write(frame({id:1, result:{stopReason:'end_turn'}}));
  assert.deepEqual(await result, {stopReason:'end_turn'});
  assert.equal(stdin.writes, 1);
  assert.equal(dispatched, 1);
});

test('only ACP image prompts get the larger outbound budget', limit, async t => {
  const {rpc, stdin} = channel(t, StdioRpc);
  const data = 'A'.repeat(8 * MiB);
  const image = {type:'image', mimeType:'image/png', data};
  let dispatched = 0;
  for (const [method, prompt] of [
    ['session/prompt', [{type:'text', text:data}]],
    ['session/load', [image]],
    ['session/prompt', [image, image, image]],
  ]) {
    await assert.rejects(rpc.call(method, {prompt}, {onDispatch:() => dispatched++}), {code:'payload_too_large'});
  }
  assert.equal(stdin.writes, 0);
  assert.equal(dispatched, 0);
});

test('ZCode retains its outbound frame limit without signalling dispatch', limit, async t => {
  const {rpc, stdin} = channel(t, ZCodeRpc);
  let dispatched = 0;
  await assert.rejects(rpc.call('v4/command', {text:'A'.repeat(16 * MiB)}, {onDispatch:() => dispatched++}),
    {code:'payload_too_large'});
  assert.equal(stdin.writes, 0);
  assert.equal(dispatched, 0);
});
