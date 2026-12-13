import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { ExchangePanel } from '../src/exchange-client.js';
import { DshRequesterUi } from '../src/dsh-requester.js';
import { GatewayError } from '../src/gateway-wire.js';
import type { GatewayTransport } from '../src/gateway-transport.js';
import type { RemoteUiSettingsController } from '../src/remote-ui.js';
import type { JsonValue } from '../src/json.js';

const identity = 'a'.repeat(64);
const address = 'b'.repeat(64);
const scope = identity + '/' + address;

function requester(call: (request: Record<string, JsonValue>) => Promise<JsonValue>) {
  const transport = {
    connect: async () => ({ identity, address }),
    hostCatalog: async ({ hostRefs }: { hostRefs: string[] }) => {
      assert.deepEqual(hostRefs, ['dsh:local']);
      const data = await call({ op: 'catalog' }) as Record<string, JsonValue>;
      if (!Array.isArray(data.workspaces) || !Array.isArray(data.sessions)) throw new Error('Invalid host catalog');
      return {
        workspaces: data.workspaces.map((workspace) => {
          const value = workspace as Record<string, JsonValue>;
          return { workspaceId: value.id, title: value.path, canCreate: value.can_create };
        }),
        sessions: data.sessions.map((session) => {
          const value = session as Record<string, JsonValue>;
          return { nativeSessionId: value.id, workspaceId: value.workspace_id, title: value.title, busy: false };
        }),
      };
    },
    hostBind: async (input: { hostRef: string; nativeSessionId: string; mode: string }) => {
      assert.equal(input.hostRef, 'dsh:local');
      assert.equal(input.mode, 'continue');
      await call({ op: 'bind', session_id: input.nativeSessionId });
    },
    hostRead: async (input: { hostRef: string; nativeSessionId: string; after?: number }, expected?: string) => {
      if (expected !== undefined) assert.equal(expected, scope);
      assert.equal(input.hostRef, 'dsh:local');
      const data = await call({
        op: 'read', session_id: input.nativeSessionId, ...(input.after === undefined ? {} : { after: input.after }),
      }) as { events: { seq: number }[]; cursor: number; more: boolean; running: boolean };
      return {
        ...data,
        segments: data.events.map((event, index) => ({
          cursor: (input.after ?? -1) + index + 1, kind: 'dsh.presentation.event', payload: event,
        })),
      };
    },
    hostAdmit: async (input: { hostRef: string; nativeSessionId: string; requestId: string; prompt: string }, expected: string) => {
      assert.equal(input.hostRef, 'dsh:local');
      assert.equal(expected, scope);
      const data = await call({ op: 'submit', session_id: input.nativeSessionId, request_id: input.requestId, prompt: input.prompt });
      return (data as { accepted: boolean }).accepted;
    },
  } as unknown as GatewayTransport;
  const settings = { read: async () => ({}) } as RemoteUiSettingsController;
  return new DshRequesterUi(transport, undefined, settings);
}

test('a disclosed DSH session is opened through the Gateway without a creation grant', async () => {
  const calls: Record<string, JsonValue>[] = [];
  const ui = requester(async (request) => {
    calls.push(request);
    if (request.op === 'catalog') {
      return { workspaces: [{ id: 'pc-workspace', path: '/pc/workspace', can_create: false }],
        sessions: [{ id: 'session-pc', workspace_id: 'pc-workspace', title: 'PC history' }] };
    }
    return { events: [{ seq: 0, type: 'user/message', data: 'P2 retained history' }], cursor: 0, more: false, running: false };
  });
  const state = await ui.state();
  assert.equal(state.device.workspaces[0]?.canCreate, false);
  assert.equal(state.sessions[0]?.title, 'PC history');
  assert.deepEqual(await ui.action({ type: 'open', sessionId: 'session-pc' }), {
    status: 'ok', summary: state.sessions[0], permission: null, submissionScope: scope,
    view: { kind: 'dsh', events: [{ seq: 0, type: 'user/message', data: 'P2 retained history' }], cursor: 0, running: false, more: false },
  });
  assert.deepEqual(calls.at(-1), { op: 'read', session_id: 'session-pc' });
  await assert.rejects(ui.action({ type: 'add-directory', directory: '/pc/new' }), /unavailable/);
  assert.deepEqual(calls.map((call) => call.op), ['catalog', 'catalog', 'bind', 'read']);
});

