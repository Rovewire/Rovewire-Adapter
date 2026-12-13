import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { alias } from '../src/session-exchange.js';
import { client, type DshHost, installedHost, openHost, temporaryRoot } from './support/installed-dsh.js';

const model = 'deepseek-flash';
const answer = 'Report ready.';

// Hold the second response until the connector has observed the new turn.
// Only the HTTP endpoint is local. DSH owns provider selection, streaming and storage.
async function startEndpoint() {
  let pending: ServerResponse | undefined;
  const requests: string[] = [];
  const server = createServer((request, response) => {
    request.resume();
    requests.push(request.method + ' ' + request.url);
    if (requests.length === 2) {
      pending = response;
      return;
    }
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      type: 'error', error: { type: 'api_error', message: 'Service unavailable' }
    }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseURL: 'http://127.0.0.1:' + address.port,
    requests,
    ready: () => pending !== undefined,
    finish() {
      assert.ok(pending);
      const frames = [
        { type: 'message_start', message: {
          id: 'msg_retry', type: 'message', role: 'assistant', model, content: [],
          stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 0 }
        } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
        { type: 'message_stop' }
      ];
      pending.writeHead(200, { 'content-type': 'text/event-stream' });
      pending.end(frames.map(frame => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n').join(''));
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };
}

async function mountSessionController(host: DshHost, root: string, baseURL: string, apiKeyEnv: string) {
  const { mount, separateStore } = host;
  await mount(separateStore ? 'deepseek-auth' : 'tool-executor-native');
  await mount('typert-registry');
  await mount('api-remote-access');
  await mount('api-gateway');
  await mount('agent-default-model', { provider: 'deepseek-official', model });
  await mount('attachment-local', { dshHome: root });
  await mount('fs-local', { cwd: root });
  await mount('storage');
  await mount('storage-json', { root: join(root, 'storage') });
  await mount('storage-domain', { backend: 'json' });
  await mount('workspace');
  await mount('session-query-sqlite', { path: ':memory:', openAt: 'never' });
  await mount('credentials-local', { dshHome: root, watch: false });
  for (const name of ['commands', 'client-connection', 'client-file-upload', 'api-session-controller']) {
    await mount(name);
  }
  await mount('llm-deepseek-api-key', { baseURL, apiKeyEnv, models: [{ id: model }], streamIdleTimeoutMs: 10_000 });
}

async function waitFor(condition: () => boolean, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  while (!condition()) await delay(10, undefined, { signal: deadline });
}

test('a queued DSH retry exposes the successor only when its new turn runs', installedHost, async t => {
  const root = await temporaryRoot(t);
  const endpoint = await startEndpoint();
  const apiKeyEnv = 'ROVEWIRE_LOCAL_' + randomUUID().replaceAll('-', '');
  process.env[apiKeyEnv] = 'local-test-only';
  try {
    const host = await openHost(root);
    try {
      await mountSessionController(host, root, endpoint.baseURL, apiKeyEnv);
      const { ctx } = host;
      const sessionId = randomUUID();
      const first = randomUUID();
      const retry = randomUUID();
      const api = client(ctx, sessionId, t.signal);
      await ctx.sessionController.create({ sessionId, cwd: root });
      const agent = ctx.agents.get(sessionId);
      const admission = await ctx.sessionController.prompt({
        sessionId, requestId: first, content: [{ type: 'text', text: 'Send the report.' }], mode: 'queue'
      }, t.signal);
      assert.equal(admission.accepted, true);
      await waitFor(() => endpoint.requests.length === 1 && agent.status === 'idle', t.signal);
      const failure = agent.session.snapshotEvents().at(-1);
      assert.equal(failure.type, 'turn/end');
      assert.equal(failure.data.reason.error.status, 503);
      const { retry_attempt_id: predecessor } = await api.attempts();
      assert.ok(predecessor);
      const body = { attempt_id: predecessor };
      const queued = await api.run('attempt.retry', body, retry);
      assert.equal(queued.predecessor_attempt_id, predecessor);
      assert.deepEqual(queued.receipt, { state: 'queued', entity_id: predecessor, receipt_id: retry });

      await waitFor(endpoint.ready, t.signal);
      const { active_attempt_id: successor, retry_attempt_id } = await api.attempts();
      assert.ok(successor);
      assert.notEqual(successor, predecessor);
      assert.equal(retry_attempt_id, undefined);
      await assert.rejects(api.run('attempt.retry', body), /stale_revision/);
      endpoint.finish();
      await waitFor(() => agent.status === 'idle', t.signal);
      assert.deepEqual(endpoint.requests, ['POST /v1/messages', 'POST /v1/messages']);
      assert.deepEqual(await api.attempts(), { active_attempt_id: undefined, retry_attempt_id: undefined });
      await assert.rejects(api.run('attempt.retry', body), /stale_revision/);

      assert.equal(await ctx.sessions.flush(agent.session), true);
      const reader = await ctx.sessionPersistence.open(sessionId, 'read');
      try {
        const { events } = await reader.read();
        const starts = events.filter((event: { type: string }) => event.type === 'turn/start');
        assert.equal(starts.length, 2);
        assert.equal(successor, alias(api.binding, 'turn', starts[1].seq, starts[1].data.turn));
        const messages = events.filter((event: { type: string }) => event.type === 'user/message');
        assert.equal(messages.length, 2);
        assert.equal(messages[0].data.source.rpcId, first);
        assert.equal(messages[1].data.source.kind, 'retry');
        assert.equal(messages[1].data.source.rpcId, retry);
        assert.ok(messages[1].seq > starts[1].seq);
        const replies = events.filter((event: { type: string }) => event.type === 'assistant/message');
        assert.equal(replies.length, 1);
        assert.ok(replies[0].seq > messages[1].seq);
        assert.equal(replies[0].data.message.content[0].text, answer);
        assert.equal(events.at(-1).type, 'turn/end');
        assert.equal(events.at(-1).data.reason.kind, 'completed');
      } finally {
        await reader.close();
      }
    } finally {
      await host.close();
    }
  } finally {
    delete process.env[apiKeyEnv];
    await endpoint.close();
  }
});
