import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PiRpcProcess } from '../src/pi/rpc.js';
import { RpcPiRuntime } from '../src/pi/runtime.js';

function mockPi(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = Object.assign(new EventEmitter(), {
    pid: 42,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: t.mock.fn((_signal: string): boolean => true)
  });
  t.mock.method(childProcess, 'spawn', () => child);
  function reply(data: unknown) {
    const { id, type } = JSON.parse(child.stdin.read().toString());
    return JSON.stringify({ type: 'response', id, command: type, success: true, data });
  }
  return { child, reply };
}

test('Pi drains the last response and settlement before publishing exit', async (t) => {
  const { child, reply } = mockPi(t);
  const rpc = new PiRpcProcess({ cli: 'pi', cwd: '/workspace' });
  const events: string[] = [];
  rpc.onEvent((record) => events.push(record.type));
  rpc.on('exit', () => events.push('exit'));
  const settled = rpc.waitForSettled();
  const prompt = rpc.prompt('hello');
  const frame = reply({ disposition: 'started' });
  child.stdout.write(frame.slice(0, -1));
  child.emit('exit', 0, null);
  const blocked = assert.rejects(rpc.stats(), /has exited/);
  child.stdout.write(frame.slice(-1) + '\r\n{"type":"agent_settled"}\n');
  child.stderr.write('final diagnostic');
  child.emit('close', 0, null);

  assert.deepEqual(events, ['response', 'agent_settled', 'exit']);
  await blocked;
  assert.deepEqual(await prompt, { disposition: 'started' });
  assert.deepEqual(await settled, { type: 'agent_settled' });
  assert.deepEqual(await rpc.waitForSettled(1000, 0), await settled);
  assert.equal(rpc.stderr(), 'final diagnostic');
  assert.deepEqual(await rpc.exit(), { code: 0, signal: null });
  assert.deepEqual(await rpc.close(), await rpc.exit());
});

test('inherited Pi pipes have a bounded drain and cannot trigger another kill', async (t) => {
  const { child, reply } = mockPi(t);
  const rpc = new PiRpcProcess({ cli: 'pi', cwd: '/workspace' });
  const exited = t.mock.fn();
  rpc.on('exit', exited);
  const pending = assert.rejects(rpc.getState(), /signal SIGTERM/);
  const waiting = assert.rejects(rpc.waitForSettled(), /signal SIGTERM/);
  child.stdout.write(reply({ sessionId: 'unterminated' }));
  const closing = rpc.close(10);
  child.emit('exit', null, 'SIGTERM');
  t.mock.timers.tick(10);
  await setImmediate();
  assert.equal(child.kill.mock.callCount(), 0);
  assert.equal(exited.mock.callCount(), 0);
  assert.equal(child.stdout.destroyed, false);
  child.stderr.write('held open');
  t.mock.timers.tick(490);

  assert.deepEqual(await closing, { code: null, signal: 'SIGTERM' });
  await Promise.all([pending, waiting]);
  await assert.rejects(rpc.waitForSettled(), /signal SIGTERM/);
  assert.equal(child.stdin.destroyed, true);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  child.emit('close', null, 'SIGTERM');
  assert.equal(exited.mock.callCount(), 1);
});

test('a confirmed signal wins when the last read overlaps the kill deadline', async (t) => {
  const { child, reply } = mockPi(t);
  const rpc = new PiRpcProcess({ cli: 'pi', cwd: '/workspace' });
  const pending = rpc.stats();
  const frame = reply({ tokens: 7 });
  const closing = rpc.close(10);
  t.mock.timers.tick(10);
  await setImmediate();
  assert.deepEqual(child.kill.mock.calls[0]?.arguments, ['SIGKILL']);
  t.mock.timers.tick(999);
  child.emit('exit', null, 'SIGKILL');
  child.stdin.emit('error', new Error('write EPIPE'));
  t.mock.timers.tick(1);
  await setImmediate();
  child.stdout.write(frame + '\n');
  child.emit('close', null, 'SIGKILL');
  assert.deepEqual(await pending, { tokens: 7 });
  assert.deepEqual(await closing, { code: null, signal: 'SIGKILL' });
});

