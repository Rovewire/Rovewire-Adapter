import assert from 'node:assert/strict';
import test from 'node:test';
import { ExchangePanel } from '../src/exchange-client.js';
import { manifest, lanes, resources, type Manifest } from '@rovewire-labs/common/manifest';
import type { GatewayTransport } from '@rovewire-labs/common/gateway-transport';
import type { RemoteUiSettingsController } from '../src/remote-ui.js';

test('reject an old host before discovery', async () => {
  const caps = ['host_session_v1'];
  const transport = { connect: async () => ({ capabilities: caps, identity: 'a'.repeat(64), address: 'b'.repeat(64) }),
    hostExchange: async () => assert.fail('no probe') } as unknown as GatewayTransport;
  let calls = 0;
  const settings = {} as RemoteUiSettingsController;
  await assert.rejects(new ExchangePanel(transport, settings).state(), { code: 'unsupported_capability' });
});
async function sessionPanel() {
  const calls: string[] = [];
  const host = {
    state: 'unknown',
    revision: 0,
    fail: '',
    records: [] as object[],
  };
  const transport = {
    connect: async () => ({ capabilities: ['host_session_v1_r3'],
      identity: 'a'.repeat(64), address: 'b'.repeat(64) }),
    hostExchange: async ({ op, body }: { op: string; body: Record<string, unknown> }) => {
      calls.push(op);
      switch (op) {
        case 'host.describe': return { result: { hosts: [{ host_ref:'host',profile_epoch:'p',operations:{'session.create':{enabled:false}} }] } };
        case 'catalog.list': return { result: {
          workspaces: [{ workspace_id:'ws',label:'ws' }],
          sessions: [{ native_handle: 'native', workspace_id: 'ws' }],
        } };
        case 'session.bind': return {result:{session_id:'session',binding_id:'binding',head:'0',
          manifest:{profile_epoch:'p',operations:{'live.baseline':{enabled:true},'live.pull':{enabled:true}}}}};
        case 'state.read':return {result:{head:'0',profile_epoch:'p',state:host.state,pending:[host.revision]}};
        case 'history.page':return {result:{cut:String(host.revision),records:host.records}};
        case 'live.baseline':return {result:{epoch:'epoch',after:String(host.revision),active:true,attempt_id:'a',
          blocks:[{block_id:'part',order:'0',kind:'text',text:'revision '+host.revision}]}};
        case 'live.pull':
          if (host.fail) throw Object.assign(new Error(host.fail), { code: host.fail });
          assert.equal(body.after, String(host.revision));
          return { result: { epoch: 'epoch', next: String(host.revision), frames: [] } };
        default: return assert.fail('Unexpected operation ' + op);
      }
    },
  } as unknown as GatewayTransport;
  const panel = new ExchangePanel(transport, { read: async () => ({}) } as RemoteUiSettingsController);
  const { sessionRoute } = await panel.state();
  async function request(type: 'open' | 'sync') {
    calls.length = 0;
    const result = await panel.action({ type, sessionRoute, sessionId: 'native' });
    assert.ok('view' in result);
    return result.view as { confirmedCursor: string; running: boolean; drafts: { text: string }[];
      rows: { text: string }[]; projections: { value: string }[]; pending: number[] };
  }
  return { calls, host, request };
}

test('non-busy refreshes still update committed state without consuming hidden live deltas', async () => {
  const { calls, host, request } = await sessionPanel();
  const first = await request('open');
  assert.equal(first.projections[0]?.value, 'unknown');
  assert.deepEqual(first.drafts, []);
  assert.equal(calls.filter(op => op === 'live.baseline').length, 1);
  assert.ok(!calls.includes('live.pull'));
  for (const state of ['unknown', 'idle', 'waiting']) {
    host.state = state;
    host.revision++;
    const view = await request('sync');
    assert.deepEqual([...calls].sort(), ['history.page', 'state.read']);
    assert.equal(view.projections[0]?.value, state);
    assert.equal(view.running, state === 'waiting');
    assert.deepEqual(view.pending, [host.revision]);
    assert.equal(view.confirmedCursor, String(host.revision));
    assert.deepEqual(view.drafts, []);
  }
});

test('resume from a current baseline and keep committed messages ahead of late previews', async () => {
  const { calls, host, request } = await sessionPanel();
  host.state = 'busy';
  assert.equal((await request('open')).drafts[0]?.text, 'revision 0');
  await request('sync');
  assert.deepEqual(calls.filter(op => op.startsWith('live.')), ['live.pull']);
  host.state = 'idle';
  await request('sync');
  host.state = 'busy';
  host.revision = 12;
  assert.equal((await request('sync')).drafts[0]?.text, 'revision 12');
  assert.deepEqual(calls.filter(op => op.startsWith('live.')), ['live.baseline', 'live.pull']);
  host.records = [{ kind: 'message.committed', cursor: '12', payload: { message_id: 'message',
    role: 'assistant', blocks:[{block_id:'part',kind:'text',text:'complete'}] } }];
  const committed = await request('sync');
  assert.deepEqual(committed.drafts, []);
  assert.equal(committed.rows[0]?.text, 'complete');
  host.state = 'idle';
  await request('sync');
  host.records = [];
  host.state = 'busy';
  host.revision++;
  assert.deepEqual((await request('sync')).drafts, []);
});