test('the requester rejects invalid native events and cannot recover a catalog from local records', async () => {
  const ui = requester(async () => ({ events: [{ seq: -1, type: 'user/message' }], cursor: 1, more: false, running: false }));
  await assert.rejects(ui.action({ type: 'sync', sessionId: 'session-pc', after: 0 }), /invalid event sequence/);
  await assert.rejects(ui.state(), /Invalid host catalog/);
});


type BrowserAction = (type: string, fields: Record<string, unknown>) => Promise<object>;
type Sender = {
  pending(): { requestId: string; prompt: string }[];
  submit(prompt: string, requestId?: string, attachments?: readonly object[]): Promise<object>;
  check(id: string): Promise<object>;
  retry(id: string): Promise<object>;
};
type Bind = (scope: string | undefined, session: string, host?: boolean, submissionSessionId?: string, sessionRoute?: string) => Sender;

function storage() {
  const entries = new Map<string, string>();
  return {
    get length() { return entries.size; },
    key: (i: number) => [...entries.keys()][i] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value); },
    removeItem: (key: string) => { entries.delete(key); },
  };
}

async function browserMutation(path: string, send: BrowserAction, saved: ReturnType<typeof storage>): Promise<Bind> {
  const source = await readFile(path, 'utf8');
  const anchor = '    function createRemoteStore(ctx) {';
  assert.equal(source.split(anchor).length, 2);
  let bind: Bind | undefined;
  type Factory = (send: BrowserAction, getStorage: () => ReturnType<typeof storage>) => Bind;
  runInNewContext(source.replace(anchor, '    return createDshMutationSender;\n' + anchor), {
    crypto: { randomUUID },
    window: { __ModuleLoader__: { load(module: { factory(require: () => object): Factory }) {
      bind = module.factory(() => ({}))(send, () => saved);
    } } },
  });
  assert.ok(bind);
  return bind;
}

for (const path of ['client.js', 'scripts/local-lab/client.js']) {
  test(`${path} restores an explicit submission across sender reconstruction`, async () => {
    const saved = storage();
    const calls: Record<string, JsonValue>[] = [];
    const accepted = new Set<JsonValue | undefined>();
    const ui = requester(async request => {
      assert.equal(request.op, 'submit');
      assert.equal(saved.length, 1, 'persist the intent before any wire request');
      calls.push(request);
      accepted.add(request.request_id);
      return { accepted: true };
    });
    let drop = true;
    const send: BrowserAction = async (type, fields) => {
      const reply = await ui.action({ type, ...fields });
      if (drop) { drop = false; throw new Error('reply lost'); }
      return reply;
    };
    const original = (await browserMutation(path, send, saved))(scope, 'session-pc');
    const prompt = 'Send this again intentionally later';
    await assert.rejects(original.submit(prompt), /outcome is unknown/);
    const rebuilt = await browserMutation(path, send, saved);
    const session = rebuilt(scope, 'session-pc');
    assert.equal(calls.length, 1, 'recovery never dispatches a request');
    const recovered = session.pending()[0]!;
    assert.equal(recovered.prompt, prompt);
    assert.equal(rebuilt(scope, 'another-session').pending().length, 0);
    assert.equal(rebuilt(identity + '/' + 'c'.repeat(64), 'session-pc').pending().length, 0);
    assert.equal(rebuilt('c'.repeat(64) + '/' + address, 'session-pc').pending().length, 0);
    await session.retry(recovered.requestId);
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(calls[0]?.request_id, recovered.requestId.replaceAll('-', ''));
    assert.equal(accepted.size, 1);
    assert.equal(session.pending().length, 0);
    await session.submit(prompt);
    await session.submit(prompt);
    assert.equal(accepted.size, 3, 'two fresh sends get distinct IDs with identical text');
  });
}

