import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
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

// Place the load reply, cancellation and individual bytes on precise sides
// of a frame boundary. Reuse one block and record sizes only for image data.
const MiB = 1024 * 1024;
const block = Buffer.alloc(64 * 1024, 65);
const frame = msg => JSON.stringify({jsonrpc:'2.0', ...msg}) + '\n';
const envelopeBytes = msg => Buffer.byteLength(frame(msg)) - '<bytes>'.length - 1;
const image = { type:'image', mimeType:'image/png', data:'<bytes>' };
const update = (content, sessionId = 's', sessionUpdate = 'user_message_chunk') =>
  ({ method:'session/update', params:{ sessionId, update:{ sessionUpdate, content } } });

function replayPipe(t) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    pid:123, exitCode:null, signalCode:null, stdin, stdout, kill:assert.fail,
  });
  const events = [];
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  let rpc;
  try {
    rpc = new StdioRpc({
      command:process.execPath, args:[], cwd:process.cwd(), env:{},
      onNotification(method, params) {
        const content = params?.update?.content;
        events.push([method, content?.type, content?.data?.length ?? content?.text?.length]);
      },
      onRequest() { events.push('request'); },
    });
  } finally { spawn.mock.restore(); }
  t.after(() => {
    child.exitCode = 0;
    child.emit('exit', 0);
    return rpc.close();
  });
  return { rpc, stdin, stdout, events };
}

function fill(stdout, bytes) {
  for (; bytes >= block.length; bytes -= block.length) stdout.write(block);
  if (bytes) stdout.write(block.subarray(0, bytes));
}

function largeLine(stdout, message, { bytes = 8 * MiB, suffix = '', next = '' } = {}) {
  const [prefix, tail] = frame(message).split('<bytes>');
  stdout.write(prefix);
  fill(stdout, bytes - suffix.length);
  stdout.write(suffix + tail + next);
}

test('load accepts 6 and 8 MiB images in wire order and continues with ordinary frames', async t => {
  const { rpc, stdout, events } = replayPipe(t);
  const load = rpc.call('session/load', {sessionId:'s'}, {onResult:() => events.push('loaded')});
  const text = frame(update({type:'text', text:'中文'}));
  largeLine(stdout, update(image), {next:text});
  const encoded = 4 * Math.ceil(8 * MiB / 3);
  largeLine(stdout, update(image, 's', 'agent_message_chunk'), {
    bytes:encoded, suffix:'=', next:frame({id:1, result:{sessionId:'s'}}) + text,
  });
  assert.deepEqual(await load, {sessionId:'s'});
  assert.deepEqual(events, [
    ['session/update','image',8 * MiB], ['session/update','text',2],
    ['session/update','image',encoded], 'loaded', ['session/update','text',2],
  ]);
});

test('the ordinary 8 MiB limit still counts UTF-8 and JSON bytes during a load', async t => {
  const { rpc, stdout, events } = replayPipe(t);
  const message = update({type:'text', text:'<bytes>'}, '图片');
  const bytes = 8 * MiB - envelopeBytes(message);
  const rejected = assert.rejects(rpc.call('session/load', {sessionId:'图片'}), {code:'invalid_response'});
  largeLine(stdout, message, {bytes});
  largeLine(stdout, message, {bytes:bytes + 1});
  await rejected;
  assert.deepEqual(events, [['session/update','text',bytes]]);
});

test('a valid image cannot lend its unused bytes to other fields', async t => {
  const { rpc, stdout, events } = replayPipe(t);
  const message = update(image, '图片');
  const meta = message.params.update._meta = {label:''};
  meta.label = 'x'.repeat(64 * 1024 - envelopeBytes(message));
  const rejected = assert.rejects(rpc.call('session/load', {sessionId:'图片'}), {code:'invalid_response'});
  largeLine(stdout, message);
  meta.label += 'x';
  largeLine(stdout, message);
  await rejected;
  assert.deepEqual(events, [['session/update','image',8 * MiB]]);
});

