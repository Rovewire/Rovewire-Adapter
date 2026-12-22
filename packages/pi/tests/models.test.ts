import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { PiHostService, type PiHostConfig } from '../src/host.js';
import { readPiModelDirectory, type PiModelChoice } from '../src/pi/models.js';
import {
  FakeRuntimeFactory,
  createTestEnvironment,
  detectPiPackageEntry,
  type TestEnvironment
} from './support/fake-runtime.js';

const pi = await detectPiPackageEntry();
const needsPi = pi.entry ? false : (pi.reason ?? 'missing @earendil-works/pi-coding-agent');

const MODELS: PiModelChoice[] = [
  { provider: 'alpha', model_id: 'alpha-1', label: 'Alpha One', efforts: [] },
  { provider: 'alpha', model_id: 'alpha-2', label: 'Alpha Two', efforts: ['off', 'low', 'high'] },
  { provider: 'beta', model_id: 'beta-1', label: 'Beta One', efforts: ['off', 'minimal', 'low', 'medium', 'high'] }
];

type ModelListResult = {
  models: Array<{
    provider_id: string;
    model_id: string;
    label: string;
    available: boolean;
    efforts: string[];
  }>;
  providers: Array<{ provider_id: string; label: string; configured: boolean; is_default: boolean }>;
  failures: unknown[];
  has_more: boolean;
  next?: string;
};

type ModelSelection = {
  current: {
    provider_id: string | null;
    model_id: string | null;
    thinking_level: string | null;
    revision: string;
  };
  revision: string;
  scope_effect: string;
  receipt: { state: string };
};

type Reply<T> = { result?: T; error?: { code: string; message: string } };

function hostFor(
  env: TestEnvironment,
  factory: FakeRuntimeFactory,
  overrides: Partial<PiHostConfig> = {}
): PiHostService {
  return new PiHostService({
    workspaces: [
      {
        id: 'ws-a',
        title: 'Workspace A',
        path: env.workspace,
        read_peers: ['alice'],
        continue_peers: ['alice'],
        create_peers: ['alice']
      }
    ],
    sessionDir: env.sessionDir,
    agentDir: env.agentDir,
    stateDir: env.stateDir,
    piCli: 'fake-pi-not-executed',
    ...(pi.entry ? { piPackageEntry: pi.entry } : {}),
    runtimeFactory: factory.factory,
    ...overrides
  });
}

function r3<T>(
  host: PiHostService,
  sessionId: string,
  op: string,
  body: object,
  ifMatch?: object
): Promise<Reply<T>> {
  return host.exchange('alice', {
    method: 'host_exchange',
    revision: 3,
    op,
    request_id: randomUUID(),
    target: { session_id: sessionId, binding_id: 'models-test' },
    route: { workspace_id: 'ws-a', mode: 'continue' },
    ...(ifMatch ? { if_match: ifMatch } : {}),
    body
  }) as Promise<Reply<T>>;
}

const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
function modelDef(id: string, name: string, extra: Record<string, unknown> = {}) {
  return { id, name, reasoning: false, input: ['text'], cost: COST, contextWindow: 128000, maxTokens: 4096, ...extra };
}
function provider(models: unknown[]) {
  return { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'test-key', models };
}
async function writeModels(env: TestEnvironment, providers: Record<string, unknown>): Promise<void> {
  await writeFile(join(env.agentDir, 'models.json'), JSON.stringify({ providers }), 'utf8');
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        out[relative(root, path) + '/'] = 'dir';
        await walk(path);
      } else {
        const info = await stat(path);
        const bytes = await readFile(path);
        out[relative(root, path)] = `${info.size}:${info.mtimeMs}:${bytes.toString('base64')}`;
      }
    }
  }
  await walk(root);
  return out;
}

