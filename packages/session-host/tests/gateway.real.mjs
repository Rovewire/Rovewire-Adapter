// Explicit acceptance only. Run from an isolated, non-Git directory in a
// loopback-only network namespace. ROVEWIRE_GATEWAY_BIN and ROVEWIRE_KIMI_ENTRY
// name the production Gateway and the installed Kimi Code 2.11.0 dist/main.mjs.
// ROVEWIRE_KIMI_ZIP optionally supplies a prebuilt archive from this checkout.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { requiredPath, withManagedGateway } from './gateway-support.mjs';
import { startLoopbackProvider } from './loopback-provider.mjs';
import { createProfile, readToolReply } from './native-profile.mjs';

const selected = { provider_id:'test', model_id:'rovewire-other' };
const output = 'paired-result.txt';
const contents = 'Written by Kimi Code.\n';
const task = 'Read README.md, then write "Written by Kimi Code." with a newline to paired-result.txt.';
const thought = 'Checking the isolated project.';
const reply = 'RW_PAIRED_OK';

function script() {
  const read = readToolReply();
  let step = 0;
  return info => {
    // Ignore ancillary generations such as title suggestions. Only the model
    // conversation with tool declarations may consume the two scripted calls.
    if (!info.tools.length && !info.hasToolResult) return 'Paired acceptance';
    if (step === 0 && !info.hasToolResult) {
      step++;
      return { ...read(info), reasoning:thought };
    }
    if (step === 1 && info.hasToolResult) {
      step++;
      return { tool:{ name:'Write', arguments:{ path:output, content:contents } } };
    }
    return reply;
  };
}

async function exerciseSettings(session) {
  const state = await session('state.read');
  assert.equal(state.controls.can_submit, true);
  assert.partialDeepStrictEqual(state.model, { provider_id:'test', model_id:'rovewire-loopback' });
  const listing = await session('model.list');
  assert.ok(listing.models.some(m => m.provider_id === selected.provider_id &&
    m.model_id === selected.model_id && m.available));
  const modes = await session('permission.list');
  assert.deepEqual(modes.current, state.permissions);
  assert.equal(modes.current.preset_id, 'default');
  assert.deepEqual(modes.items.map(item => [item.id, item.label, item.selectable]), [
    ['default', 'Default', true], ['plan', 'Plan', true], ['auto', 'Auto', true], ['yolo', 'YOLO', true],
  ]);

  async function choose(op, field, body, expected) {
    const before = await session('state.read');
    const match = { profile_epoch:before.profile_epoch, entity_revision:before[field].revision };
    const result = await session(op, { scope:'session', ...body }, match);
    assert.equal(result.receipt.state, 'completed');
    assert.equal(result.scope_effect, 'session');
    assert.notEqual(result.revision, match.entity_revision);
    assert.partialDeepStrictEqual(result.current, { ...expected, source:'effective' });
    assert.deepEqual((await session('state.read'))[field], result.current);
    return result.current;
  }
  const mode = preset_id => choose('permission.select', 'permissions',
    { selection:{ preset_id } }, { preset_id, live:true });
  const thinking = reasoning_effort => choose('reasoning.select', 'model',
    { ...selected, reasoning_effort }, { ...selected, reasoning_effort });
  const model = await choose('model.select', 'model', selected, selected);
  const { models } = await session('model.list');
  const active = models.find(m => m.provider_id === selected.provider_id && m.model_id === selected.model_id);
  assert.deepEqual(active.efforts, ['off', 'on']);
  if (model.reasoning_effort === 'on') await thinking('off');
  await thinking('on');
  // Confirm all agent-defined IDs in a disposable workspace, and return to
  // the native default before issuing any model or filesystem request.
  await mode('auto');
  await mode('yolo');
  await mode('plan');
  await nativeStatus(session);
  await mode('default');
}

function textOf(message, kind = 'text') {
  return message.blocks.filter(block => block.kind === kind).map(block => block.text).join('');
}