for (const [name, message, options] of [
  ['another session', update(image, 'other')],
  ['a settings update', update(image, 's', 'current_mode_update')],
  ['a reverse request', {...update(image), id:1}],
  ['a permission request', {...update(image), method:'session/request_permission', id:2}],
  ['a load response', {id:1, result:update(image)}],
  ['a mixed envelope', {...update(image), result:{}}],
  ['an oversized metadata field', update({...image, data:'YQ==', _meta:{label:'<bytes>'}})],
  ['non-image content', update({...image, type:'audio'})],
  ['a non-image media type', update({...image, mimeType:'text/plain'})],
  ['invalid base64', update(image), {suffix:'=A'}],
  // One extra decoded byte fits in the same number of base64 characters.
  ['an image over 8 MiB', update(image), {bytes:4 * Math.ceil(8 * MiB / 3)}],
]) {
  test('load rejects an oversized frame carrying ' + name, async t => {
    const { rpc, stdout, events, stdin } = replayPipe(t);
    const rejected = assert.rejects(rpc.call('session/load', {sessionId:'s'}), {code:'invalid_response'});
    largeLine(stdout, message, options);
    assert.equal(stdin.writable, false);
    await rejected;
    assert.deepEqual(events, []);
  });
}

test('a load cannot adopt a frame started before dispatch', async t => {
  const { rpc, stdout } = replayPipe(t);
  stdout.write(' ');
  const rejected = assert.rejects(rpc.call('session/load', {sessionId:'s'}), {code:'invalid_response'});
  largeLine(stdout, update(image));
  await rejected;
});

test('an outbound load notification cannot grant a replay allowance', async t => {
  const { rpc, stdout, stdin } = replayPipe(t);
  await rpc.notify('session/load', {sessionId:'s'});
  const rejected = assert.rejects(rpc.call('session/prompt', {sessionId:'s'}), {code:'invalid_response'});
  stdout.write(frame(update(image)).split('<bytes>')[0]);
  fill(stdout, 8 * MiB);
  assert.equal(stdin.writable, false);
  await rejected;
});

test('the load reply ends the exception before the next line in the same read', async t => {
  const { rpc, stdout, events } = replayPipe(t);
  const load = rpc.call('session/load', {sessionId:'s'});
  const rejected = assert.rejects(rpc.call('session/resume', {sessionId:'s'}), {code:'invalid_response'});
  const [prefix, tail] = frame(update(image)).split('<bytes>');
  stdout.write(frame({id:1, result:{}}) + prefix);
  fill(stdout, 8 * MiB);
  stdout.write(tail);
  assert.deepEqual(await load, {});
  await rejected;
  assert.deepEqual(events, []);
});

test('an unterminated replay has a hard byte limit', async t => {
  const { rpc, stdout, stdin } = replayPipe(t);
  const rejected = assert.rejects(rpc.call('session/load', {sessionId:'s'}), {code:'invalid_response'});
  const [prefix] = frame(update(image)).split('<bytes>');
  stdout.write(prefix);
  fill(stdout, 4 * Math.ceil(8 * MiB / 3) + 64 * 1024 - Buffer.byteLength(prefix));
  assert.equal(stdin.writable, true);
  stdout.write('A');
  assert.equal(stdin.writable, false);
  await rejected;
});

for (const code of ['cancelled','timeout']) {
  test('a partial oversized frame is released when its load ends with ' + code, async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    const { rpc, stdout } = replayPipe(t);
    const controller = new AbortController();
    const load = assert.rejects(rpc.call('session/load', {sessionId:'s'},
      {signal:controller.signal, timeoutMs:10}), {code});
    const other = assert.rejects(rpc.call('session/list', {}), {code:'invalid_response'});
    stdout.write(frame(update(image)).split('<bytes>')[0]);
    fill(stdout, 8 * MiB);
    assert.equal(stdout.listenerCount('data'), 1);
    if (code === 'cancelled') controller.abort();
    else t.mock.timers.tick(10);
    assert.equal(stdout.listenerCount('data'), 0);
    await Promise.all([load, other]);
  });
}