test('live errors discard tentative frames and never mask a revoked grant', async () => {
  const { calls, host, request } = await sessionPanel();
  host.state = 'busy';
  await request('open');
  host.fail = 'stale_cursor';
  assert.deepEqual((await request('sync')).drafts, []);
  host.fail = 'revoked';
  await assert.rejects(request('sync'), { code: 'revoked' });
  assert.ok(calls.includes('live.baseline'));
  assert.ok(!calls.includes('history.page'));
});

async function attachmentPanel(host: string, content: string[], narrow?: (m: Manifest) => void) {
  const profile = structuredClone(manifest({
    host, adapter: 'test', version: 'test', content,
    enabled: [...resources, 'message.submit', 'catalog.list', 'session.bind', 'state.read', 'history.page'],
    features: { 'message.submit': lanes() },
  }));
  narrow?.(profile);
  let epoch = profile.profile_epoch;
  const transfers: string[] = [];
  const submits: { request_id: string; body: object }[] = [];
  const transport = {
    connect: async () => ({ capabilities: ['host_session_v1_r3'], identity: 'a'.repeat(64), address: 'b'.repeat(64) }),
    hostExchange: async ({ op, body, request_id }: { op: string; body: object; request_id: string }) => {
      switch (op) {
        case 'host.describe': return { result: { hosts: [profile] } };
        case 'catalog.list': return { result: {
          workspaces: [{ workspace_id: 'ws', label: 'workspace' }],
          sessions: [{ native_handle: 'native', workspace_id: 'ws', read_only: false }],
        } };
        case 'session.bind': return { result: { session_id: 's', binding_id: 'b', head: '0', manifest: profile } };
        case 'state.read': return { result: { state: 'idle', profile_epoch: epoch, head: '0' } };
        case 'history.page': return { result: { cut: '0', records: [] } };
        case 'message.submit':
          submits.push({ request_id, body });
          return { result: { receipt: { state: 'queued' } } };
        default: return assert.fail('Unexpected operation ' + op);
      }
    },
    transfer: async (op: string, data: Record<string, string>) => {
      transfers.push(op);
      if (op === 'begin') return { upload_id: data.transfer_id, offset: '0' };
      if (op === 'write') return { next_offset: String(Number(data.offset) + Buffer.from(data.data!, 'base64').length) };
      if (op === 'finish') return { resource_id: data.upload_id };
      if (op === 'grant') return {};
      return assert.fail('Unexpected transfer ' + op);
    },
  } as unknown as GatewayTransport;
  const panel = new ExchangePanel(transport, { read: async () => ({}) } as RemoteUiSettingsController);
  const { sessionRoute } = await panel.state();
  const route = { sessionRoute, sessionId: 'native' };
  const opened = await panel.action({ type: 'open', ...route });
  assert.ok('view' in opened && 'submissionScope' in opened && 'submissionSessionId' in opened);
  const { attachmentLimits } = opened.view as { attachmentLimits: object | null };
  const binding = { ...route, submissionScope: opened.submissionScope, submissionSessionId: opened.submissionSessionId };
  const chunk = (attachment: object, bytes: number, offset = 0) => panel.action({ type: 'attachmentChunk',
    ...binding, attachment, offset, data: Buffer.alloc(bytes).toString('base64') });
  const submit = (attachments: object[]) => panel.action({ type: 'submit', ...binding, requestId: 'request', prompt: 'check', attachments });
  const changeEpoch = () => {
    epoch = 'new-epoch';
    return panel.action({ type: 'sync', ...binding });
  };
  return { transfers, submits, chunk, submit, attachmentLimits, changeEpoch };
}

function image(bytes: number, id = 'a') {
  return { transfer_id: id, sha256: id.repeat(64), name: 'screen.png', media_type: 'image/png', bytes };
}