test('mutation IDs are rejected before contacting DSH when missing or malformed', async () => {
  let dispatched = false;
  const ui = requester(async () => { dispatched = true; return { accepted: true }; });
  await assert.rejects(ui.action({ type: 'submit', sessionId: 'session-pc', prompt: 'x' }), /stable DSH mutation request ID/);
  await assert.rejects(ui.action({ type: 'submit', sessionId: 'session-pc', prompt: 'x', requestId: 'not-an-id' }), /stable DSH mutation request ID/);
  assert.equal(dispatched, false);
});

test('only a native admission verdict resolves a saved submission', async () => {
  const ids: JsonValue[] = [];
  const ui = requester(async request => {
    ids.push(request.request_id ?? null);
    if (ids.length === 1) throw new GatewayError('timeout', 'reply lost');
    if (ids.length === 2) throw new GatewayError('revoked', 'access denied');
    if (ids.length === 3) throw new GatewayError('ingress_rejected', 'link refused');
    if (ids.length === 4) return { accepted: false };
    return { accepted: true };
  });
  const saved = storage();
  const bind = await browserMutation('client.js', (type, fields) => ui.action({ type, ...fields }), saved);
  const sender = bind(scope, 'session-pc');
  await assert.rejects(sender.submit('retry this'), /outcome is unknown.*reply lost/);
  const id = sender.pending()[0]!.requestId;
  await assert.rejects(sender.retry(id), /outcome is unknown.*access denied/);
  await assert.rejects(sender.retry(id), /outcome is unknown.*link refused/);
  await assert.rejects(sender.retry(id), /DSH did not accept the instruction/);
  assert.equal(sender.pending().length, 0);
  assert.equal(new Set(ids).size, 1);
  await assert.rejects(sender.retry(id), /no longer pending/);
  await sender.submit('retry this');
  assert.equal(new Set(ids).size, 2);
});

test('the requester refuses to send when the pending record cannot be persisted', async () => {
  const saved = storage();
  saved.setItem = () => { throw new Error('storage unavailable'); };
  let dispatched = false;
  const bind = await browserMutation('client.js', async () => { dispatched = true; return {}; }, saved);
  await assert.rejects(bind(undefined, 'session-pc').submit('hello'), /identify both devices/);
  await assert.rejects(bind(scope, 'session-pc').submit('hello'), /storage unavailable/);
  assert.equal(dispatched, false);
});

test('Pi sidebar keeps a lost-reply ID across reload and checks the receipt without resubmitting', async () => {
  const saved = storage();
  const receipts = new Set<string>();
  let executions = 0;
  const send: BrowserAction = async (type, fields) => {
    const id = String(fields.requestId);
    assert.equal(fields.submissionScope, scope);
    assert.equal(fields.sessionId, 'Pi session');
    if (type === 'submit') {
      assert.equal(saved.length, 1, 'the request was stored before dispatch');
      executions += 1;
      receipts.add(id);
      throw new Error('link disconnected after execution');
    }
    assert.equal(type, 'recoverTurn');
    assert.ok(receipts.has(id), 'lookup uses the original request ID');
    return { status: 'ok', settled: true, turnState: 'completed' };
  };
  const original = (await browserMutation('client.js', send, saved))(scope, 'Pi session', true);
  await assert.rejects(original.submit('run only once'), /link disconnected/);
  const rebuilt = await browserMutation('client.js', send, saved);
  assert.equal(rebuilt(scope, 'other session', true).pending().length, 0);
  assert.equal(rebuilt('c'.repeat(64) + '/' + address, 'Pi session', true).pending().length, 0);
  const reloaded = rebuilt(scope, 'Pi session', true);
  await assert.rejects(reloaded.submit('run only once'), /Check the pending Pi turn/);
  await reloaded.retry(reloaded.pending()[0]!.requestId);
  assert.equal(reloaded.pending().length, 0);
  assert.equal(executions, 1);
});

