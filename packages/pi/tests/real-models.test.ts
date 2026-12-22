import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PiHostService, type PiHostConfig } from '../src/host.js';
import { readPiModelDirectory } from '../src/pi/models.js';
import { RpcPiRuntime } from '../src/pi/runtime.js';
import { detectPiPackageEntry } from './support/fake-runtime.js';

const REAL_ENV = 'PI_ROVEWIRE_REAL';

interface MockServer {
  baseUrl: string;
  requests: Array<{ toolResult: boolean; aborted: boolean; body: Record<string, unknown> }>;
  readonly requestCount: number;
  close(): Promise<void>;
}
interface MockModule {
  startMockOpenAI(options?: { model?: string }): Promise<MockServer>;
}
async function loadMockModule(): Promise<MockModule> {
  const candidates = [
    new URL('../support/mock-openai.mjs', import.meta.url),
    new URL('../../tests/support/mock-openai.mjs', import.meta.url)
  ];
  for (const candidate of candidates) {
    if (existsSync(fileURLToPath(candidate))) {
      return (await import(candidate.href)) as unknown as MockModule;
    }
  }
  throw new Error('tests/support/mock-openai.mjs was not found');
}

type ModelListResult = {
  models: Array<{ provider_id: string; model_id: string; label: string; available: boolean; efforts: string[] }>;
  providers: Array<{ provider_id: string; label: string; configured: boolean; is_default: boolean }>;
  failures: unknown[];
  has_more: boolean;
  next?: string;
};
type EffectiveModel = {
  provider_id: string | null;
  model_id: string | null;
  thinking_level: string | null;
  revision: string;
};
type StateReadResult = { state: string; model: EffectiveModel };
type Selection = {
  current: EffectiveModel;
  revision: string;
  scope_effect: string;
  receipt: { state: string };
};
type Reply<T> = { result?: T; error?: { code: string; message: string } };

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line.trim().length > 0);
}
function messageHashes(entries: string[]): string[] {
  return entries
    .filter((line) => {
      try {
        return (JSON.parse(line) as { type?: string }).type === 'message';
      } catch {
        return false;
      }
    })
    .map((line) => createHash('sha256').update(line).digest('hex'));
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
        out[relative(root, path)] = `${info.size}:${info.mtimeMs}:${createHash('sha256').update(bytes).digest('hex')}`;
      }
    }
  }
  await walk(root);
  return out;
}

