import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { connect } from 'node:net';
import { serve } from '@rovewire-labs/common/server';
import { budgets, Windows, TurnWindow, tail } from '@rovewire-labs/common/live-window';
import { validReply, validRequest, valid, manifest, reads } from '@rovewire-labs/common/manifest';
import { registry, responses } from '@rovewire-labs/common/contract-data';
import { exchange, respond, status } from '@rovewire-labs/common/session-exchange';

type Native = Record<string, any>;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const fixtures = JSON.parse(readFileSync('../contract-fixtures.json', 'utf8'));
function shape(k: string, v: unknown) {
  assert.ok(valid(responses.$defs[k], v, responses), k);
}

test('a framed host cancels stalled operations before the corresponding Gateway deadline', async t => {
  const token = 'a'.repeat(64);
  const calls = new EventEmitter();
  const server = serve({
    async exchange(_peer, command, signal, deadlineMs) {
      assert.ok(signal);
      calls.emit('dispatch', (command as Native).op, signal, deadlineMs);
      await once(signal, 'abort');
      throw new Error('aborted');
    },
    async close() {},
  }, token, 0);
  t.after(() => server.shutdown());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const {port} = address;
  t.mock.timers.enable({apis:['setTimeout']});
  async function check(op: string, before: number, expires: number) {
    const {request} = fixtures.find((f: Native) => f.request.op === op);
    const data = Buffer.from(JSON.stringify({revision:3, token, peer:'b'.repeat(64),
      command:{op:'host_exchange', exchange:request}}));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(data.length);
    const started = performance.now();
    const dispatched = once(calls, 'dispatch');
    const socket = connect(port, '127.0.0.1');
    const closed = once(socket, 'close');
    socket.end(Buffer.concat([header, data]));
    const [actual, signal, deadlineMs] = await dispatched;
    assert.ok(deadlineMs >= started + expires && deadlineMs <= performance.now() + expires);
    assert.equal(actual, op);
    t.mock.timers.tick(before);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(expires - before);
    assert.equal(signal.aborted, true);
    await closed;
  }
  await check('session.create', 90_000, 100_000);
  await check('state.wait', 25_000, 28_000);
  await check('live.pull', 25_000, 28_000);
  await check('interaction.respond', 15_000, 25_000);
});

