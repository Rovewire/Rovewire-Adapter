import assert from 'node:assert/strict';
import test from 'node:test';
import { ExchangePanel } from '../src/exchange-client.js';
import type { GatewayTransport } from '../src/gateway-transport.js';
import type { RemoteUiSettingsController } from '../src/remote-ui.js';

test('select a configured legacy reader before discovery and never change routes for a pending write', async () => {
  const caps = ['host_session_v1'];
  const transport = { connect: async () => ({ capabilities: caps, identity: 'a'.repeat(64), address: 'b'.repeat(64) }),
    hostExchange: async () => assert.fail('no probe') } as unknown as GatewayTransport;
  let calls = 0;
  const settings = {} as RemoteUiSettingsController;
  const panel = new ExchangePanel(transport, settings, {
    state: async () => ({ selected: 'legacy' }), action: async () => ({ n: ++calls }), failure: () => ({})
  });
  await assert.rejects(new ExchangePanel(transport, settings).state(), { code: 'unsupported_capability' });
  const { sessionRoute, ...legacy } = await panel.state();
  assert.equal(typeof sessionRoute, 'string');
  assert.deepEqual(legacy, { selected: 'legacy' });
  assert.deepEqual(await panel.action({ type: 'sync' }), { n: 1 });
  caps.push('host_session_v1_r2');
  await assert.rejects(panel.action({ type: 'submit' }), { code: 'outcome_unknown' });
  assert.equal(calls, 1);
});

test('only catalog refresh can change routes; stale actions cannot follow a downgrade or a new endpoint', async () => {
  let address = 'b'.repeat(64);
  const capabilities = ['host_session_v1'];
  const transport = {
    connect: async () => ({ capabilities, identity: 'a'.repeat(64), address }),
    hostExchange: async ({ op }: { op: string }) => {
      assert.equal(op, 'host.describe');
      return { result: { hosts: [] } };
    },
  } as unknown as GatewayTransport;
  const calls: unknown[] = [];
  const panel = new ExchangePanel(transport, { read: async () => ({}) } as RemoteUiSettingsController, {
    state: async () => ({ selected: 'legacy' }),
    action: async body => { calls.push(body.type); return { status: 'ok', summary: { sessionId: body.sessionId } }; },
    failure: () => ({}),
  });
  const old = (await panel.state()).sessionRoute;
  const stale = { type: 'submit', sessionId: 'session', requestId: 'pending', sessionRoute: old };
  capabilities.push('host_session_v1_r2');
  await assert.rejects(panel.action(stale), /Refresh the session list/);
  const r2 = (await panel.state()).sessionRoute;
  assert.notEqual(old, r2);
  assert.equal((await panel.state()).sessionRoute, r2);
  await assert.rejects(panel.action(stale), { code: 'outcome_unknown' });
  capabilities.pop();
  const legacy = (await panel.state()).sessionRoute;
  await assert.rejects(panel.action(stale), { code: 'outcome_unknown' });
  await assert.rejects(panel.action({ ...stale, sessionRoute: r2 }), { code: 'outcome_unknown' });
  await assert.rejects(panel.action({ ...stale, sessionRoute: undefined }), { code: 'outcome_unknown' });
  await assert.rejects(panel.action({ ...stale, sessionRoute: legacy }), { code: 'outcome_unknown' });
  await panel.action({ type: 'open', sessionId: 'session', sessionRoute: legacy });
  await panel.action({ type: 'sync', sessionId: 'session', sessionRoute: legacy });
  address = 'c'.repeat(64);
  await assert.rejects(panel.action({ ...stale, sessionRoute: legacy }), { code: 'outcome_unknown' });
  const refreshed = (await panel.state()).sessionRoute;
  await assert.rejects(panel.action({ ...stale, sessionRoute: legacy }), { code: 'outcome_unknown' });
  await panel.action({ type: 'open', sessionId: 'session', sessionRoute: refreshed });
  assert.deepEqual(calls, ['open', 'sync', 'open']);
});