async function waitForTurn(session, receipt, onQuestion) {
  let state = await session('state.read');
  const deadline = Date.now() + 45_000;
  while (state.state === 'busy') {
    assert.ok(Date.now() < deadline, 'Native turn did not settle');
    if (state.pending_interactions_summary.blocking) {
      assert.ok(onQuestion, 'Unexpected additional interaction');
      assert.equal(state.controls.can_respond, true);
      await onQuestion(state);
      onQuestion = undefined;
      state = await session('state.read');
    } else {
      state = await session('state.wait', { after:state.revision, timeout_ms:5000 });
    }
  }
  const page = await session('history.page');
  const terminal = page.records.at(-1);
  assert.ok(terminal, 'Missing native turn in Gateway history');
  assert.equal(terminal.kind, 'turn.changed');
  assert.equal(terminal.payload.turn_id, receipt.turn_id);
  const gaps = page.records.filter(r => r.kind === 'gap.recorded').map(r => r.payload.code);
  assert.equal(terminal.payload.status, 'completed',
    'Native turn ended with ' + [terminal.payload.status, ...gaps].join(', '));
  assert.equal(state.state, 'idle');
  assert.ok(!onQuestion, 'Expected a native approval before the file was written');
  return page.records.filter(r => r.kind === 'message.committed').map(r => r.payload);
}

async function nativeStatus(session) {
  // Ask Kimi itself, independently of the adapter's selection acknowledgments.
  const { items } = await session('input.candidates', { kind:'command', query:'status' });
  assert.ok(items.some(item => item.id === 'status'));
  const { profile_epoch, head } = await session('state.read');
  const { receipt } = await session('command.invoke', { command_id:'status', arguments:'' }, { profile_epoch, head });
  const messages = await waitForTurn(session, receipt);
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant']);
  assert.equal(textOf(messages[0]), '/status');
  const status = textOf(messages[1]);
  assert.match(status, /^Model: test\/rovewire-other \(thinking: on\)$/m);
  assert.match(status, /^Mode: plan$/m);
}

async function runTools(session, cwd, call) {
  const { profile_epoch, head } = await session('state.read');
  const id = randomUUID();
  const body = { mode:'start', client_message_id:randomUUID(), content:[{ id:'p', type:'text', text:task }] };
  const submit = () => session('message.submit', body, { profile_epoch, head }, id);
  const admitted = await submit();
  const { receipt } = admitted;
  assert.equal(receipt.state, 'accepted');
  assert.equal(receipt.client_message_id, body.client_message_id);
  assert.deepEqual(await submit(), admitted);
  const file = join(cwd, output);
  const messages = await waitForTurn(session, receipt, async state => {
    const { pending } = await session('interaction.read');
    assert.equal(pending.length, 1);
    const [question] = pending;
    assert.equal(question.turn_id, receipt.turn_id);
    assert.equal(question.attempt_id, receipt.attempt_id);
    assert.match(question.prompt, /paired-result\.txt/);
    assert.deepEqual(question.choices, [
      { id:'approve_once', label:'Approve once' },
      { id:'approve_always', label:'Approve for this session' },
      { id:'reject', label:'Reject' },
    ]);
    const live = await session('live.baseline');
    assert.equal(live.turn_id, receipt.turn_id);
    assert.deepEqual(live.pending_ids, [question.interaction_id]);
    const respond = revision => session('interaction.respond', {
      interaction_id:question.interaction_id, revision, answer:{ value:'approve_once' },
    }, { profile_epoch:state.profile_epoch, interaction_revision:revision });
    await assert.rejects(respond(randomUUID()), { code:'stale_revision' });
    assert.deepEqual((await session('interaction.read')).pending, [question]);
    assert.equal(existsSync(file), false);
    // The test peer chooses the exact one-time option for this specific write.
    const answer = await respond(question.revision);
    assert.equal(answer.receipt.state, 'accepted');
  });
  assert.equal(readFileSync(file, 'utf8'), contents);
  assert.deepEqual((await session('interaction.read')).pending, []);
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'user', 'assistant']);
  const [user, assistant] = messages.slice(-2);
  assert.equal(textOf(user), task);
  assert.equal(textOf(assistant).trim(), reply);
  assert.ok(textOf(assistant, 'reasoning').includes(thought));
  const tools = assistant.blocks.filter(b => b.kind === 'tool_execution').map(b => b.tool);
  assert.deepEqual(tools.map(t => t.status), ['completed', 'completed']);
  assert.match(tools[0].arguments, /README\.md/);
  assert.ok(tools[0].output?.includes(readFileSync(join(cwd, 'README.md'), 'utf8').trim()),
    'Missing native Read output in Gateway history');
  assert.match(tools[1].arguments, /paired-result\.txt/);
  const recovery = await call('request.lookup', {}, { original_request_id:id });
  assert.equal(recovery.found, true);
  assert.deepEqual(recovery.result, admitted);
}