for (const failure of ['error', 'throw'] as const) {
  test('Pi retains the runtime when kill fails via ' + failure, async (t) => {
    const { child, reply } = mockPi(t);
    child.kill.mock.mockImplementation(() => {
      const error = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      if (failure === 'throw') throw error;
      child.emit('error', error);
      return false;
    });
    const opening = RpcPiRuntime.open({
      piCli: 'pi', workspace: '/workspace', agentDir: '/agent', sessionDir: '/sessions'
    });
    child.stdout.write(reply({ sessionId: 'active' }) + '\n');
    const runtime = await opening;
    const exited = t.mock.fn();
    runtime.onExit(exited);
    const pending = runtime.stats();
    const frame = reply({ tokens: 3 });
    const closing = assert.rejects(runtime.close(), { code: 'outcome_unknown' });
    t.mock.timers.tick(5000);
    await setImmediate();
    assert.equal(child.kill.mock.callCount(), 1);
    assert.deepEqual(child.kill.mock.calls[0]?.arguments, ['SIGKILL']);
    t.mock.timers.tick(1000);
    await closing;

    assert.equal(exited.mock.callCount(), 0);
    assert.equal(child.stdout.destroyed, false);
    assert.equal(child.stderr.destroyed, false);
    child.stdout.write(frame + '\n');
    assert.deepEqual(await pending, { tokens: 3 });
    child.emit('exit', 17, null);
    child.emit('close', 17, null);
    await runtime.close();
    assert.equal(exited.mock.callCount(), 1);
  });
}

test('Pi startup failure without pipes reports the native error and settles exit once', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = Object.assign(new EventEmitter(), { exitCode: -24, signalCode: null });
  t.mock.method(childProcess, 'spawn', () => child);
  const rpc = new PiRpcProcess({ cli: 'pi', cwd: '/workspace' });
  const exited = t.mock.fn();
  rpc.on('exit', exited);
  const state = assert.rejects(rpc.getState(), /spawn pi EMFILE/);
  child.emit('error', new Error('spawn pi EMFILE'));
  await state;
  assert.deepEqual(await rpc.close(), { code: -24, signal: null });
  child.emit('close', -24, null);
  assert.equal(exited.mock.callCount(), 1);
});

test('a failed initialization hands the still-live Pi runtime back to its lease owner', async t => {
  const {child, reply} = mockPi(t);
  const retained = t.mock.fn((_runtime: import('../src/pi/runtime.js').PiRuntime) => {});
  const failed = assert.rejects(RpcPiRuntime.open({
    piCli: 'pi', workspace: '/workspace', agentDir: '/agent', sessionDir: '/sessions',
    onExitPending: retained
  }), {code:'outcome_unknown'});
  child.stdout.write(reply({}) + '\n');
  await setImmediate();
  assert.ok(child.stdin.writableEnded);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(child.kill.mock.callCount(), 1);
  t.mock.timers.tick(1000);
  await failed;
  assert.equal(retained.mock.callCount(), 1);
  const runtime = retained.mock.calls[0]!.arguments[0];
  const exited = t.mock.fn();
  runtime.onExit(exited);
  assert.equal(exited.mock.callCount(), 0);
  child.emit('exit', 1, null);
  child.emit('close', 1, null);
  await runtime.close();
  assert.equal(exited.mock.callCount(), 1);
});

test('shutdown interrupts the initial Pi state read and waits for process exit', async t => {
  const {child} = mockPi(t);
  const controller = new AbortController();
  const retained = t.mock.fn();
  const failure = assert.rejects(RpcPiRuntime.open({
    piCli:'pi', workspace:'/workspace', agentDir:'/agent', sessionDir:'/sessions',
    startupSignal:controller.signal, onExitPending:retained
  }), {name:'AbortError'});
  assert.ok(child.stdin.readableLength);
  controller.abort();
  await setImmediate();
  assert.equal(child.stdin.writableEnded, true);
  assert.equal(child.kill.mock.callCount(), 0);
  child.emit('exit', 0, null);
  child.emit('close', 0, null);
  await failure;
  assert.equal(retained.mock.callCount(), 0);
});