test(
  'cold model.list returns the real Pi model directory without runtime, lease, or file writes',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    await writeModels(env, {
      alpha: provider([
        modelDef('alpha-1', 'Alpha One'),
        modelDef('alpha-2', 'Alpha Two', { reasoning: true, thinkingLevelMap: { high: null } })
      ]),
      beta: provider([modelDef('beta-1', 'Beta One', { reasoning: true })])
    });
    let host = hostFor(env, new FakeRuntimeFactory({ sessionId: env.sessionId }));
    t.after(async () => {
      await host.close().catch(() => undefined);
      await rm(env.root, { recursive: true, force: true });
    });
    const opened = await host.open('alice', {
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'continue'
    });
    assert.equal(host.runtimeStatus().open_sessions, 0);
    await host.close();
    const leaseDir = join(env.stateDir, 'leases');
    assert.deepEqual(await readdir(leaseDir).catch(() => []), []);
    const before = {
      agent: await snapshot(env.agentDir),
      state: await snapshot(env.stateDir),
      session: await snapshot(env.sessionDir)
    };
    const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
    // The configured provider/model seeds new sessions only; it must not hide
    // the other available models from an existing session.
    host = hostFor(env, factory, { provider: 'beta', model: 'beta-1' });
    const reply = await r3<ModelListResult>(host, opened.session_id, 'model.list', {});
    assert.equal(reply.error, undefined, JSON.stringify(reply));
    const result = reply.result!;
    const byId = new Map(result.models.map((m) => [`${m.provider_id}/${m.model_id}`, m]));
    assert.equal(byId.size, 3);
    assert.deepEqual([...byId.keys()].sort(), ['alpha/alpha-1', 'alpha/alpha-2', 'beta/beta-1']);
    assert.equal(byId.get('alpha/alpha-1')!.label, 'Alpha One');
    assert.deepEqual(byId.get('alpha/alpha-1')!.efforts, []);
    assert.deepEqual(byId.get('alpha/alpha-2')!.efforts, ['off', 'minimal', 'low', 'medium']);
    assert.deepEqual(byId.get('beta/beta-1')!.efforts, ['off', 'minimal', 'low', 'medium', 'high']);
    assert.equal(result.models.every((m) => m.available), true);
    assert.deepEqual(result.providers.map((p) => p.provider_id).sort(), ['alpha', 'beta']);
    assert.deepEqual(result.failures, []);
    assert.equal(result.has_more, false);
    assert.equal(result.next, undefined);
    assert.equal(factory.calls.length, 0);
    assert.equal(host.runtimeStatus().open_sessions, 0);
    assert.deepEqual(await readdir(leaseDir).catch(() => []), []);
    assert.equal(existsSync(join(env.agentDir, 'auth.json')), false);
    assert.equal(existsSync(join(env.agentDir, 'models-store.json')), false);
    assert.deepEqual(await snapshot(env.agentDir), before.agent);
    assert.deepEqual(await snapshot(env.stateDir), before.state);
    assert.deepEqual(await snapshot(env.sessionDir), before.session);

    const saved = {
      key: process.env.ROVEWIRE_PI_API_KEY,
      model: process.env.ROVEWIRE_PI_MODEL,
      base: process.env.ROVEWIRE_PI_BASE_URL
    };
    try {
      process.env.ROVEWIRE_PI_API_KEY = 'injected-key';
      process.env.ROVEWIRE_PI_MODEL = 'injected-1';
      process.env.ROVEWIRE_PI_BASE_URL = 'https://example.invalid/v1';
      const injected = await r3<ModelListResult>(host, opened.session_id, 'model.list', {});
      assert.equal(injected.error, undefined, JSON.stringify(injected));
      const models = injected.result!.models;
      assert.equal(models.length, 4);
      assert.ok(models.some((m) => m.provider_id === 'rovewire-runtime' && m.model_id === 'injected-1'));
      const direct = await readPiModelDirectory({
        agentDir: env.agentDir,
        ...(pi.entry ? { piPackageEntry: pi.entry } : {}),
        env: process.env
      });
      assert.deepEqual(
        direct.map((m) => `${m.provider}/${m.model_id}`).sort(),
        models.map((m) => `${m.provider_id}/${m.model_id}`).sort()
      );
    } finally {
      if (saved.key === undefined) delete process.env.ROVEWIRE_PI_API_KEY;
      else process.env.ROVEWIRE_PI_API_KEY = saved.key;
      if (saved.model === undefined) delete process.env.ROVEWIRE_PI_MODEL;
      else process.env.ROVEWIRE_PI_MODEL = saved.model;
      if (saved.base === undefined) delete process.env.ROVEWIRE_PI_BASE_URL;
      else process.env.ROVEWIRE_PI_BASE_URL = saved.base;
    }
    assert.deepEqual(await snapshot(env.agentDir), before.agent);
    assert.deepEqual(await snapshot(env.stateDir), before.state);
    assert.equal(factory.calls.length, 0);
  }
);

