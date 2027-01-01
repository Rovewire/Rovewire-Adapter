import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {TurnHistory} from '../src/turn-history.js';
import { countPi, LiveWindow, projectPi } from '../src/pi-exchange.js';

import { historyPage, page, type LocalExchange, type Row } from '@rovewire-labs/common/session-exchange';
import type { PiSessionEntry } from '../src/types.js';

test('a Pi restart reprojects native text and stores only the confirmed turn proof',async t=>{
  const state=await mkdtemp(join(tmpdir(),'rw-pi-history-'));
  t.after(()=>rm(state,{recursive:true,force:true}));
  const branch:PiSessionEntry[]=[
    {id:'question',type:'message',message:{role:'user',content:'private question'}},
    {id:'answer',type:'message',message:{role:'assistant',content:'private reply',stopReason:'stop'}},
  ];
  const first=new TurnHistory(state);
  first.begin('session','attempt',null);
  await first.confirm('writer','session','attempt',branch,branch[1]!,'completed');
  first.release('session','attempt');
  const proof=join(state,'turn-ends');
  const files=await readdir(proof);
  assert.equal(files.length,1);
  assert.deepEqual(JSON.parse(await readFile(join(proof,files[0]!),'utf8')),{attempt:'attempt',status:'completed'});
  const x:LocalExchange={method:'host_exchange',revision:3,op:'history.page',request_id:'page',
    target:{session_id:'session',workspace_id:'w',binding_id:'scope'},
    route:{import:true,view_id:'view',native_window:4},body:{limit:50}};
  const page=await new TurnHistory(state).read(x,branch,false,false,'writer');
  const result=page.records as Row[];
  assert.match(JSON.stringify(result),/private question.*private reply/);
  assert.equal(result.at(-1)?.attempt_id,'attempt');
  const edited=structuredClone(branch);
  edited[1]!.message!.content='updated answer';
  const next=await new TurnHistory(state).read(x,edited,false,false,'writer');
  assert.match(JSON.stringify(next.records),/updated answer/);
  assert.doesNotMatch(JSON.stringify(next.records),/private reply/);
  assert.deepEqual(await readdir(state),['turn-ends']);
});

test('indexed history preserves every record across standalone usage, hidden messages and tool boundaries',async()=>{
  const source: PiSessionEntry[] = [
    {id:'u',type:'usage',usage:{input:10,output:1}},
    {id:'s',type:'message',message:{role:'system',content:'hidden'}},
    {id:'a',type:'message',message:{role:'assistant',content:[{type:'text',text:'a'},
      {type:'thinking',thinking:'summary'},{type:'toolCall',name:'read',id:'c'}]}},
    {id:'r',type:'message',message:{role:'toolResult',toolCallId:'c',content:[{type:'image'}]}},
    {id:'b',type:'branch_summary',usage:{}},
    {id:'c',type:'compaction',usage:{}},
    {id:'d',type:'usage'},
    {id:'e',type:'message',message:{role:'assistant',content:'done',stopReason:'stop'}},
  ];
  const project=(entry:PiSessionEntry)=>projectPi('scope',entry,false);
  const x:LocalExchange={method:'host_exchange',revision:3,op:'history.page',request_id:'page',
    target:{session_id:'s',workspace_id:'w',binding_id:'scope'},route:{import:true,view_id:'view'},body:{}};
  const all=page(x,source,project).records as Row[];
  const route: Row={...x.route,native_window:4};
  let before=all.length+1;
  const actual: Row[]=[];
  while(before>1){
    const body=actual.length ? {limit:2,before:String(before),through:String(all.length),view_id:'view'} : {limit:2};
    const current=await historyPage({...x,route,body},source,project,countPi);
    const checkpoint=current.checkpoint as Row;
    assert.equal(checkpoint.head,String(all.length));
    assert.ok(Number(checkpoint.first)<before);
    before=Number(checkpoint.first);
    route.checkpoint=checkpoint;
    actual.unshift(...current.records as Row[]);
  }
  assert.deepEqual(actual,all);
});

test('only confirmed assistant ends count as a terminal turn',()=>{
  for (const [stopReason,status] of [['stop','completed'],['aborted','interrupted'],['error','failed'],
    ['toolUse',undefined],['length',undefined],[undefined,undefined]] as const) {
    const rows = projectPi('scope',{id:'a',type:'message',message:{
      role:'assistant',content:'answer',...(stopReason && {stopReason})}},false);
    assert.equal(countPi({id:'a',type:'message',message:{
      role:'assistant',content:'answer',...(stopReason && {stopReason})}}),rows.length);
    const terminal = rows.filter(item=>item.kind==='turn.changed');
    assert.equal(terminal.length,status ? 1 : 0);
    if(status)assert.equal((terminal[0]!.payload as {status:string}).status,status);
  }
});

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