test('closed paired request and response fixtures, including unknown field and revision rejection',()=>{
  assert.equal(fixtures.length,54);
  assert.deepEqual(fixtures.map((f: Native) => f.request.op).sort(), Object.keys(registry).sort());
  for(const {request,data}of fixtures){
    assert.ok(validRequest(request)&&validReply(data));
    assert.equal(request.op, data.op);
    assert.deepEqual(exchange(request), request);
    assert.throws(()=>exchange({...request,revision:2}));
    assert.equal(validReply({...data,extra:true}),false);
    assert.equal(validRequest({...request,body:{...request.body,unexpected:true}}),false);
  }
  shape('Manifest',manifest({host:'generic',adapter:'3',version:'v',content:['text'],enabled:reads}));
});
test('UTF-8 and escaped tail, block, argument and output hard limits',()=>{
  for(const limit of [budgets.block,budgets.tool])for(const length of [limit-2,limit-1]){
    const s='a'.repeat(length);assert.equal(size(tail(s,limit)),limit);
    const text=tail('茶"😀\n'.repeat(60000),limit);
    assert.ok(size(text)<=limit&&!text.includes('�'));
  }
  const w=new TurnWindow('a','t');
  w.text('id','text','a'.repeat(65537));
  w.tool('call','shell','start','running',{arguments:'x'.repeat(32769),output:'u'.repeat(32769)});
  const b=w.baseline() as Native;
  shape('Baseline',b);
  assert.ok(size(b.blocks[0])<=65536&&size(b.blocks[0])>=65534);
  assert.equal(size(b.blocks[1].tool.arguments),32768);
  assert.equal(size(b.blocks[1].tool.output),32768);
  assert.ok(b.truncated&&b.gaps.length);
});
test('late readers, atomic baselines, byte/frame overflow, 8 producer slots and immediate cleanup',async()=>{
  const pool=new Windows();
  let retained=0;
  for(let i=0;i<8;i++){
    const w=pool.reserve(String(i),()=>new TurnWindow('a','t'));
    const old=w.baseline();
    for(let n=0;n<19;n++)w.text(String(n),'reasoning','😀'.repeat(18000));
    assert.equal(w.pull(old).reason,'ring_overflow');
    assert.ok(w.counts.ring<=1048576&&w.counts.baseline<=524288);
    for(let n=0;n<1025;n++)w.text('part','text','x');
    assert.equal(w.counts.frames,1024);
    for(let n=0;n<257;n++)w.text('b'+n,'text','');
    assert.equal(w.counts.blocks,256);
    const baseline=w.baseline();
    const first=w.wait({...baseline,wait_ms:10000});
    w.text('b256','text','end');
    const batch=await first;
    assert.deepEqual(batch,w.pull(baseline));shape('Live',batch);
    retained+=w.counts.ring+w.counts.baseline+budgets.pending+budgets.queue;
  }
  assert.ok(retained<=18*1024*1024);
  assert.throws(()=>pool.reserve('9',()=>new TurnWindow('x','x')),/backpressure/);
  const old=pool.current('0')!;
  pool.clear();old.text('late','text','ignored');
  assert.deepEqual(old.counts,{blocks:0,baseline:0,frames:0,ring:0});
});
test('read routes cannot dispatch binding writes, including claims and resource writes', async () => {
  for (const op of ['message.submit','session.release','attempt.cancel','interaction.claim',
    'interaction.respond','resource.write','model.select','mode.select','session.resume']) {
    const fixture = fixtures.find((v:Native) => v.request.op === op);
    for (const mode of [undefined, 'read']) {
      const x = exchange({...fixture.request, route:{mode}});
      const reply = await respond(x, () => assert.fail('dispatched ' + op));
      assert.ok('error' in reply);
      assert.equal(reply.error.code, 'grant_denied', op);
      assert.equal(reply.error?.effect, 'none', op);
    }
  }
});

test('state.wait preserves a valid wire reply and never revises a snapshot for its reason',async()=>{
  const caps=manifest({host:'codex:local',version:'1',adapter:'1',enabled:[...reads,'state.wait'],content:['text']});
  for(const [occupancy,blocking,changed,reason] of [
    ['managed_active',false,false,'timeout'],['managed_active',false,true,'changed'],
    ['detached_idle',false,false,'idle'],['managed_active',true,false,'input_required']
  ] as const){
    const snapshot=status(caps,'head',occupancy,true,blocking?{
      pending_interactions_summary:{count:1,kinds:['approval'],blocking:true,claimable:false,unclaimed:false}
    }:{});
    const x=exchange({revision:3,method:'host_exchange',op:'state.wait',request_id:randomUUID(),
      target:{session_id:'s',binding_id:'b'},body:{after:changed?'old':snapshot.revision,timeout_ms:0}});
    const r:Native=await respond(x,()=>snapshot);
    assert.equal(r.result.reason,reason);
    assert.equal(r.result.revision,snapshot.revision);
    assert.ok(validReply(r),reason);
    assert.ok(!('reason' in snapshot));
  }
});

test('execution modes are opt-in, independent of access policy and scoped to one session', () => {
  const profile = { host:'local', adapter:'1', version:'1', content:['text'] };
  const legacy = manifest({ ...profile, enabled: [...reads, 'permission.select'] });
  shape('Manifest', legacy);
  assert.equal(Object.keys(legacy.operations).length, 52);
  assert.equal(legacy.operations['mode.list'], undefined);
  const native = manifest({ ...profile, enabled: [...reads, 'mode.list', 'mode.select'] });
  shape('Manifest', native);
  assert.equal(native.operations['mode.select']?.enabled, true);
  assert.equal(native.operations['permission.select']?.enabled, false);
  const request = fixtures.find((f: Native) => f.request.op === 'mode.select').request;
  assert.equal(validRequest({...request, body:{scope:'host_default', mode_id:'plan'}}), false);
});
