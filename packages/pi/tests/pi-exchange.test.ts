import assert from 'node:assert/strict';
import test from 'node:test';
import { LiveWindow, projectPi } from '../src/pi-exchange.js';

function source(allow = false) {
  const win = new LiveWindow();
  const start = win.baseline();
  const send = (type: string, index = 0, extra = {}) => win.push({
    type: 'message_update', assistantMessageEvent: { type, contentIndex: index, ...extra }
  }, allow);
  return { win, start, send };
}

test('Pi RPC assistant messages bracket one live stream without publishing the source message', () => {
  const { win, start, send } = source();
  for (const role of ['user', 'toolResult']) {
    win.push({ type: 'message_start', message: { role } }, false);
    win.push({ type: 'message_end', message: { role } }, false);
  }
  assert.deepEqual(win.baseline(), start);

  const message = { role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }] };
  win.push({ type: 'message_start', message }, false);
  send('text_start');
  send('text_delta', 0, { delta: 'ab' });
  const active = win.baseline().active as { stream_id: string; next_index: number; blocks: { text: string }[] }[];
  assert.equal(active.length, 1);
  assert.equal(active[0]!.next_index, 3);
  assert.deepEqual(active[0]!.blocks.map(block => block.text), ['ab']);
  send('text_end', 0, { content: 'abc' });
  win.push({ type: 'message_end', message: { ...message, stopReason: 'stop' } }, false);

  const page = win.pull({ epoch: start.epoch, after: start.revision });
  const frames = page.frames as { kind: string; index: number; stream_id: string; payload: object }[];
  assert.deepEqual(frames.map(f => f.kind), [
    'stream.started', 'content.started', 'content.delta', 'content.completed', 'stream.ended'
  ]);
  assert.deepEqual(frames.map(f => f.index), [0, 1, 2, 3, 4]);
  assert.ok(frames.every(f => f.stream_id === active[0]!.stream_id));
  assert.deepEqual(frames.at(-1)!.payload, { state: 'pending_commit' });
  assert.doesNotMatch(JSON.stringify([active, page]), /private/);
  assert.deepEqual(win.baseline().active, []);
});

test('Pi assistant boundaries separate tool steps, partial answers and interrupted messages', () => {
  const { win, start } = source();
  const outcomes = ['toolUse', 'length', 'aborted', 'error'];
  for (const stopReason of outcomes) {
    win.push({ type: 'message_start', message: { role: 'assistant' } }, false);
    win.push({ type: 'message_end', message: { role: 'assistant', stopReason } }, false);
    assert.deepEqual(win.baseline().active, []);
  }
  const frames = win.pull({ epoch: start.epoch, after: '0' }).frames as {
    stream_id: string; index: number; payload: { state?: string };
  }[];
  assert.equal(new Set(frames.map(f => f.stream_id)).size, outcomes.length);
  assert.deepEqual(frames.map(f => f.index), [0, 1, 0, 1, 0, 1, 0, 1]);
  assert.deepEqual(frames.map(f => f.payload.state).filter(Boolean), [
    'pending_commit', 'pending_commit', 'interrupted', 'interrupted'
  ]);
});

test('Pi assistant event variants preserve ordering, enforce reasoning and argument boundaries', () => {
  for (const grant of [false, true]) {
    const { win, start, send } = source(grant);
    send('start');
    ['text', 'thinking', 'toolcall'].forEach((kind, index) => {
      send(kind + '_start', index);
      send(kind + '_delta', index, { delta: kind + '-secret' });
      send(kind + '_end', index, { content: kind + '-secret', toolCall: { name: 'read', arguments: 'private' } });
    });
    const snapshot = JSON.stringify(win.baseline());
    send('done');
    send('start');
    send('error');
    const page = win.pull({ epoch: start.epoch, after: start.revision });
    const frames = page.frames as { kind: string; revision: string }[];
    assert.equal(frames.length, 13);
    if (!grant) assert.match(snapshot, /restricted/);
    assert.deepEqual(frames.map(f => f.revision), frames.map((_, i) => String(i + 1)));
    for (const raw of [snapshot, JSON.stringify(page)]) {
      assert.ok(raw.includes('text-secret'));
      assert.equal(raw.includes('thinking-secret'), grant);
      assert.doesNotMatch(raw, /private|toolcall-secret/);
    }
    assert.deepEqual(win.baseline().active, []);
  }
});