test('Pi sidebar restores a verified attachment manifest after reload', async () => {
  const saved = storage();
  const manifest = [{ name: 'note.txt', sha256: 'a'.repeat(64), bytes: 12, media_type: 'application/octet-stream' }];
  const calls: string[] = [];
  const send: BrowserAction = async (type, fields) => {
    calls.push(type);
    assert.equal(fields.requestId, 'attached-request');
    assert.equal(JSON.stringify(fields.attachments), JSON.stringify(manifest));
    if (type === 'recoverTurn') return { status: 'error', receiptMissing: true };
    if (calls.length === 1) throw new Error('link disconnected');
    return { status: 'ok', settled: true };
  };
  const original = (await browserMutation('client.js', send, saved))(scope, 'Pi session', true);
  await assert.rejects(original.submit('Attached note', 'attached-request', manifest), /link disconnected/);
  const reloaded = (await browserMutation('client.js', send, saved))(scope, 'Pi session', true);
  assert.equal(reloaded.pending()[0]?.prompt, 'Attached note');
  await reloaded.retry('attached-request');
  assert.deepEqual(calls, ['submit', 'recoverTurn', 'submit']);
  assert.equal(reloaded.pending().length, 0);
});

test('Pi sidebar retries a missing receipt with the original composer request ID', async () => {
  const saved = storage();
  const ids: string[] = [];
  let dispatches = 0;
  const bind = await browserMutation('client.js', async (type, fields) => {
    ids.push(String(fields.requestId));
    if (type === 'recoverTurn') return { status: 'error', code: 'not_found', receiptMissing: true };
    dispatches += 1;
    if (dispatches === 1) throw new Error('disconnected before admission');
    return { status: 'ok', settled: true };
  }, saved);
  const sender = bind(scope, 'Pi session', true);
  await assert.rejects(sender.submit('retry me', 'composer-request'), /disconnected/);
  await sender.retry('composer-request');
  assert.deepEqual(ids, ['composer-request', 'composer-request', 'composer-request']);
  assert.equal(sender.pending().length, 0);
  await sender.submit('another turn');
  assert.notEqual(ids.at(-1), 'composer-request');
});

