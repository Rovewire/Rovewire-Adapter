import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { control, controlState } from '../../src/dsh-controls.js';
import type { LocalExchange, Row } from '@rovewire-labs/common/session-exchange';

const controller = process.env.ROVEWIRE_TEST_DSH_CONTROLLER;
export const installedHost = { skip: !controller, timeout: 180_000 };

export async function temporaryRoot(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'rovewire-dsh-controls-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// Resolve every service from the same DSH installation, including Cordis itself.
export async function openHost(root: string) {
  assert.ok(controller, 'Set ROVEWIRE_TEST_DSH_CONTROLLER to the installed controller directory');
  const resolve = createRequire(join(controller, 'index.js')).resolve;
  const load = (name: string) => import(pathToFileURL(resolve('@deepseek-ai/' + name)).href);
  const { Context } = await load('cordis');
  const ctx = new Context();
  const fibers: Array<{ dispose(): Promise<void> }> = [];
  async function mount(name: string, config: object = {}) {
    const pkg = await load('dsh-' + name);
    const fiber = ctx.plugin(pkg.default ?? pkg, config);
    fibers.push(fiber);
    await fiber.await();
  }
  async function close() {
    for (const fiber of fibers.reverse()) await fiber.dispose();
    await ctx.fiber.dispose();
  }

  try {
    // DSH 0.3 split the session store and the native tool registry into plugins.
    const separateStore = !(await load('dsh-session')).default;
    if (separateStore) await mount('session-data-persisted');
    await mount('session-projection');
    await mount(separateStore ? 'session-store' : 'session');
    for (const name of ['agent', 'llm', 'system-prompt', 'tools']) await mount(name);
    if (separateStore) await mount('tool-registry-native');
    await mount('session-persistence-jsonl', { root: join(root, 'logs'), compression: 'none' });
    await mount('agent-loop');
    return { ctx, mount, close, separateStore };
  } catch (error) {
    await close();
    throw error;
  }
}

export type DshHost = Awaited<ReturnType<typeof openHost>>;

export function client(ctx: DshHost['ctx'], session_id: string, signal: AbortSignal) {
  const target = { session_id, binding_id: randomUUID(), workspace_id: 'workspace' };
  const request = (op: string, body: Row, request_id = randomUUID()): LocalExchange => ({
    method: 'host_exchange', revision: 3, request_id, op, target, body
  });
  const events = () => ctx.agents.get(session_id).session.snapshotEvents();
  return {
    binding: target.binding_id,
    attempts: () => controlState(ctx,
      request('state.read', { control_grants: ['attempt.retry', 'attempt.cancel'] }), events(), signal),
    readPlan: async () => {
      const state = request('state.read', { control_grants: ['plan.update'] });
      const { plan } = await controlState(ctx, state, events(), signal);
      assert.ok(plan);
      return plan;
    },
    run: (op: string, body: Row, requestId = randomUUID()) => {
      const x = request(op, body, requestId);
      return control(ctx, x, events(), signal, signal, requestId);
    }
  };
}
