import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import test from 'node:test';
import { PiHostService } from '../src/host.js';
import { RpcPiRuntime } from '../src/pi/runtime.js';
import { detectPiPackageEntry } from './support/fake-runtime.js';

const cases = [
  { command: '/timed-select', kind: 'select', answer: { value: '1' }, expected: 'Selected: Option B' },
  { command: '/timed', kind: 'confirm', answer: { value: true }, expected: 'Confirmed by user!' },
  { command: '/rpc-input', kind: 'input', answer: { value: 'café' }, expected: 'You entered: café' },
  { command: '/rpc-editor', kind: 'editor', answer: { value: 'one\ntwo' }, expected: 'Editor submitted (2 lines)' },
  { command: '/rpc-input', kind: 'input', answer: { decision: 'cancel' }, expected: 'Input cancelled' }
];

test('real Pi consumes dialog answers in its bundled extensions', {
  skip: process.env.PI_ROVEWIRE_REAL === '1' ? false : 'set PI_ROVEWIRE_REAL=1',
  timeout: 90_000
}, async t => {
  const entry = process.env.PI_ROVEWIRE_PACKAGE ?? (await detectPiPackageEntry()).entry;
  assert.ok(entry, 'set PI_ROVEWIRE_PACKAGE to the installed Pi package entry');
  const dist = dirname(entry);
  const extensions = join(dist, '..', 'examples', 'extensions');
  const root = await mkdtemp(join(tmpdir(), 'pi-dialogs-'));
  const workspace = join(root, 'workspace');
  const agentDir = join(root, 'agent');
  const sessionDir = join(root, 'sessions');
  const peer = 'writer';
  const workspace_id = 'dialogs';
  const requests = new EventEmitter();
  const host = new PiHostService({
    workspaces: [{
      id: workspace_id, title: 'Dialogs', path: workspace,
      read_peers: [peer], continue_peers: [peer], create_peers: [peer]
    }],
    stateDir: join(root, 'state'), agentDir, sessionDir,
    piCli: process.env.PI_ROVEWIRE_CLI ?? join(dist, 'bundle', extname(entry) === '.ts' ? 'cli.ts' : 'cli.js'),
    piPackageEntry: entry,
    extensionPaths: ['timed-confirm.ts', 'rpc-demo.ts'].map(file => join(extensions, file)),
    runtimeFactory: async options => {
      const runtime = await RpcPiRuntime.open({
        ...options,
        env: { PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: sessionDir, HOME: root, USERPROFILE: root }
      });
      runtime.onEvent(record => {
        if (record.type === 'extension_ui_request') requests.emit('dialog:' + record.method);
      });
      return runtime;
    }
  });
  t.after(async () => {
    await host.close();
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([workspace, agentDir, sessionDir].map(path => mkdir(path)));
  const { session_id } = await host.create(peer, { workspace_id, request_id: randomUUID() });
  const target = { workspace_id, session_id, binding_id: randomUUID() };
  const exchange = async (op: string, body: object, binding_id = target.binding_id) => {
    const request_id = randomUUID();
    const reply = await host.exchange(peer, {
      method: 'host_exchange', revision: 3, op, request_id, target:{session_id,binding_id},route:{workspace_id,mode:'continue'},body,
      ...(op==='interaction.respond'?{if_match:{profile_epoch:host.capabilities().profile_epoch,interaction_revision:(body as {revision:string}).revision}}:{})
    }) as {
      request_id: string;
      result?: {
        pending?: Array<{ kind: string; interaction_id: string; revision: string; attempt_id: string }>;
        receipt?: { state: string; receipt_id: string; entity_id: string };
      };
      error?: { code: string };
    };
    assert.equal(reply.request_id, request_id);
    return reply;
  };
  const list = async () => {
    const reply = await exchange('interaction.read',{});
    assert.ok(reply.result?.pending, JSON.stringify(reply.error));
    return reply.result.pending;
  };

  for (const { command, kind, answer, expected } of cases) {
    await t.test(command + ' → ' + expected, async () => {
      const opened = once(requests, 'dialog:' + kind, { signal: AbortSignal.timeout(15_000) });
      const completion = host.submit(peer, session_id, randomUUID(), command, undefined);
      const earlyResult = await Promise.race([opened.then(() => null), completion]);
      assert.equal(earlyResult, null, 'Command ended before its dialog opened');

      const pending = await list();
      assert.equal(pending.length, 1);
      const dialog = pending[0]!;
      assert.equal(dialog.kind, kind);
      const response = { interaction_id: dialog.interaction_id, revision: dialog.revision, answer };
      const foreign = await exchange('interaction.respond', response, randomUUID());
      assert.equal(foreign.error?.code, 'interaction_expired');

      const replies = await Promise.all([
        exchange('interaction.respond', response),
        exchange('interaction.respond', response)
      ]);
      const winner = replies.find(reply => reply.result);
      assert.ok(winner);
      assert.deepEqual(winner.result?.receipt, {
        receipt_id: winner.request_id, state:'accepted',effect:'admitted',entity_id:dialog.interaction_id
      });
      assert.equal(replies.find(reply => reply !== winner)?.error?.code, 'interaction_expired');

      // Pi writes no RPC acknowledgement. Only the extension can generate this result after reading the answer.
      const result = await completion;
      assert.equal(result.outcome, 'completed');
      assert.equal(result.attempt_id, dialog.attempt_id);
      assert.deepEqual(result.events.map(item => item.event), [{ type: 'agent_output', text: expected }]);
      assert.deepEqual(await list(), []);
      assert.equal((await exchange('interaction.respond', response)).error?.code, 'interaction_expired');
    });
  }
});