test('Pi slow readers rebaseline after eviction and continue at the exact index', () => {
  const { win, start, send } = source();
  send('start');
  send('text_start');
  for (let i = 0; i < 1050; i++) send('text_delta', 0, { delta: 'x' });
  assert.throws(() => win.pull({ epoch: start.epoch, after: '0' }), /stale_cursor/);
  const base = win.baseline();
  assert.equal(base.revision, '1052');
  assert.deepEqual((base.active as { blocks: { text: string }[] }[])[0]!.blocks[0]!.text, 'x'.repeat(1050));
  send('text_delta', 0, { delta: 'y' });
  const next = win.pull({ epoch: base.epoch, after: base.revision });
  assert.equal((next.frames as {index:number}[])[0]!.index, 1052);
  send('text_delta', 0, { delta: 'z'.repeat(262144) });
  assert.throws(() => win.baseline(), /stale_cursor/);
  send('done');
  assert.deepEqual(win.baseline().active, []);
});

test('Pi can rebaseline a fragmented preview after the reader falls out of the replay window', () => {
  const { win, start, send } = source();
  send('start');
  send('text_start');
  send('toolcall_start', 1, { toolCall: { name: 'read' } });
  for (let i = 0; i < 12000; i++) {
    send('text_delta', 0, { delta: 'x' });
    if (i % 2 === 0) send('toolcall_delta', 1, { delta: 'private' });
  }
  assert.throws(() => win.pull({ epoch: start.epoch, after: '0' }), /stale_cursor/);
  const base = win.baseline();
  const [active] = base.active as [{ next_index: number; blocks: { text?: string; name?: string }[] }];
  assert.equal(active.next_index, 18003);
  assert.equal(active.blocks[0]!.text, 'x'.repeat(12000));
  assert.equal(active.blocks[1]!.name, 'read');
  assert.doesNotMatch(JSON.stringify(base), /private/);
  send('text_delta', 0, { delta: '!' });
  const page = win.pull({ epoch: base.epoch, after: base.revision });
  assert.equal((page.frames as { index: number }[])[0]!.index, active.next_index);
  assert.equal(active.blocks[0]!.text.length, 12000);
});

test('Pi charges the final content and tool name in place of superseded values', () => {
  const { win, send } = source(true);
  send('start');
  send('thinking_start');
  send('thinking_delta', 0, { delta: 'x'.repeat(145000) });
  send('thinking_end', 0, { content: 'y'.repeat(145000) });
  send('toolcall_start', 1, { toolCall: { name: 'a'.repeat(90000) } });
  send('toolcall_end', 1, { toolCall: { name: 'read', arguments: 'private' } });
  send('text_start', 2);
  send('text_delta', 2, { delta: 'z'.repeat(90000) });
  const [active] = win.baseline().active as [{ blocks: { text?: string; name?: string }[] }];
  assert.deepEqual(active.blocks.map(block => block.text ?? block.name),
    ['y'.repeat(145000), 'read', 'z'.repeat(90000)]);
  assert.doesNotMatch(JSON.stringify(active), /private/);
});

test('Pi measures escaped content across delta boundaries and still rejects oversized prefixes', () => {
  const { win, send } = source();
  send('start');
  send('text_start');
  const piece = '\n"\\\0中😀';
  // Split the surrogate pair too. The next two frames keep both counters at three digits.
  for (const delta of piece.repeat(60).split('')) send('text_delta', 0, { delta });
  const padding = 262144 - Buffer.byteLength(JSON.stringify(win.baseline()));
  send('text_delta', 0, { delta: 'a'.repeat(150000) });
  send('text_delta', 0, { delta: 'b'.repeat(padding - 150000) });
  assert.equal(Buffer.byteLength(JSON.stringify(win.baseline())), 262144);
  send('text_delta', 0, { delta: '!' });
  assert.throws(() => win.baseline(), /payload_too_large/);
  send('text_delta', 0, { delta: '\0'.repeat(1000) });
  assert.throws(() => win.baseline(), /stale_cursor/);
  send('done');
  assert.deepEqual(win.baseline().active, []);
});