// Uses the repository's local loopback OpenAI-compatible mock provider (模拟提供商);
// no real Claude/Pi account or external endpoint is involved.
test(
  'real Pi host models: cold list, switch, first turn, isolation, history bytes, restart',
  { skip: process.env[REAL_ENV] === '1' ? false : `set ${REAL_ENV}=1`, timeout: 240_000 },
  async (t) => {
    const detected = await detectPiPackageEntry();
    const piPackage = process.env.PI_ROVEWIRE_PACKAGE ?? detected.entry;
    const piCli = process.env.PI_ROVEWIRE_CLI ??
      (piPackage ? join(dirname(piPackage), 'bundle', extname(piPackage) === '.ts' ? 'cli.ts' : 'cli.js') : undefined);
    assert.ok(piCli, 'set PI_ROVEWIRE_CLI to the installed Pi CLI bundle');
    assert.ok(piPackage, 'set PI_ROVEWIRE_PACKAGE to the installed Pi package entry');
    const approvalPath = fileURLToPath(new URL('../src/pi/approval.js', import.meta.url));
    assert.ok(existsSync(approvalPath), 'compile:tests must build the approval extension');

    const savedEnv = {
      key: process.env.ROVEWIRE_PI_API_KEY,
      model: process.env.ROVEWIRE_PI_MODEL,
      base: process.env.ROVEWIRE_PI_BASE_URL
    };
    process.env.ROVEWIRE_PI_API_KEY = 'injected-secret';
    process.env.ROVEWIRE_PI_MODEL = 'injected-model';
    process.env.ROVEWIRE_PI_BASE_URL = 'https://example.invalid/v1';

    const mock = await (await loadMockModule()).startMockOpenAI({ model: 'mock-fixed-response-model' });
    const root = await mkdtemp(join(tmpdir(), 'rovewire-pi-models-'));
    const agentDir = join(root, 'agent');
    const sessionDir = join(root, 'sessions');
    const stateDir = join(root, 'state');
    const workspace = join(root, 'workspace');
    const homeDir = join(root, 'home');
    await Promise.all([
      mkdir(agentDir), mkdir(sessionDir), mkdir(stateDir), mkdir(workspace), mkdir(homeDir)
    ]);
    let host: PiHostService | undefined;
    t.after(async () => {
      await host?.close().catch(() => undefined);
      await mock.close();
      await rm(root, { recursive: true, force: true });
      if (savedEnv.key === undefined) delete process.env.ROVEWIRE_PI_API_KEY;
      else process.env.ROVEWIRE_PI_API_KEY = savedEnv.key;
      if (savedEnv.model === undefined) delete process.env.ROVEWIRE_PI_MODEL;
      else process.env.ROVEWIRE_PI_MODEL = savedEnv.model;
      if (savedEnv.base === undefined) delete process.env.ROVEWIRE_PI_BASE_URL;
      else process.env.ROVEWIRE_PI_BASE_URL = savedEnv.base;
    });

    const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const model = (id: string, name: string, reasoning: boolean) => ({
      id, name, reasoning, input: ['text'], cost, contextWindow: 128000, maxTokens: 4096
    });
    await writeFile(join(agentDir, 'models.json'), JSON.stringify({
      providers: {
        mock: {
          baseUrl: mock.baseUrl, api: 'openai-completions', apiKey: 'mock-key',
          models: [model('alpha-model', 'Alpha Model', false), model('beta-model', 'Beta Model', true)]
        },
        mock2: {
          baseUrl: mock.baseUrl, api: 'openai-completions', apiKey: 'mock2-key',
          models: [model('gamma-model', 'Gamma Model', true)]
        }
      }
    }), 'utf8');
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
      defaultProvider: 'mock', defaultModel: 'alpha-model'
    }), 'utf8');

    const env: Record<string, string> = {
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      XDG_DATA_HOME: join(homeDir, '.local', 'share'),
      XDG_STATE_HOME: join(homeDir, '.local', 'state'),
      XDG_CACHE_HOME: join(homeDir, '.cache')
    };
    const config: PiHostConfig = {
      workspaces: [{
        id: 'ws-models', title: 'Models', path: workspace,
        read_peers: ['desktop'], continue_peers: ['desktop'], create_peers: ['desktop']
      }],
      sessionDir, agentDir, stateDir, piCli, piPackageEntry: piPackage,
      provider: 'mock', model: 'alpha-model',
      tools: [],
      extensionPaths: [approvalPath],
      runtimeFactory: (options) => RpcPiRuntime.open({ ...options, env })
    };

    const expectedIds = [
      'mock/alpha-model', 'mock/beta-model', 'mock2/gamma-model', 'rovewire-runtime/injected-model'
    ];
    const coldReference = await readPiModelDirectory({ agentDir, piPackageEntry: piPackage, env: process.env });
    assert.deepEqual(coldReference.map((m) => `${m.provider}/${m.model_id}`).sort(), expectedIds);

    host = new PiHostService(config);
    const r3 = <T>(sessionId: string, op: string, body: object, ifMatch?: object) =>
      host!.exchange('desktop', {
        method: 'host_exchange', revision: 3, op,
        request_id: crypto.randomUUID(),
        target: { session_id: sessionId, binding_id: 'real-models-test' },
        route: { workspace_id: 'ws-models', mode: 'continue' },
        ...(ifMatch ? { if_match: ifMatch } : {}),
        body
      }) as Promise<Reply<T>>;
    const stateOf = async (sessionId: string): Promise<StateReadResult> => {
      const reply = await r3<StateReadResult>(sessionId, 'state.read', {});
      assert.equal(reply.error, undefined, JSON.stringify(reply));
      return reply.result!;
    };
    const ifMatch = (state: StateReadResult) => ({
      profile_epoch: host!.capabilities().profile_epoch,
      entity_revision: state.model.revision
    });
    const select = async (sessionId: string, providerId: string, modelId: string, state: StateReadResult) => {
      const reply = await r3<Selection>(sessionId, 'model.select', {
        provider_id: providerId, model_id: modelId, scope: 'session'
      }, ifMatch(state));
      assert.equal(reply.error, undefined, JSON.stringify(reply));
      return reply.result!;
    };
    const lastRequestModel = () => (mock.requests.at(-1)!.body as { model?: string }).model;
    const sessionFileFor = async (nativeId: string): Promise<string> => {
      for (const name of (await readdir(sessionDir)).filter((file) => file.endsWith('.jsonl'))) {
        const path = join(sessionDir, name);
        const first = lines(await readFile(path, 'utf8'))[0];
        if (first && (JSON.parse(first) as { id?: string }).id === nativeId) return path;
      }
      throw new Error(`session file not found for ${nativeId}`);
    };

    // A new session starts on the configured default alpha-model.
    const created = await host.create('desktop', {
      workspace_id: 'ws-models', request_id: 'real-models-create-1'
    });
    const s1Initial = await stateOf(created.session_id);
    assert.equal(s1Initial.model.provider_id, 'mock');
    assert.equal(s1Initial.model.model_id, 'alpha-model');
    const hotList = await r3<ModelListResult>(created.session_id, 'model.list', {});
    assert.equal(hotList.error, undefined, JSON.stringify(hotList));
    assert.deepEqual(hotList.result!.models.map((m) => `${m.provider_id}/${m.model_id}`).sort(), expectedIds);
    const hot = new Map(hotList.result!.models.map((m) => [`${m.provider_id}/${m.model_id}`, m]));
    assert.equal(hot.get('mock/alpha-model')!.label, 'Alpha Model');
    assert.deepEqual(hot.get('mock/alpha-model')!.efforts, []);
    assert.deepEqual(hot.get('mock/beta-model')!.efforts, ['off', 'minimal', 'low', 'medium', 'high']);
    assert.equal(hotList.result!.has_more, false);

    // Choose a non-default provider/model immediately on the new empty session.
    const firstSelection = await select(created.session_id, 'mock2', 'gamma-model', s1Initial);
    assert.equal(firstSelection.current.model_id, 'gamma-model');
    assert.equal(firstSelection.current.provider_id, 'mock2');
    const turn1 = await host.submit('desktop', created.session_id, 'real-models-submit-1', 'first prompt after switching', undefined);
    assert.equal(turn1.outcome, 'completed');
    assert.equal(mock.requests.length, 1);
    assert.equal(lastRequestModel(), 'gamma-model');

    // A second session keeps the configured default and is unaffected by the first.
    const created2 = await host.create('desktop', {
      workspace_id: 'ws-models', request_id: 'real-models-create-2'
    });
    const s2 = await stateOf(created2.session_id);
    assert.equal(s2.model.model_id, 'alpha-model');
    const list2 = await r3<ModelListResult>(created2.session_id, 'model.list', {});
    assert.deepEqual(list2.result!.models.map((m) => `${m.provider_id}/${m.model_id}`).sort(), expectedIds);
    const turn2 = await host.submit('desktop', created2.session_id, 'real-models-submit-2', 'second session prompt', undefined);
    assert.equal(turn2.outcome, 'completed');
    assert.equal(lastRequestModel(), 'alpha-model');
    const s1Still = await stateOf(created.session_id);
    assert.equal(s1Still.model.provider_id, 'mock2');
    assert.equal(s1Still.model.model_id, 'gamma-model');
    const s2Still = await stateOf(created2.session_id);
    assert.equal(s2Still.model.model_id, 'alpha-model');

    // Effort choices come from the model's real capabilities.
    const badEffort = await r3<Selection>(created2.session_id, 'reasoning.select', {
      provider_id: 'mock', model_id: 'alpha-model', scope: 'session', thinking_level: 'high'
    }, ifMatch(s2Still));
    assert.equal(badEffort.error?.code, 'unsupported_semantics');
    const s1BeforeEffort = await stateOf(created.session_id);
    const highEffort = await r3<Selection>(created.session_id, 'reasoning.select', {
      provider_id: 'mock2', model_id: 'gamma-model', scope: 'session', thinking_level: 'high'
    }, ifMatch(s1BeforeEffort));
    assert.equal(highEffort.error, undefined, JSON.stringify(highEffort));
    assert.equal(highEffort.result!.current.thinking_level, 'high');

    // Switching the existing session appends model_change and leaves old history bytes intact.
    const file1 = await sessionFileFor(created.native_session_id);
    const beforeSwitchLines = lines(await readFile(file1, 'utf8'));
    const s1BeforeSwitch = await stateOf(created.session_id);
    const switched = await select(created.session_id, 'mock', 'beta-model', s1BeforeSwitch);
    assert.equal(switched.current.model_id, 'beta-model');
    const afterSwitchLines = lines(await readFile(file1, 'utf8'));
    assert.ok(afterSwitchLines.length > beforeSwitchLines.length, 'model_change was not persisted');
    assert.deepEqual(afterSwitchLines.slice(0, beforeSwitchLines.length), beforeSwitchLines);
    const appended = afterSwitchLines.slice(beforeSwitchLines.length).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.ok(appended.some((entry) => entry.type === 'model_change' && entry.provider === 'mock' && entry.modelId === 'beta-model'));
    assert.deepEqual(messageHashes(afterSwitchLines), messageHashes(beforeSwitchLines));
    const turn3 = await host.submit('desktop', created.session_id, 'real-models-submit-3', 'switch to beta', undefined);
    assert.equal(turn3.outcome, 'completed');
    assert.equal(lastRequestModel(), 'beta-model');
    const afterTurn3Lines = lines(await readFile(file1, 'utf8'));
    assert.deepEqual(afterTurn3Lines.slice(0, afterSwitchLines.length), afterSwitchLines);
    assert.deepEqual(messageHashes(afterTurn3Lines).slice(0, messageHashes(afterSwitchLines).length), messageHashes(afterSwitchLines));

    // Cooling the runtime leaves a cold session whose model.list is still real and read-only.
    assert.equal(await host.releaseIdle(created.session_id), true);
    assert.equal(host.runtimeStatus().open_sessions, 1);
    const beforeCold = {
      agent: await snapshot(agentDir),
      state: await snapshot(stateDir),
      sessions: await snapshot(sessionDir)
    };
    const requestsBeforeCold = mock.requestCount;
    const coldList = await r3<ModelListResult>(created.session_id, 'model.list', {});
    assert.equal(coldList.error, undefined, JSON.stringify(coldList));
    assert.deepEqual(coldList.result!.models.map((m) => `${m.provider_id}/${m.model_id}`).sort(), expectedIds);
    assert.equal(host.runtimeStatus().open_sessions, 1, 'cold model.list must not start a runtime');
    assert.equal(mock.requestCount, requestsBeforeCold);
    assert.deepEqual(await snapshot(agentDir), beforeCold.agent);
    assert.deepEqual(await snapshot(stateDir), beforeCold.state);
    assert.deepEqual(await snapshot(sessionDir), beforeCold.sessions);

    // A cold state.read reports the unknown placeholder revision; the first selection still works.
    const coldState = await stateOf(created.session_id);
    assert.equal(coldState.model.model_id, null);
    const coldSelect = await select(created.session_id, 'mock', 'alpha-model', coldState);
    assert.equal(coldSelect.current.model_id, 'alpha-model');
    assert.equal(host.runtimeStatus().open_sessions, 2);
    const afterColdSelect = await stateOf(created.session_id);
    const backToBeta = await select(created.session_id, 'mock', 'beta-model', afterColdSelect);
    assert.equal(backToBeta.current.model_id, 'beta-model');
    const finalLines = lines(await readFile(file1, 'utf8'));
    assert.deepEqual(finalLines.slice(0, afterTurn3Lines.length), afterTurn3Lines);
    const persistedHashes = messageHashes(finalLines);

    // Restart: the adapter loses every runtime; selection still restores from the session file.
    await host.close();
    const file2 = await sessionFileFor(created2.native_session_id);
    const messagesInFile2 = messageHashes(lines(await readFile(file2, 'utf8')));
    host = new PiHostService(config);
    const reopened = await host.open('desktop', {
      workspace_id: 'ws-models', native_session_id: created.native_session_id, mode: 'continue'
    });
    assert.equal(reopened.session_id, created.session_id);
    assert.equal(host.runtimeStatus().open_sessions, 0);
    const restartList = await r3<ModelListResult>(created.session_id, 'model.list', {});
    assert.equal(restartList.error, undefined, JSON.stringify(restartList));
    assert.deepEqual(restartList.result!.models.map((m) => `${m.provider_id}/${m.model_id}`).sort(), expectedIds);
    assert.equal(host.runtimeStatus().open_sessions, 0);
    assert.equal(host.capabilities().operations['model.list']?.enabled, true);
    const turn4 = await host.submit('desktop', created.session_id, 'real-models-submit-4', 'still beta after restart', undefined);
    assert.equal(turn4.outcome, 'completed');
    assert.equal(lastRequestModel(), 'beta-model');
    const finalAfterRestart = lines(await readFile(file1, 'utf8'));
    assert.deepEqual(messageHashes(finalAfterRestart).slice(0, persistedHashes.length), persistedHashes);
    assert.deepEqual(messageHashes(lines(await readFile(file2, 'utf8'))), messagesInFile2);

    // The other session still belongs to itself: alpha-model and untouched history.
    const opened2 = await host.open('desktop', {
      workspace_id: 'ws-models', native_session_id: created2.native_session_id, mode: 'continue'
    });
    assert.notEqual(opened2.session_id, created.session_id);
    const turn5 = await host.submit('desktop', opened2.session_id, 'real-models-submit-5', 'second session after restart', undefined);
    assert.equal(turn5.outcome, 'completed');
    assert.equal(lastRequestModel(), 'alpha-model');
    assert.deepEqual(messageHashes(lines(await readFile(file2, 'utf8'))).slice(0, messagesInFile2.length), messagesInFile2);
  }
);
