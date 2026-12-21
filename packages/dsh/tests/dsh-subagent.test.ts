import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { alias } from '@rovewire-labs/common/session-exchange';
import { client, installedHost } from './support/installed-dsh.js';
import { reply, waitFor, withInstalledProvider } from './support/dsh-provider.js';

function content(text: string) {
  return [{ id: randomUUID(), type: 'text', text }];
}

type SessionEvent = {
  type: string;
  data: { source?: { kind: string; rpcId?: string } };
};

test('DSH delivers a queued child turn and reports its interruption to the parent', installedHost, async t => {
  await withInstalledProvider(t, async ({ ctx, mount }, root, endpoint) => {
    await mount('working-directory', { defaultDirectory: root });
    await mount('subagent');
    await mount('subagent-spawn-in-process');
    const parentId = randomUUID();
    await ctx.sessionController.create({ sessionId: parentId, cwd: root });
    const parent = ctx.agents.get(parentId);
    const api = client(ctx, parentId, t.signal);
    const profile = { label: 'Review changes', name: 'reader' };
    const start = randomUUID();
    const started = await api.run('agent.start', { profile, content: content('Read the first change.') }, start);
    const first = await endpoint.request(0);
    assert.match(first.body, /Read the first change\./);
    const descendants = await ctx.subagents.listDescendants(parentId, t.signal);
    assert.equal(descendants.length, 1);
    const childId = descendants[0].id;
    const agent_id = alias(api.binding, 'agent', childId);
    assert.deepEqual(started.agent, { agent_id, label: profile.label, state: 'accepted' });
    assert.deepEqual(started.receipt, { receipt_id: start, state: 'accepted', entity_id: agent_id });
    const list = (state: string) => ({
      agents: [{ agent_id, label: profile.label, state }], has_more: false, truncated: false
    });
    assert.deepEqual(await api.run('agent.list', {}), list('resident'));

    // Neither a raw child ID nor a handle from another binding grants control.
    const other = client(ctx, parentId, t.signal);
    await assert.rejects(api.run('agent.interrupt', { agent_id: childId }), /not_found/);
    await assert.rejects(other.run('agent.send', { agent_id, content: content('Unrelated.') }), /not_found/);
    assert.equal(ctx.agents.get(childId).status, 'running');

    const send = randomUUID();
    const followUp = 'Check the second change.';
    const queued = await api.run('agent.send', { agent_id, content: content(followUp) }, send);
    assert.deepEqual(queued.receipt, { receipt_id: send, state: 'queued', entity_id: agent_id });
    assert.equal(endpoint.count, 1);
    reply(first.response, 'First change reviewed.');
    const second = await endpoint.request(1);
    assert.deepEqual(JSON.parse(second.body).messages.at(-1), {
      role: 'user', content: [{ type: 'text', text: followUp }]
    });
    assert.equal(second.response.destroyed, false);
    const stop = randomUUID();
    const interrupted = await api.run('agent.interrupt', { agent_id }, stop);
    assert.deepEqual(interrupted.receipt, { receipt_id: stop, state: 'accepted', entity_id: agent_id });

    // Admission is separate from cancellation of the outstanding provider request.
    await waitFor(() => second.response.destroyed && !ctx.agents.get(childId), t.signal);
    assert.equal(second.response.writableEnded, false);
    const notice = await endpoint.request(2);
    reply(notice.response, 'Review stopped.');
    await waitFor(() => parent.status === 'idle', t.signal);
    assert.deepEqual(await api.run('agent.list', {}), list('inactive'));
    assert.equal(endpoint.count, 3);
    const notices = parent.session.snapshotEvents().filter((event: SessionEvent) =>
      event.type === 'user/message' && event.data.source?.kind === 'subagent-settled');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].data.source.senderSessionId, childId);
    assert.equal(notices[0].data.source.stopReason, 'aborted');

    const reader = await ctx.sessionPersistence.open(childId, 'read');
    try {
      const { events } = await reader.read();
      const matches = events.filter((event: SessionEvent) =>
        event.type === 'user/message' && event.data.source?.rpcId === send);
      assert.equal(matches.length, 1);
      assert.equal(queued.message_id, alias(api.binding, childId, matches[0].data.id));
      const ends = events.filter((event: SessionEvent) => event.type === 'turn/end');
      assert.equal(ends.length, 2);
      assert.equal(ends[0].data.reason.kind, 'completed');
      assert.ok(ends[0].seq < matches[0].seq && matches[0].seq < ends[1].seq);
      assert.equal(ends[1].data.reason.kind, 'aborted');
      assert.equal(ends[1].data.reason.reason.kind, 'user');
    } finally {
      await reader.close();
    }
  });
});
