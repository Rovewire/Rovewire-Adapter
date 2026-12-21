import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { alias } from '@rovewire-labs/common/session-exchange';
import { client, installedHost } from './support/installed-dsh.js';
import { reply, waitFor, withInstalledProvider } from './support/dsh-provider.js';

test('a queued DSH retry exposes the successor only when its new turn runs', installedHost, async t => {
  await withInstalledProvider(t, async ({ ctx }, root, endpoint) => {
    const answer = 'Report ready.';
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
    const { response } = await endpoint.request(0);
    response.writeHead(503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      type: 'error', error: { type: 'api_error', message: 'Service unavailable' }
    }));
    await waitFor(() => agent.status === 'idle', t.signal);
    const failure = agent.session.snapshotEvents().at(-1);
    assert.equal(failure.type, 'turn/end');
    assert.equal(failure.data.reason.error.status, 503);
    const { retry_attempt_id: predecessor } = await api.attempts();
    assert.ok(predecessor);
    const body = { attempt_id: predecessor };
    const queued = await api.run('attempt.retry', body, retry);
    assert.equal(queued.predecessor_attempt_id, predecessor);
    assert.deepEqual(queued.receipt, { state: 'queued', entity_id: predecessor, receipt_id: retry });

    const second = await endpoint.request(1);
    const { active_attempt_id: successor, retry_attempt_id } = await api.attempts();
    assert.ok(successor);
    assert.notEqual(successor, predecessor);
    assert.equal(retry_attempt_id, undefined);
    await assert.rejects(api.run('attempt.retry', body), /stale_revision/);
    reply(second.response, answer);
    await waitFor(() => agent.status === 'idle', t.signal);
    assert.equal(endpoint.count, 2);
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
  });
});
