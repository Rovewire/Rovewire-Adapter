import {capabilities} from '../src/dsh-host.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { Context } from '@deepseek-ai/cordis';
import { apply } from '../src/dsh-host.js';
import { DshSubmitJournal } from '../src/dsh-submit-journal.js';

test('a lost reply and adapter restart do not re-admit the same DSH turn', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-submit-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = new DshSubmitJournal(dir);
  await first.init();
  let admitted = 0;
  const admit = async () => ({ accepted: ++admitted > 0 });
  await first.submit('device', 'request-1', 'session', 'same text', admit); // Caller loses the reply.
  const proofs=await readdir(dir);
  assert.equal(proofs.length,1);
  assert.match(proofs[0]!,/^[a-f0-9]{64}$/);
  assert.match(await readFile(join(dir,proofs[0]!),'utf8'),/^[a-f0-9]{64}\naccepted\n$/);
  const restarted = new DshSubmitJournal(dir);
  await restarted.init();
  assert.deepEqual(await restarted.lookup('device', 'request-1', 'session', 'same text'), { accepted: true });
  await assert.rejects(restarted.lookup('device', 'request-1', 'other', 'same text'), { code: 'conflict' });
  await assert.rejects(restarted.lookup('other', 'request-1', 'session', 'same text'), { code: 'gateway_unavailable' });
  assert.deepEqual(await restarted.submit('device', 'request-1', 'session', 'same text', admit), { accepted: true });
  assert.equal(admitted, 1);
  await assert.rejects(restarted.submit('device', 'request-1', 'session', 'different text', admit), { code: 'conflict' });
  await restarted.submit('device', 'request-2', 'session', 'same text', admit);
  assert.equal(admitted, 2);
});

test('a pending or uncertain admission is not invoked twice', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-submit-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const journal = new DshSubmitJournal(dir);
  await journal.init();
  let markStarted!: () => void;
  let rejectAdmission!: (reason: Error) => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const finish = new Promise<{ accepted: boolean }>((_, reject) => { rejectAdmission = reject; });
  const first = journal.submit('peer', 'request', 'session', 'text', () => { markStarted(); return finish; });
  const outcome = assert.rejects(first, { code: 'gateway_unavailable' });
  await started;
  const never = async () => { assert.fail('admission must not be invoked again'); };
  try {
    await assert.rejects(journal.submit('peer', 'request', 'session', 'text', never), { code: 'gateway_unavailable' });
  } finally {
    rejectAdmission(new Error('unknown after admission'));
  }
  await outcome;
  const restarted = new DshSubmitJournal(dir);
  await assert.rejects(restarted.submit('peer', 'request', 'session', 'text', never), { code: 'gateway_unavailable' });
});

test('the authenticated DSH adapter replays a stored admission on the original ID', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-host-submit-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = 'a'.repeat(64);
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  const calls: unknown[] = [];
  async function start() {
    const reserve = createServer();
    reserve.listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const address = reserve.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');
    const { port } = address;
    await new Promise<void>((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()));
    const cleanup: Array<() => void> = [];
    const ctx = {
      fiber: { effect(fn: () => () => void) { cleanup.push(fn()); } },
      workspaceRegistry: { list: () => [{id:'ws',path:'workspace',sessionIds:['test-session']}] },
      sessionQuery: { observeSession: async () => ({header:{},events:[],[Symbol.dispose]() {}}) },
      sessionController: { async prompt(input: unknown) { calls.push(input); return { accepted: true }; } },
      logger: () => ({ warn() {} }),
    } as unknown as Context;
    const close = () => { for (const dispose of cleanup.splice(0)) dispose(); };
    t.after(close);
    await apply(ctx, { port, tokenFile });
    return {
      close,
      async submit(requestId: string) {
        const command = { op: 'host_exchange', exchange: {
          method: 'host_exchange', revision: 3, op: 'message.submit', request_id: requestId,
          target: { session_id: 'test-session', binding_id:'bound'},route:{workspace_id:'ws',mode:'continue'},if_match:{profile_epoch:capabilities().profile_epoch,head:'0'},
          body: { client_message_id: 'echo', mode: 'start', content: [{id:'t',type:'text',text:'same text'}] },
        }};
        const frame = Buffer.from(JSON.stringify({token, peer:'b'.repeat(64), revision:3, command}));
        const length = Buffer.alloc(4);
        length.writeUInt32BE(frame.length);
        const socket = connect({ port, host: '127.0.0.1' });
        socket.end(Buffer.concat([length, frame]));
        const chunks: Buffer[] = [];
        for await (const chunk of socket) chunks.push(chunk as Buffer);
        const reply = Buffer.concat(chunks);
        assert.equal(reply.readUInt32BE(), reply.length - 4);
        return JSON.parse(reply.subarray(4).toString()) as unknown;
      },
    };
  }
  const first = await start();
  await first.submit('cc112233-4455-4677-8899-aabbccddeeff'); // No reply delivered to the caller's UI.
  first.close();
  const restarted = await start();
  assert.match(JSON.stringify(await restarted.submit('cc112233-4455-4677-8899-aabbccddeeff')), /queued/);
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(await restarted.submit('dd112233-4455-4677-8899-aabbccddeeff')), /queued/);
  assert.equal(calls.length, 2);
});

test('disabling a connector only cancels its own current native turn', async () => {
  const { TurnOrigins } = await import('../src/dsh-host.js');
  const origins = new TurnOrigins();
  const event = (type: string, rpcId = '') => ({ type, seq: 0, data: { source: { kind: 'user', rpcId } } });
  const turns = {
    mine: [event('turn/start'), event('user/message', 'panel')],
    terminal: [event('turn/start'), event('user/message', 'panel'), event('turn/end'),
      event('turn/start'), event('user/message', 'native'), event('user/message', 'panel')],
    missing: [event('turn/start')],
  };
  const stopped: string[] = [];
  for (const id of Object.keys(turns)) origins.register(id, 'panel');
  const services = {
    agents: { get(id: keyof typeof turns) {
      return { status: 'running', session: { id, seq: turns[id].length, snapshotEvents: () => turns[id] } };
    } },
    sessionController: { cancel({sessionId}: {sessionId: string}) { stopped.push(sessionId); } },
  };
  origins.stopOwned(services as unknown as Parameters<typeof origins.stopOwned>[0]);
  assert.deepEqual(stopped, ['mine']);
  assert.equal(origins.source('terminal', turns.terminal), 'native');
});
