import test from 'node:test';
import assert from 'node:assert/strict';
import { StdioRpc } from '../rpc.mjs';

// Drive the same pipes as a CLI, with no dependency on shell, PATH or timers.
const fixture = String.raw`
  const {createInterface} = require('node:readline');
  const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\r\n');
  const batch = (...frames) => process.stdout.write(frames.map(f => JSON.stringify({jsonrpc:'2.0',...f})+'\n').join(''));
  let turn, replies;
  createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params,result,error}=JSON.parse(line);
    if(method==='ordered'){
      batch({method:'changed',params:'before'}, {id,result:'response'}, {method:'changed',params:'after'});
    } else if(method==='two'){
      turn=id;
      replies=[];
      batch({id,method:'ask'}, {id:String(id),method:'ask'},
        {method:'$/cancel_request',params:{requestId:'unrelated'}},
        {method:'$/cancel_request',params:{requestId:id}},
        {method:'$/cancel_request',params:{requestId:id}},
        {method:'release'});
    } else if(!method && replies){
      replies.push({id,result,error});
      if(replies.length===2)send({id:turn,result:replies});
    } else if(method==='prompt'){
      turn=id;
      const text=Buffer.from(JSON.stringify({jsonrpc:'2.0',method:'progress',params:'中文✅'})+'\n');
      const cut=text.indexOf(0xe4)+1;
      process.stdout.write(text.subarray(0,cut));
      process.stdout.write(text.subarray(cut));
      send({id:1,method:'approve',params});
    } else if(!method)send({id:turn,result:result??error});
    else if(method==='echo')send({id,result:params});
    else if(method==='bad')process.stdout.write('{broken}\n');
    else if(method==='oversize')process.stdout.write('a'.repeat(8*1024*1024+1));
    else if(method==='failed')send({id,error:{code:-32000,message:'private diagnosis',data:{code:'auth'}}});
    else if(method==='hold')send({method:'holding'});
    else if(method==='exit')process.exit(17);
  });
`;
function client(t, options) {
  const rpc = new StdioRpc({
    command:process.execPath, args:['-e',fixture], cwd:process.cwd(), env:{}, ...options,
  });
  t.after(() => rpc.close());
  return rpc;
}

test('an approval can wait while other messages flow in both directions', async t => {
  const events = [];
  const rpc = client(t, {
    onNotification: (name, text) => events.push([name, text]),
    onRequest: async (name, value) => {
      assert.equal(name, 'approve');
      return rpc.call('echo', { id: value });
    },
  });
  assert.deepEqual(await rpc.call('prompt','cmd'), { id:'cmd' });
  assert.deepEqual(events, [['progress','中文✅']]);
  assert.equal((await rpc.call('echo', 'x'.repeat(192 * 1024))).length, 192 * 1024);
  await assert.rejects(rpc.call('failed'), e => {
    assert.equal(e.rpcCode,-32000);
    assert.equal(e.data.code,'auth');
    assert.doesNotMatch(JSON.stringify(e) + e.message, /private diagnosis/);
    return true;
  });
});

test('a reply is observed synchronously between notifications in the same write', {timeout:15000}, async t => {
  const wire = [], last = Promise.withResolvers();
  const rpc = client(t, { onNotification(method, value) {
    wire.push(value);
    if (value === 'after') last.resolve();
  } });
  const result = await rpc.call('ordered', {}, { onResult:value => wire.push(value) });
  await last.promise;
  assert.equal(result, 'response');
  assert.deepEqual(wire, ['before','response','after']);
  await assert.rejects(rpc.call('failed', {}, { onResult:assert.fail }), { rpcCode:-32000 });
});

test('reverse cancellation matches the exact ID and cannot cancel an outbound call with the same ID', async t => {
  const release = Promise.withResolvers();
  const withdrawn = [];
  const rpc = client(t, {
    onRequest:async (method, params, { id, signal }) => {
      signal.addEventListener('abort', () => withdrawn.push(id));
      await release.promise;
      return signal.aborted ? 'cancelled' : 'answered';
    },
    onNotification:method => { if (method === 'release') release.resolve(); },
  });
  const replies = await rpc.call('two', {});
  assert.deepEqual(withdrawn, [1]);
  assert.equal(replies.length, 2);
  assert.deepEqual(replies.find(r => r.id === 1), { id:1, result:'cancelled' });
  assert.deepEqual(replies.find(r => r.id === '1'), { id:'1', result:'answered' });
});

test('a channel shutdown also withdraws outstanding agent requests', {timeout:15000}, async t => {
  const offered = Promise.withResolvers();
  const rpc = client(t, {
    onRequest:async (method, params, { signal }) => {
      offered.resolve(signal);
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(null), {once:true}));
    },
  });
  const stopped = assert.rejects(rpc.call('prompt', 'ask'), { code:'cancelled' });
  const signal = await offered.promise;
  await rpc.close();
  await stopped;
  assert.equal(signal.aborted, true);
});

test('unknown client methods fail closed, cancellation settles only the intended request', async t => {
  const abort = new AbortController();
  const rpc = client(t, { onNotification: type => { if (type==='holding') abort.abort(); } });
  assert.equal((await rpc.call('prompt','a')).code, -32601);
  await assert.rejects(rpc.call('hold',{}, { signal:abort.signal, timeoutMs:0 }), { code:'cancelled' });
  assert.equal(await rpc.call('echo','still open'), 'still open');
  await assert.rejects(rpc.call('hold',{}, { timeoutMs:25 }), { code:'timeout' });
  assert.equal(await rpc.call('echo','next'), 'next');
  await rpc.close();
  await rpc.exited;
  await assert.rejects(rpc.call('echo','late'), { code:'unavailable' });
});

for (const method of ['bad','oversize','exit']) {
  test('reaps the owned process and rejects pending work on ' + method, async t => {
    const rpc = client(t);
    await assert.rejects(rpc.call(method,{}), { code:method==='exit'?'unavailable':'invalid_response' });
    await rpc.exited;
    await rpc.close();
  });
}

test('failed spawn and lifetime cancellation cannot leave a live channel', async t => {
  const rpc = client(t,{ command:process.execPath + '.missing-program' });
  await assert.rejects(rpc.call('echo',1), { code:'spawn_failed' });
  await rpc.exited;
  const lifetime = new AbortController();
  const held = client(t, {
    signal:lifetime.signal,
    onNotification: () => lifetime.abort(),
  });
  await assert.rejects(held.call('hold',{}), { code:'cancelled' });
  await held.exited;
});
