import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import {
  AGENT_PROFILE_SCHEMA, Config, ConfigError, FULL_ACCESS_WARNING, READ_ONLY_PRESET, RovewirePlugin,
  createRovewirePlugin, resolveConfig, SESSION_EVENT_SCHEMA,
  type Config as PluginConfig, type RovewireConnectionService,
} from '../src/index.js';
import {
  createAttachedGateway, FAKE_ATTEMPT_ID, FAKE_DETAIL_REF, FAKE_DETAIL_SHA256, FAKE_SESSION_ID, FakeCore,
} from '../../common/tests/fixtures/fake-gateway.js';

const DEVICE = {
  id: 'device',
  workspaces: [{ id: 'explicit' }, { id: 'wide', mode: 'unrestricted' as const }],
};
const SELECTION = { deviceId: DEVICE.id, workspaceId: 'explicit', presetId: READ_ONLY_PRESET.id };
type RovewireConnectHost = NonNullable<import('../src/index.js').RovewireHostAdapters['connect']>;
class ScriptedGateway extends FakeCore {}
class MockHost implements RovewireConnectHost {
  entry: Parameters<RovewireConnectHost['registerNavigation']>[0] | undefined;

  registerNavigation(entry: NonNullable<MockHost['entry']>) {
    assert.equal(this.entry, undefined);
    this.entry = entry;
    return () => { this.entry = undefined; };
  }

}

async function boot(core: ScriptedGateway, host: MockHost, extra?: Partial<PluginConfig>) {
  const ctx = new Context();
  const plugin = createRovewirePlugin({ attach: createAttachedGateway(core), connect: host });
  const fiber = ctx.plugin(plugin, { transport: 'gateway', gatewayMode: 'attached',
    storage: 'memory', device: DEVICE, ...extra });
  await fiber;
  const service = ctx.get('rovewire') as RovewireConnectionService;
  return { fiber, service };
}

test('bundle schema preserves defaults and rejects invalid device, profile, and Gateway combinations', async () => {
  const defaults = resolveConfig(Config({}));
  assert.equal(defaults.transport, 'gateway');
  assert.deepEqual(defaults.capabilities, ['host_session_v1_r3']);
  assert.equal(defaults.workspaceExposure.mode, 'whitelist');
  assert.deepEqual(defaults.workspaceExposure.directories, []);
  assert.deepEqual(defaults.permissionPresets, [READ_ONLY_PRESET]);
  assert.throws(() => resolveConfig({ transport: 'gateway', gatewayMode: 'attached', gatewayCommand: 'other' }), ConfigError);
  assert.throws(() => resolveConfig({ device: { ...DEVICE, workspaces: [DEVICE.workspaces[0], DEVICE.workspaces[0]] } }), ConfigError);
  assert.throws(() => resolveConfig({ workspaceExposure: { directories: [{ id: 'a', directory: 'relative' }] } }), ConfigError);
  const preset = { ...READ_ONLY_PRESET, profile: { ...READ_ONLY_PRESET.profile, unknownRequired: true } };
  assert.throws(() => resolveConfig(Config({ permissionPresets: [preset] })), /supported roverire/);

  const ctx = new Context();
  const fiber = ctx.plugin(RovewirePlugin, { transport: 'gateway', gatewayMode: 'attached', storage: 'memory' });
  await assert.rejects(Promise.resolve(fiber), /requires an authenticated Gateway attachment adapter/);
  assert.equal(ctx.reflect.get('rovewire', false), undefined);
});

test('Cordis disable/remove reaps owned Gateway and only detaches shared Gateway', async () => {
  const ctx = new Context();
  const fixture = fileURLToPath(new URL('../../common/tests/fixtures/fake-gateway.js', import.meta.url));
  const config: PluginConfig = { transport: 'gateway', gatewayCommand: process.execPath,
    gatewayArgs: [fixture], storage: 'memory' };
  const owned = ctx.plugin(RovewirePlugin, config);
  await owned;
  try {
    const service = ctx.get('rovewire') as RovewireConnectionService;
    assert.equal(service.pid, undefined);
    await service.gateway!.connect();
    const pid = service.pid;
    assert.ok(pid);
    await owned.dispose();
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    assert.equal(ctx.reflect.get('rovewire', false), undefined);
  } finally {
    await owned.dispose();
  }

  const core = new ScriptedGateway();
  const host = new MockHost();
  const active = await boot(core, host);
  const sharedPlugin = createRovewirePlugin({ attach: createAttachedGateway(core), connect: host });
  try {
    assert.equal(active.service.pid, undefined);
    await active.service.gateway!.connect();
    await active.fiber.dispose();
    assert.equal(host.entry, undefined);
    assert.equal(core.detached, 1);
    assert.equal(await core.handle(JSON.stringify({
      method: 'lookup', request_id: 'unbound',
    })) !== null, true);

    const reenabled = ctx.plugin(sharedPlugin, { transport: 'gateway', gatewayMode: 'attached', storage: 'memory' });
    await reenabled;
    assert.ok(host.entry);
    await reenabled.dispose();
    assert.equal(host.entry, undefined);
    assert.equal(ctx.reflect.get('rovewire', false), undefined);
    assert.equal(core.detached, 1, 'unused activation never opened a Gateway link');
  } finally {
    await active.fiber.dispose();
  }
});