test('managed Rust Gateway → packaged Kimi Code → native ACP tools with simulated provider', {
  timeout:150_000,
}, async t => {
  const entry = requiredPath('ROVEWIRE_KIMI_ENTRY');
  const addresses = Object.values(networkInterfaces()).flat();
  assert.ok(addresses.some(a => a.address === '127.0.0.1') && addresses.every(a => a.internal),
    'Run with only loopback enabled so no CLI background requests can reach the network');
  const root = mkdtempSync(join(process.cwd(), 'rw-gateway-'));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  const provider = await startLoopbackProvider({ reply:script() });
  try {
    const profile = await createProfile({ agent:'kimi-code', entry, root, provider });
    await withManagedGateway(t, { root, entry, profile }, async gateway => {
      const { call, host_ref, version, adapterVersion } = gateway;
      const { hosts, failures } = await call('host.describe');
      assert.deepEqual(failures, []);
      assert.equal(hosts.length, 1);
      assert.equal(version, '2.11.0');
      assert.partialDeepStrictEqual(hosts[0], { host_ref, native_version:version, adapter_version:adapterVersion });
      const opened = await call('session.create', { host_ref, workspace_id:'ws' }, { profile:{} },
        { profile_epoch:hosts[0].profile_epoch });
      for (const op of ['model.select','reasoning.select','permission.select'])
        assert.equal(opened.manifest.operations[op]?.enabled, true, 'Missing native capability on open: ' + op);
      const target = { session_id:opened.session_id, binding_id:opened.binding_id };
      const session = (op, body, match, id) => call(op, target, body, match, id);
      assert.deepEqual((await session('history.page')).records, []);
      await exerciseSettings(session);
      assert.equal(provider.requests.length, 0);
      await runTools(session, profile.cwd, call);
      assert.equal(provider.requests.filter(request => request.toolCalled).length, 2);
      assert.ok(provider.requests.some(request => request.hasToolResult && !request.toolCalled));

      const history = await session('history.page');
      const { profile_epoch } = await session('state.read');
      const released = await session('session.release', {}, { profile_epoch });
      assert.equal(released.receipt.evidence.kind, 'process_exit');
      await gateway.readOnly();
      const reader = await session('state.read');
      assert.equal(reader.controls.can_submit, false);
      assert.equal(reader.model, undefined);
      assert.equal(reader.permissions, undefined);
      await assert.rejects(session('permission.list'), { code:'grant_denied' });
      await assert.rejects(session('message.submit', {
        mode:'start', client_message_id:randomUUID(), content:[{ id:'p', type:'text', text:'Read only' }],
      }, { profile_epoch:reader.profile_epoch, head:reader.head }), { code:'grant_denied' });
      assert.deepEqual(await session('history.page'), history);
    });
  } finally {
    await provider.close();
  }
});