for (const path of ['client.js', 'scripts/local-lab/client.js']) {
  test(`${path} tracks a created R2 turn by Core session across catalog reopen and checks attachments without replay`, async () => {
    const saved = storage();
    const session = randomUUID();
    const handle = 'd'.repeat(64);
    const requestId = randomUUID();
    let found = false;
    const calls: string[] = [];
    const transport = {
      connect: async () => ({ identity, address, capabilities: ['host_session_v1', 'host_session_v1_r2'] }),
      hostExchange: async ({ op, target, body, request_id }: { op: string; target: Record<string, string>;
        body: Record<string, unknown>; request_id: string }) => {
        switch (op) {
          case 'host.describe': return { result: { hosts: [{ host_ref: 'host' }] } };
          case 'catalog.list': return { result: {
            workspaces: [{ workspace_id: 'ws', directions: ['read', 'continue', 'create'] }],
            sessions: [{ native_handle: handle, workspace_id: 'ws' }],
          } };
          case 'session.create':
          case 'session.bind': return { result: { session: { session_id: session }, binding: {
            session_id: session, binding_id: 'binding',
            profile: { epoch: '1', features: [{ name: 'message.submit', modes: ['start'] }] },
          } } };
          case 'history.page': return { result: { records: [], cut: '0' } };
          case 'state.read': return { result: { projections: [] } };
          case 'resource.begin': return { result: { upload_id: 'up' } };
          case 'resource.write': return { result: { next_offset: '1' } };
          case 'resource.finish': return { result: { resource_id: 'asset' } };
          case 'message.submit':
            assert.equal(target.session_id, session);
            calls.push(op);
            if (request_id === requestId) throw new Error('lost receipt');
            return { result: { state: 'completed' } };
          case 'request.lookup':
            assert.equal(target.session_id, session);
            assert.equal(target.binding_id, 'binding');
            assert.equal(body.original_request_id, requestId);
            calls.push(op);
            return { result: { found, outcome: { state: 'completed' } } };
          default: assert.fail(op);
        }
      },
    } as unknown as GatewayTransport;
    const settings = { read: async () => ({}) } as RemoteUiSettingsController;
    let panel = new ExchangePanel(transport, settings);
    const send: BrowserAction = (type, fields) => panel.action({ type, ...fields });
    type Opened = { submissionScope: string; submissionSessionId: string; summary: { sessionId: string } };
    const before = await panel.state();
    const created = await panel.action({ type: 'create', sessionRoute: before.sessionRoute,
      selection: { workspaceId: JSON.stringify(['host', 'ws']) } }) as Opened;
    assert.equal(created.summary.sessionId, session);
    assert.equal(created.submissionSessionId, session);
    const attachment = { name: 'a.txt', sha256: 'a'.repeat(64), bytes: 1, media_type: 'text/plain' };
    await panel.action({ type: 'attachmentChunk', attachment, offset: 0, data: 'YQ==',
      sessionId: session, submissionScope: scope, sessionRoute: before.sessionRoute });
    const original = (await browserMutation(path, send, saved))(created.submissionScope, created.summary.sessionId,
      true, created.submissionSessionId, String(before.sessionRoute));
    await assert.rejects(original.submit('read the file', requestId, [attachment]), /lost receipt/);
    panel = new ExchangePanel(transport, settings);
    const after = await panel.state();
    const opened = await panel.action({ type: 'open', sessionId: handle, sessionRoute: after.sessionRoute }) as Opened;
    assert.equal(opened.summary.sessionId, handle);
    assert.equal(opened.submissionSessionId, session);
    const bind = await browserMutation(path, send, saved);
    const current = bind(opened.submissionScope, opened.summary.sessionId, true, opened.submissionSessionId, String(after.sessionRoute));
    assert.equal(current.pending()[0]?.requestId, requestId);
    assert.equal(bind(scope, handle, true, randomUUID()).pending().length, 0);
    const legacy = bind(scope, session, true);
    assert.equal(legacy.pending().length, 0);
    await assert.rejects(legacy.retry(requestId), /no longer pending/);
    assert.equal(bind(scope + '-other', handle, true, session).pending().length, 0);
    await assert.rejects(current.check(requestId), /Receipt unavailable/);
    await assert.rejects(current.submit('do not duplicate'), /pending/);
    await assert.rejects(panel.action({ type: 'submit', sessionId: handle, submissionSessionId: 'other',
      submissionScope: scope, sessionRoute: after.sessionRoute }), { code: 'outcome_unknown' });
    found = true;
    await current.check(requestId);
    assert.equal(current.pending().length, 0);
    assert.deepEqual(calls, ['message.submit', 'request.lookup', 'request.lookup']);
    await current.submit('next message');
    assert.equal(calls.length, 4);
  });
}

test('pre-upgrade R2 UUID and handle records are lookup-only, never resent on a missing receipt', async () => {
  const saved = storage();
  const handle = 'e'.repeat(64);
  const calls: string[] = [];
  const bind = await browserMutation('client.js', async type => {
    calls.push(type);
    return calls.length % 2 === 1 ? { status: 'error', receiptMissing: true } : { status: 'ok', settled: true };
  }, saved);
  const session = randomUUID();
  for (const key of [session, handle]) {
    saved.setItem('rovewire.pi.pending.v1/' + JSON.stringify([scope, key]) + '/saved-id', 'legacy');
    assert.equal(bind(scope, key, true).pending().length, 0);
    const reopened = bind(scope, handle, true, session);
    assert.equal(reopened.pending()[0]?.requestId, 'saved-id');
    await assert.rejects(reopened.retry('saved-id'), /status unavailable/);
    await reopened.check('saved-id');
    assert.equal(saved.length, 0);
  }
  assert.deepEqual(calls, Array(4).fill('recoverTurn'));
});