test('Pi retains at most 1024 blocks even when they contain no text', () => {
  const { win, send } = source();
  send('start');
  for (let i = 0; i < 1024; i++) send('text_start', i);
  const [active] = win.baseline().active as [{ blocks: unknown[] }];
  assert.equal(active.blocks.length, 1024);
  send('text_start', 1024);
  assert.throws(() => win.baseline(), /stale_cursor/);
});

test('Pi entry variants distinguish usage, context boundaries and restricted custom state', () => {
  const entries = [
    { type: 'message', message: { role: 'user' as const, content: 'hi' } },
    { type: 'model_change', provider: 'p', modelId: 'm' },
    { type: 'thinking_level_change', thinkingLevel: 'high' as const },
    { type: 'usage', kind: 'cache_warm', usage: { input: 0, cacheWrite1h: 3 }, note: 'secret' },
    { type: 'compaction', firstKeptEntryId: 'a', tokensBefore: 55, systemMessage: 'secret', summary: 'secret' },
    { type: 'branch_summary', fromId: 'a', summary: 'secret' },
    { type: 'custom', data: 'secret' },
    { type: 'custom_message', display: true, content: 'secret' },
    { type: 'label', targetId: 'a', label: 'public' },
    { type: 'session_info', name: 'named' },
    { type: 'context_edit', targetId: 'a', replacement: { content: 'secret' } }
  ];
  const rows = entries.flatMap((item, i) => projectPi('scope', { id: i ? String(i) : 'a', ...item }, false));
  const raw = JSON.stringify(rows);
  assert.doesNotMatch(raw, /secret/);
  assert.equal(rows.filter(f => f.kind === 'gap.recorded').length, 2);
  assert.equal(rows.filter(f => f.kind === 'message.committed').length, 1);
  assert.match(raw, /"input":"0","cache_write_1h":"3"/);
  assert.match(raw, /"tokens_before":"55"/);
  assert.match(raw, /"action":"replace"/);
  assert.equal(raw.split(String(rows[0]!.entity_id)).length - 1, 7);
});

test('Pi system, redaction, edit and tool execution do not leak native envelopes', () => {
  assert.deepEqual(projectPi('s', { id: 's', type: 'message', message: { role: 'system', content: 'private' } }, true), []);
  const rows = projectPi('s', { id: 'm', type: 'message', message: { role: 'assistant',
    content: [{ type: 'thinking', redacted: true, thinking: 'private' }] } }, true);
  assert.doesNotMatch(JSON.stringify(rows), /private|gap.recorded/);
  const result = { id: 'r', type: 'message', message: { role: 'toolResult' as const, toolCallId: 'c',
    content: 'edited', details: { diff: 'change', patch: 'patch', private: 'private' } } };
  assert.match(JSON.stringify(projectPi('s', result, false, true)), /edited.*change.*patch/);
  assert.doesNotMatch(JSON.stringify(projectPi('s', result, false)), /edited|patch/);
  const win = new LiveWindow();
  for (const phase of ['start','update','end']) win.push({ type: 'tool_execution_' + phase,
    toolName: 'plugin', toolCallId: 'c', durationMs: 5, args: 'private' }, false);
  const wire = JSON.stringify(win.pull({ epoch: win.baseline().epoch, after: '0' }));
  const live = (binding: string) => JSON.stringify(win.pull({ epoch: win.baseline().epoch, after: '0' }, binding));
  const call = String((projectPi('s', result, false, true)[0]!.payload as Record<string,unknown>).call_id);
  assert.equal(live('s').split(call).length, 4);
  assert.ok(!live('other').includes(call));
  assert.match(wire, /start.*update.*end.*duration_ms/);
  assert.doesNotMatch(wire, /private/);
});
