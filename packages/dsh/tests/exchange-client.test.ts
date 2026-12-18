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