test('DSH validates the bound transfer limit before uploading and tolerates chunk retry', async () => {
  const host = await attachmentPanel('dsh:local', ['text', 'image'], m => { m.limits.transfer_bytes = 32768; });
  assert.deepEqual(host.attachmentLimits, { image: true, file: false, transferBytes: 32768 });
  await assert.rejects(host.chunk(image(32769), 16384), { code: 'payload_too_large', effect: 'none' });
  await assert.rejects(host.chunk(image(-1), 0), { code: 'invalid_request' });
  await assert.rejects(host.chunk({ ...image(1), media_type: 'application/octet-stream' }, 1), { code: 'unsupported_capability' });
  assert.deepEqual(host.transfers, []);
  const item = image(32768);
  await host.chunk(item, 16384);
  await host.chunk(item, 16384, 16384);
  await host.chunk(item, 16384, 16384);
  await host.submit([item]);
  assert.deepEqual(host.transfers, ['begin', 'write', 'write', 'finish', 'grant']);
  assert.equal(host.submits.length, 1);
});

test('R3 preflight intersects content, operation grants, kinds and live transfer capacity', async () => {
  const restrictions: ((m: Manifest) => void)[] = [
    m => { m.content = ['text']; },
    m => { m.operations['resource.begin']!.kinds = ['file']; },
    m => { m.operations['resource.begin']!.directions = ['read']; },
    m => { m.operations['resource.write']!.enabled = false; },
    m => { m.operations['resource.finish']!.enabled = false; },
    m => { m.operations['message.submit']!.directions = []; },
    m => { m.operations['message.submit']!.modes = ['queue']; },
    m => { m.limits.transfer_bytes = 0; },
    m => { m.limits.transfer_count = 0; },
  ];
  for (const restrict of restrictions) {
    const host = await attachmentPanel('native', ['text', 'image'], restrict);
    await assert.rejects(host.chunk(image(1), 1), { code: 'unsupported_capability', effect: 'none' });
    assert.deepEqual(host.transfers, []);
  }
});

test('changed profile epochs invalidate upload and submit decisions from the previous binding', async () => {
  const host = await attachmentPanel('native', ['text', 'image']);
  const item = image(1);
  await host.chunk(item, 1);
  await host.changeEpoch();
  await assert.rejects(host.chunk(image(1, 'b'), 1), { code: 'unsupported_capability' });
  await assert.rejects(host.submit([item]), { code: 'unsupported_capability' });
  assert.deepEqual(host.transfers, ['begin', 'write', 'finish', 'grant']);
  assert.deepEqual(host.submits, []);
});

test('submission enforces eight items and 16 MiB across all attachment kinds', async () => {
  const host = await attachmentPanel('native', ['text', 'image', 'file']);
  const full = image(8 * 1024 * 1024);
  const extra = { ...image(1, 'c'), media_type: 'application/octet-stream' };
  await assert.rejects(host.submit([full, full, extra]), { code: 'payload_too_large', effect: 'none' });
  await assert.rejects(host.submit(Array(9).fill(extra)), { code: 'payload_too_large', effect: 'none' });
  assert.equal(host.submits.length, 0);
  await host.chunk(extra, 1);
  await host.submit(Array(8).fill(extra));
  assert.equal(host.submits.length, 1);
});

test('Pi can receive images and files through one R3 message', async () => {
  const host = await attachmentPanel('pi:local', ['text', 'image', 'file']);
  assert.deepEqual(host.attachmentLimits, { image: true, file: true, transferBytes: 8388608 });
  const png = image(32769);
  const file = { ...image(3, 'b'), media_type: 'application/octet-stream', name: 'note.txt' };
  await host.chunk(png, 16384);
  await host.chunk(png, 16384, 16384);
  await host.chunk(png, 1, 32768);
  await host.chunk(file, 3);
  await host.submit([png, file]);
  assert.deepEqual(host.submits[0]?.body, { client_message_id: 'request', mode: 'start', content: [
    { id: 'text', type: 'text', text: 'check' },
    { id: '1', type: 'image', resource_id: 'a' },
    { id: '2', type: 'file', resource_id: 'b' },
  ] });
});

test('a file-first draft keeps text first and preserves order within each media kind', async () => {
  const host = await attachmentPanel('pi:local', ['text', 'image', 'file'], m => { m.limits.transfer_count = 1; });
  const file = (id: string) => ({ ...image(1, id), media_type: 'application/octet-stream', name: id + '.txt' });
  const draft = [file('d'), image(1, 'c'), file('b'), image(1, 'a')];
  for (const item of draft) await host.chunk(item, item.bytes);
  await host.submit(draft);
  assert.deepEqual(host.submits[0]?.body, { client_message_id: 'request', mode: 'start', content: [
    { id: 'text', type: 'text', text: 'check' },
    { id: '1', type: 'image', resource_id: 'c' },
    { id: '2', type: 'image', resource_id: 'a' },
    { id: '3', type: 'file', resource_id: 'd' },
    { id: '4', type: 'file', resource_id: 'b' },
  ] });
  assert.deepEqual(draft.map(item => item.transfer_id), ['d', 'c', 'b', 'a']);
});