test('executor exposure is explicit, requires enforcement and confirms Full Access separately', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const selected = join(dir, 'selected');
  await mkdir(selected);
  const profile = READ_ONLY_PRESET.profile;
  const core = new ScriptedGateway();
  const host = new MockHost();
  const active = await boot(core, host, { workspaceExposure: { directories: [{ id: 'selected', directory: selected }] } });
  t.after(() => active.fiber.dispose());
  let checks = 0;
  const policy = { canEnforce: async () => { checks += 1; return true; } };
  await assert.rejects(active.service.authorizeWorkspace('other', profile, policy), { code: 'grant_denied' });
  await assert.rejects(active.service.authorizeWorkspace('selected', { ...profile,
    permissions: { ...profile.permissions, approval_policy: 'on_request' } }, policy), { code: 'grant_denied' });
  await assert.rejects(active.service.authorizeWorkspace('selected', { schema: AGENT_PROFILE_SCHEMA,
    software: 'dsh', permissions: { ...profile.permissions, network: true } }, policy), { code: 'grant_denied' });
  assert.equal(checks, 0);
  await assert.rejects(active.service.authorizeWorkspace('selected', profile, { canEnforce: async () => false }),
    /cannot enforce/);
  assert.equal((await active.service.authorizeWorkspace('selected', profile, policy)).directory, selected);

  const wide = await boot(new ScriptedGateway(), new MockHost(), { workspaceExposure: {
    mode: 'unrestricted', directories: [{ id: 'selected', directory: selected }],
  } });
  t.after(() => wide.fiber.dispose());
  await assert.rejects(wide.service.authorizeWorkspace('selected', profile, policy), /explicit confirmation/);
  assert.equal((await wide.service.authorizeWorkspace('selected', profile, {
    ...policy,
    confirmFullAccess: async (notice) => {
      assert.equal(notice.warning, FULL_ACCESS_WARNING);
      assert.equal(notice.scope, 'expose-workspace');
      return true;
    },
  })).mode, 'unrestricted');
});

test('the lifecycle adapter does zero work for ordinary local and mismatched session events', async () => {
  const core = new ScriptedGateway();
  const { fiber, service } = await boot(core, new MockHost());
  let ingress = 0;
  let projection = 0;
  const publish = async () => { projection += 1; ingress += 1; await service.gateway!.connect(); };
  try {
    const binding = { requestId: 'explicit-remote-request', sessionId: FAKE_SESSION_ID };
    const release = service.lifecycle.bind(binding);
    assert.equal(await service.lifecycle.forward(undefined, publish), false);
    assert.equal(await service.lifecycle.forward({ sessionId: binding.sessionId }, publish), false);
    assert.equal(await service.lifecycle.forward({ ...binding, requestId: 'native-local-id' }, publish), false);
    assert.equal(await service.lifecycle.forward({ ...binding, sessionId: FAKE_ATTEMPT_ID }, publish), false);
    assert.deepEqual([projection, ingress, core.calls.length], [0, 0, 0]);
    assert.equal(await service.lifecycle.forward(binding, publish), true);
    release();
    assert.equal(await service.lifecycle.forward(binding, publish), false);
    assert.deepEqual([projection, ingress, core.calls.length], [1, 1, 1]);
    service.lifecycle.bind(binding);
    release(); // A stale disposer cannot revoke the new binding.
    await fiber.dispose();
    assert.equal(await service.lifecycle.forward(binding, publish), false);
    assert.deepEqual([projection, ingress, core.calls.length], [1, 1, 1]);
  } finally {
    await fiber.dispose();
  }
});
