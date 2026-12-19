import assert from 'node:assert/strict';
import test from 'node:test';
import { ExchangePanel } from '../src/exchange-client.js';
import type { GatewayTransport } from '../src/gateway-transport.js';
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
    connect: async () => ({ capabilities: ['host_session_v1_r2'],
      identity: 'a'.repeat(64), address: 'b'.repeat(64) }),
    hostExchange: async ({ op, body }: { op: string; body: Record<string, unknown> }) => {
      calls.push(op);
      switch (op) {
        case 'host.describe': return { result: { hosts: [{ host_ref: 'host' }] } };
        case 'catalog.list': return { result: {
          workspaces: [{ workspace_id: 'ws', directions: ['read'] }],
          sessions: [{ native_handle: 'native', workspace_id: 'ws' }],
        } };
        case 'session.bind': return { result: { binding: { session_id: 'session', binding_id: 'binding',
          profile: { epoch: 'profile', features: [{ name: 'live.baseline' }, { name: 'live.pull' }] } } } };
        case 'state.read': return { result: {
          projections: [{ key: 'session.state', value: host.state,
            freshness: host.state === 'unknown' ? 'unknown' : 'authoritative' }],
          pending: [host.revision],
        } };
        case 'history.page': return { result: { cut: String(host.revision), records: host.records } };
        case 'live.baseline': return { result: { epoch: 'epoch', revision: String(host.revision), active: [
          { message_id: 'message', stream_id: 'stream', next_index: 2,
            blocks: [{ id: 'part', type: 'text', text: 'revision ' + host.revision }] },
        ] } };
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
    role: 'assistant', content: [{ type: 'text', text: 'complete' }] } }];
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

async function attachmentPanel(host: string, features: object[], limits: object = {}) {
  const transfers: string[] = [];
  const submits: { request_id: string; body: object }[] = [];
  const transport = {
    connect: async () => ({ capabilities: ['host_session_v1_r2'], identity: 'a'.repeat(64), address: 'b'.repeat(64) }),
    hostExchange: async ({ op, body, request_id }: { op: string; body: object; request_id: string }) => {
      switch (op) {
        case 'host.describe': return { result: { hosts: [{ host_ref: host }] } };
        case 'catalog.list': return { result: {
          workspaces: [{ workspace_id: 'ws', directions: ['read', 'continue'] }],
          sessions: [{ native_handle: 'native', workspace_id: 'ws' }],
        } };
        case 'session.bind': return { result: { binding: { session_id: 's', binding_id: 'b',
          profile: { epoch: '1', limits, features: [
            { name: 'message.submit', modes: [host === 'dsh:local' ? 'queue' : 'start'] }, ...features,
          ] } } } };
        case 'state.read': return { result: { projections: [] } };
        case 'history.page': return { result: { cut: '0', records: [] } };
        case 'message.submit':
          submits.push({ request_id, body });
          return { result: { state: 'queued' } };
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
  const { attachmentLimits } = opened.view as { attachmentLimits: Record<string, number | null> };
  const binding = { ...route, submissionScope: opened.submissionScope, submissionSessionId: opened.submissionSessionId };
  const chunk = (attachment: object, bytes: number, offset = 0) => panel.action({ type: 'attachmentChunk',
    ...binding, attachment, offset, data: Buffer.alloc(bytes).toString('base64') });
  const submit = (attachments: object[]) => panel.action({ type: 'submit', ...binding, requestId: 'request', prompt: 'check', attachments });
  return { transfers, submits, chunk, submit, attachmentLimits };
}

function image(bytes: number, id = 'a') {
  return { transfer_id: id, sha256: id.repeat(64), name: 'screen.png', media_type: 'image/png', bytes };
}

test('old DSH rejects 32 KiB plus one before any upload, including peers missing the limit', async () => {
  for (const limits of [{ inline_image_bytes: 32768 }, {}]) {
    const host = await attachmentPanel('dsh:local', [{ name: 'content.image', directions: ['write'], limits }]);
    assert.equal(host.attachmentLimits.imageBytes, 32768);
    await assert.rejects(host.chunk(image(32769), 16384), { code: 'payload_too_large', effect: 'none' });
    assert.deepEqual(host.transfers, []);
    const item = image(32768);
    await host.chunk(item, 16384);
    await host.chunk(item, 16384, 16384);
    await host.chunk(item, 16384, 16384);
    await host.submit([item]);
    assert.deepEqual(host.transfers, ['begin', 'write', 'write', 'finish', 'grant']);
    assert.equal(host.submits.length, 1);
  }
});

test('per-file, aggregate and count caps apply independently before DSH admission', async () => {
  const host = await attachmentPanel('dsh:local', [
    { name: 'content.image', limits: { image_bytes: 8388608, image_count: 2 } },
  ], { image_bytes: 65536, image_count: 4, file_bytes: 40000 });
  assert.equal(host.attachmentLimits.imageBytes, 65536);
  assert.equal(host.attachmentLimits.imageCount, 2);
  await assert.rejects(host.chunk(image(40001), 16384), { code: 'payload_too_large' });
  await assert.rejects(host.chunk(image(-1), 0), { code: 'invalid_request' });
  assert.equal(host.transfers.length, 0);
  const left = image(40000), right = image(25536, 'b'), extra = image(1, 'c');
  for (const item of [left, right, extra]) {
    for (let offset = 0; offset < item.bytes; offset += 16384) {
      await host.chunk(item, Math.min(16384, item.bytes - offset), offset);
    }
  }
  await assert.rejects(host.submit([left, left]), { code: 'payload_too_large', effect: 'none' });
  await assert.rejects(host.submit([extra, extra, extra]), { code: 'payload_too_large', effect: 'none' });
  assert.equal(host.submits.length, 0);
  await host.submit([left, right]);
  assert.equal(host.submits.length, 1);
});

test('Pi can receive larger images and files without inheriting the legacy DSH cap', async () => {
  const host = await attachmentPanel('pi:local', [{ name: 'content.image' }, { name: 'content.file' }]);
  assert.equal(host.attachmentLimits.imageBytes, 16 * 1024 * 1024);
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
