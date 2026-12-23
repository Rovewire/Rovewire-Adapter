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

test('turn survives assistant boundaries and late subscribers, without private RPC envelopes',()=>{
  const {win,start,send}=source(true);
  send('start');send('text_start');send('text_delta',0,{delta:'first'});send('done');
  send('start');send('thinking_start');send('thinking_delta',0,{delta:'second'});
  const before=win.baseline();
  assert.match(JSON.stringify(before.blocks),/first.*second/);
  send('thinking_end',0,{redacted:true,content:'secret'});
  assert.doesNotMatch(JSON.stringify(win.baseline()),/secret/);
  for(let i=0;i<1100;i++)send('text_delta',1,{delta:'x'});
  assert.equal(win.pull(start).reason,'ring_overflow');
  assert.equal(win.counts.frames,1024);
  const resumed=win.baseline();send('text_delta',1,{delta:'tail'});
  assert.match(JSON.stringify(win.pull(resumed)),/tail/);
});
test('Pi uses the bounded UTF-8 window for fragmented and escaped previews',()=>{
  const {win,send}=source();
  send('start');send('text_start');send('text_delta',0,{delta:'😀"'.repeat(40000)});
  assert.equal(win.baseline().truncated,true);
  for(let i=1;i<=256;i++)send('text_start',i);
  assert.equal(win.counts.blocks,256);
  assert.ok(win.counts.baseline<=524288);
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
  assert.match(wire,/plugin/);
  assert.match(wire, /start.*update.*end.*duration_ms/);
  assert.doesNotMatch(wire, /private/);
});

test('provider errors are failed turns with a bounded diagnostic, never raw error text',()=>{
  for(const [error,code] of [['401','authentication_required'],['403','provider_denied'],['429','rate_limited'],
    ['request timed out','provider_timeout'],['503','provider_unavailable'],
    ['404 model_not_found','model_unavailable'],['context_length_exceeded','context_length_exceeded']]){
    const message={role:'assistant' as const,stopReason:'error',errorMessage:error+' private',content:'private'};
    const rows=projectPi('s',{type:'message',id:'failed',message},false);
    assert.deepEqual(rows.map(r=>r.kind),['gap.recorded','turn.changed']);
    assert.match(JSON.stringify(rows),new RegExp(String(code)));
    assert.match(JSON.stringify(rows),/"status":"failed"/);
    assert.doesNotMatch(JSON.stringify(rows),/private/);
  }
});

test('proposal, execution, late replay and history share one binding-specific Pi call', () => {
  const { win, send } = source(true);
  const toolCall = { type:'toolCall' as const, id:'native-call', name:'write', arguments:{} };
  send('toolcall_end', 0, { toolCall });
  for (const phase of ['start','start','end','update']) {
    win.push({type:'tool_execution_'+phase, toolCallId:toolCall.id, toolName:toolCall.name}, true);
    assert.equal(win.counts.blocks, 1);
  }
  send('toolcall_end', 0, { toolCall });
  const records = projectPi('binding', {id:'message',type:'message',
    message:{role:'assistant',content:[toolCall]}}, true);
  const id = records.find(r => r.kind === 'tool.changed')!.entity_id;
  const snapshot = win.scoped('binding', win.baseline());
  const blocks = snapshot.blocks as {tool:{call_id:string,status:string}}[];
  assert.equal(blocks[0]!.tool.call_id, id);
  assert.equal(blocks[0]!.tool.status,'completed');
  const pull = win.scoped('binding',win.pull({epoch:win.epoch,after:'0'}));
  assert.doesNotMatch(JSON.stringify(pull),/native-call/);
  for (const f of pull.frames as {payload:{tool:{call_id:string}}}[]) assert.equal(f.payload.tool.call_id,id);
  assert.notDeepEqual(win.scoped('other',win.baseline()),snapshot);
});
