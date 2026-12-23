import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import {
  AGENT_PROFILE_SCHEMA, FULL_ACCESS_WARNING, READ_ONLY_PRESET,
  createRovewirePlugin, type AgentPermissionPreset, type RovewireConnectionService,
} from '../src/index.js';
import { createAttachedGateway, FAKE_ATTEMPT_ID, FAKE_DETAIL_REF, FAKE_SESSION_ID, FakeCore } from '../../common/tests/fixtures/fake-gateway.js';

const DEVICE = {
  id: 'device',
  label: 'Fixture device',
  workspaces: [
    { id: 'explicit', label: 'Explicit', ceiling: { software: 'dsh', workspaceWrite: true, network: true } },
    { id: 'wide', label: 'Wide', mode: 'unrestricted' as const, ceiling: { software: 'dsh', workspaceWrite: true, network: true } },
  ],
};
const FULL_ACCESS: AgentPermissionPreset = {
  id: 'full-access',
  label: 'Full access',
  profile: {
    schema: AGENT_PROFILE_SCHEMA,
    software: 'dsh',
    permissions: { workspace_write: true, network: true, approval_policy: 'never' },
  },
};

class ScriptedGateway extends FakeCore {}
async function boot(core: FakeCore, dir: string) {
  const ctx = new Context();
  const plugin = createRovewirePlugin({ attach: createAttachedGateway(core) });
  const fiber = ctx.plugin(plugin, {
    transport: 'gateway', gatewayMode: 'attached', storage: 'memory',
    device: DEVICE, permissionPresets: [READ_ONLY_PRESET, FULL_ACCESS], replicaPath: dir,
  });
  await fiber;
  const service = ctx.get('rovewire') as RovewireConnectionService;
  return { fiber, service };
}

test('settings enforce explicit unrestricted confirmation, directory validation, and persistence', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rovewire-settings-'));
  const exposed = await mkdtemp(join(tmpdir(), 'rovewire-exposed-'));
  t.after(() => Promise.all([rm(dir, { recursive: true, force: true }), rm(exposed, { recursive: true, force: true })]));
  const core = new ScriptedGateway();
  const first = await boot(core, dir);
  t.after(() => first.fiber.dispose());
  const settings = first.service.uiSettings!;
  assert.equal((await settings.read()).workspaceExposure.mode, 'whitelist');

  const denied = await settings.update({ workspaceExposure: { mode: 'unrestricted', directories: [] } });
  assert.equal(denied.status, 'confirmation_required');
  assert.equal(denied.status === 'confirmation_required' ? denied.warning : '', FULL_ACCESS_WARNING);
  const allowed = await settings.update({ workspaceExposure: { mode: 'unrestricted', directories: [] } }, { confirmed: true });
  assert.equal(allowed.status, 'ok');

  const added = await settings.addDirectory(exposed, 'Exposed fixture');
  assert.equal(added.status, 'ok');
  const entry = added.status === 'ok' ? added.settings.workspaceExposure.directories[0] : undefined;
  assert.ok(entry);
  assert.equal(entry?.directory, exposed);
  const removed = await settings.removeDirectory(entry!.id);
  assert.equal(removed.workspaceExposure.directories.length, 0);

  await first.fiber.dispose();
  const second = await boot(core, dir);
  t.after(() => second.fiber.dispose());
  const reloaded = await second.service.uiSettings!.read();
  assert.equal(reloaded.workspaceExposure.mode, 'unrestricted');
  assert.equal(reloaded.replicaPath, dir);
});