test(
  'model.select switches a cold existing session to a non-default model and verifies state',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    const factory = new FakeRuntimeFactory({
      sessionId: env.sessionId,
      models: MODELS,
      state: { provider: 'alpha', model: 'alpha-1', thinking_level: 'off' }
    });
    const host = hostFor(env, factory, { provider: 'alpha', model: 'alpha-1' });
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });
    const opened = await host.open('alice', {
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'continue'
    });
    assert.equal(factory.calls.length, 0);
    const state = await r3<{ model: { revision: string } }>(host, opened.session_id, 'state.read', {});
    const staleIfMatch = {
      profile_epoch: host.capabilities().profile_epoch,
      entity_revision: state.result!.model.revision
    };
    const selected = await r3<ModelSelection>(host, opened.session_id, 'model.select', {
      provider_id: 'beta',
      model_id: 'beta-1',
      scope: 'session'
    }, staleIfMatch);
    assert.equal(selected.error, undefined, JSON.stringify(selected));
    assert.equal(selected.result!.receipt.state, 'completed');
    assert.equal(selected.result!.scope_effect, 'session');
    assert.equal(selected.result!.current.provider_id, 'beta');
    assert.equal(selected.result!.current.model_id, 'beta-1');
    assert.equal(factory.calls.length, 1);
    assert.equal(factory.calls[0]!.provider, undefined, 'a configured default must not be pinned on reopen');
    assert.equal(factory.calls[0]!.model, undefined, 'a configured default must not be pinned on reopen');
    assert.deepEqual(factory.lastRuntime!.selectModelCalls, [{ provider: 'beta', model_id: 'beta-1' }]);
    const after = await r3<{ model: { provider_id: string; model_id: string; revision: string } }>(
      host, opened.session_id, 'state.read', {}
    );
    assert.equal(after.result!.model.provider_id, 'beta');
    assert.equal(after.result!.model.model_id, 'beta-1');
    assert.equal(factory.lastRuntime!.selectModelCalls.length, 1);

    const stale = await r3<ModelSelection>(host, opened.session_id, 'model.select', {
      provider_id: 'beta',
      model_id: 'beta-1',
      scope: 'session'
    }, staleIfMatch);
    assert.equal(stale.error?.code, 'stale_revision');
    const fresh = {
      profile_epoch: host.capabilities().profile_epoch,
      entity_revision: after.result!.model.revision
    };
    const unavailable = await r3<ModelSelection>(host, opened.session_id, 'model.select', {
      provider_id: 'gamma',
      model_id: 'gamma-1',
      scope: 'session'
    }, fresh);
    assert.equal(unavailable.error?.code, 'grant_denied');
    assert.equal(factory.lastRuntime!.selectModelCalls.length, 1);
    const switchedBack = await r3<ModelSelection>(host, opened.session_id, 'model.select', {
      provider_id: 'alpha',
      model_id: 'alpha-2',
      scope: 'session'
    }, fresh);
    assert.equal(switchedBack.error, undefined, JSON.stringify(switchedBack));
    assert.equal(switchedBack.result!.current.model_id, 'alpha-2');
    assert.equal(factory.lastRuntime!.selectModelCalls.length, 2);
  }
);

test(
  'an explicit profile model pins the selectable set even when config names another default',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    const factory = new FakeRuntimeFactory({
      sessionId: env.sessionId,
      models: MODELS,
      state: { provider: 'alpha', model: 'alpha-1', thinking_level: 'off' }
    });
    const host = hostFor(env, factory, { provider: 'beta', model: 'beta-1' });
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });
    const created = await host.create('alice', {
      workspace_id: 'ws-a',
      request_id: 'profile-model-pin',
      profile_json: JSON.stringify({
        schema: 'rovewire.agent-profile.v1',
        workspace_id: 'ws-a',
        model: { provider: 'alpha', id: 'alpha-1' }
      })
    });
    assert.equal(factory.calls[0]!.provider, 'alpha');
    assert.equal(factory.calls[0]!.model, 'alpha-1');
    const list = await r3<ModelListResult>(host, created.session_id, 'model.list', {});
    assert.equal(list.error, undefined, JSON.stringify(list));
    assert.deepEqual(list.result!.models.map((m) => m.model_id), ['alpha-1']);
    const state = await r3<{ model: { revision: string } }>(host, created.session_id, 'state.read', {});
    const rejected = await r3<ModelSelection>(host, created.session_id, 'model.select', {
      provider_id: 'beta',
      model_id: 'beta-1',
      scope: 'session'
    }, { profile_epoch: host.capabilities().profile_epoch, entity_revision: state.result!.model.revision });
    assert.equal(rejected.error?.code, 'grant_denied');
    assert.equal(factory.lastRuntime!.selectModelCalls.length, 0);
  }
);

test('model.list keeps its 64-item page contract over the cold model directory', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const models = Array.from({ length: 65 }, (_, index) =>
    modelDef(`m-${String(index).padStart(2, '0')}`, `Model ${index}`));
  await writeModels(env, { many: provider(models) });
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });
  const opened = await host.open('alice', {
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'continue'
  });
  const first = await r3<ModelListResult>(host, opened.session_id, 'model.list', { page: '0' });
  assert.equal(first.error, undefined, JSON.stringify(first));
  assert.equal(first.result!.models.length, 64);
  assert.equal(first.result!.has_more, true);
  assert.equal(first.result!.next, '64');
  const second = await r3<ModelListResult>(host, opened.session_id, 'model.list', { page: '64' });
  assert.equal(second.error, undefined, JSON.stringify(second));
  assert.equal(second.result!.models.length, 1);
  assert.equal(second.result!.has_more, false);
  assert.equal(second.result!.next, undefined);
  const beyond = await r3<ModelListResult>(host, opened.session_id, 'model.list', { page: '66' });
  assert.equal(beyond.error?.code, 'stale_cursor');
  assert.equal(factory.calls.length, 0);
});
