import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { StdioRpc } from '../rpc.mjs';
import { connect, sessionEnvironment, startupDirectory } from '../acp.mjs';

const fixture = fileURLToPath(new URL('acp-fixture.mjs', import.meta.url));
const timed = { timeout:15000 };

test('only native Hermes on WSL shares needs a local bootstrap directory', () => {
  const env = Object.freeze({USERPROFILE:'C:\\Users\\dev'});
  for (const cwd of ['\\\\wsl.localhost\\Ubuntu\\repo', '\\\\WSL$\\Ubuntu\\repo']) {
    assert.equal(startupDirectory('hermes', cwd, env), env.USERPROFILE);
    assert.equal(startupDirectory('kimi-code', cwd, env), cwd);
    assert.equal(startupDirectory('hermes', cwd, {USERPROFILE:'\\\\server\\share\\user'}), cwd);
  }
  for (const cwd of ['/home/dev/repo','C:\\repo','\\\\server\\share\\repo'])
    assert.equal(startupDirectory('hermes', cwd, env), cwd);
});

test('Kimi disables watching only for a selected share that cannot be monitored', () => {
  const unc = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo';
  const env = Object.freeze({HOME:'user'});
  const unavailable = code => () => { throw Object.assign(new Error(), {code}); };
  for (const code of ['EISDIR','ENOSYS','ENOTSUP','EINVAL']) {
    assert.deepEqual(sessionEnvironment('kimi-code',unc,env,unavailable(code)), {...env,KIMI_CODE_WATCH:'0'});
  }
  let probes = 0;
  const count = () => { probes++; };
  for (const explicit of [{Kimi_Code_Watch:'1'},{KIMI_CODE_WATCH:'0'}]) {
    assert.equal(sessionEnvironment('kimi-code',unc,explicit,count),explicit);
  }
  assert.equal(sessionEnvironment('kimi-code','C:\\repo',env,count),env);
  assert.equal(sessionEnvironment('cline',unc,env,count),env);
  assert.equal(probes,0);
  assert.equal(sessionEnvironment('kimi-code',unc,env,unavailable('EACCES')),env);
  const closed = [];
  const watch = (path, options) => ({
    on() {},
    close() { closed.push({path, ...options}); },
  });
  assert.equal(sessionEnvironment('kimi-code',unc,env,watch),env);
  assert.deepEqual(closed, [true,false].map(recursive => ({path:unc,persistent:false,recursive})));
  const partial = (path, options) => options.recursive ? watch(path,options) : unavailable('ENOTSUP')();
  assert.deepEqual(sessionEnvironment('kimi-code',unc,env,partial),{...env,KIMI_CODE_WATCH:'0'});
  assert.equal(closed.length,3);
});

test('Linux Kimi avoids a stalled session when the inotify quota is exhausted',
  {skip:process.platform !== 'linux'}, () => {
    const env = Object.freeze({HOME:'/private'});
    for (const code of ['EMFILE','ENFILE','ENOSPC']) {
      const monitor = (path, options) => {
        assert.equal(path,'/project');
        assert.deepEqual(options,{persistent:false,recursive:false});
        throw Object.assign(Error(),{code});
      };
      assert.deepEqual(sessionEnvironment('kimi-code','/project',env,monitor),{...env,KIMI_CODE_WATCH:'0'});
    }
    const explicit = {...env,KIMI_CODE_WATCH:'1'};
    assert.equal(sessionEnvironment('kimi-code','/project',explicit,assert.fail),explicit);
    assert.equal(sessionEnvironment('opencode','/project',env,assert.fail),env);
  });

async function client(t, scenario = 'normal', options = {}) {
  const driver = await connect({
    command:process.execPath, args:[fixture, scenario], cwd:process.cwd(), env:{},
    agent:'kimi-code', request:async () => { throw new Error('unexpected interaction'); },
    ...options,
  });
  t.after(() => driver.close());
  return driver;
}

test('initialize shares the cold session budget and reports expiry before native creation', timed, async t => {
  const calls = [];
  t.mock.method(StdioRpc.prototype, 'call', async (method, params, {timeoutMs}) => {
    calls.push({method, timeoutMs});
    throw Object.assign(new Error('private diagnostic'), {code:'timeout'});
  });
  const deadlineMs = performance.now() + 80_000;
  await assert.rejects(client(t, 'normal', {agent:'qoder', deadlineMs}), {code:'timeout'});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'initialize');
  assert.ok(calls[0].timeoutMs > 30_000 && calls[0].timeoutMs <= 75_000);
  await assert.rejects(client(t, 'normal', {deadlineMs:performance.now() + 1_000}), {code:'timeout'});
  assert.equal(calls.length, 1);
  await assert.rejects(client(t), {code:'timeout'});
  assert.deepEqual(calls[1], {method:'initialize', timeoutMs:30_000});
});

test('a cold create uses the remaining budget and never repeats an uncertain write', timed, async t => {
  const driver = await client(t);
  const calls = [];
  t.mock.method(StdioRpc.prototype, 'call', async (method, params, opts) => {
    calls.push({method, ms:opts.timeoutMs});
    opts.onDispatch?.();
    throw Object.assign(new Error('private diagnostic'), {code:'timeout'});
  });
  let sent = 0;
  const onDispatch = () => sent++;
  await assert.rejects(driver.open({deadlineMs:performance.now() + 1000, onDispatch}), {code:'timeout'});
  assert.equal(calls.length, 0);
  await assert.rejects(driver.open({deadlineMs:performance.now() + 90_000, onDispatch}), {code:'outcome_unknown'});
  assert.equal(sent, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'session/new');
  assert.ok(calls[0].ms > 60_000 && calls[0].ms <= 85_000);
});

test('an expired read leaves room to reply and cannot fall through to a new session', timed, async t => {
  const driver = await client(t);
  const calls = [];
  t.mock.method(StdioRpc.prototype, 'call', async (method, params, opts) => {
    calls.push({method, ms:opts.timeoutMs});
    throw Object.assign(new Error('private diagnostic'), {code:'timeout'});
  });
  await assert.rejects(driver.open({id:'source', readOnly:true, deadlineMs:performance.now()+18_000}), {code:'timeout'});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'session/load');
  assert.ok(calls[0].ms > 0 && calls[0].ms <= 13_000);
});

test('negotiates v1, lists opaque cursors and preserves commands sent before session/new returns', timed, async t => {
  const driver = await client(t);
  assert.equal(driver.version, '2.11.0');
  assert.equal(driver.capabilities.list, true);
  assert.equal(driver.capabilities.images, true);
  assert.equal(driver.capabilities.steer, false);
  assert.equal(driver.steer, undefined);
  assert.deepEqual(await driver.list({ cwd:process.cwd(), cursor:'opaque/1==' }), {
    items:[{ id:'source', title:'Example', cwd:process.cwd(), updatedAt:'2026-01-02T00:00:00Z' }],
    next:'opaque/2==', partial:true,
  });
  const { id, config } = await driver.open();
  assert.equal(id, 'new');
  assert.deepEqual(config.commands, [{ id:'init', label:'init', description:'Initialize' }]);
  assert.deepEqual(config.permissions.map(o => o.id), ['default','plan','auto','yolo']);
  assert.deepEqual(config.modes, []);
  await assert.rejects(driver.open(), { code:'session_busy' });
  assert.deepEqual(await driver.prompt({ text:'image', images:[{ data:'YWJj', mimeType:'image/png' }] }),
    { stopReason:'end_turn' });
  await Promise.all([driver.close(), driver.close(), driver.exited]);
});

for (const scenario of ['load','fork','resume','limited','fallback']) {
  test('opens an existing session via ' + scenario + ' without live replay leakage', timed, async t => {
    const events = [];
    const driver = await client(t, scenario, { onEvent:e => events.push(e) });
    const replay = scenario === 'load' || scenario === 'fork';
    if (scenario === 'limited') {
      await assert.rejects(driver.list(), { code:'unsupported_capability' });
      await assert.rejects(driver.open({ id:'source', fork:true }), { code:'unsupported_capability' });
    }
    const opened = await driver.open({ id:'source', fork:scenario === 'fork', replay });
    assert.equal(opened.id, scenario === 'fork' ? 'child' : 'source');
    assert.equal(opened.config.permission, scenario === 'resume' ? 'auto' : 'plan');
    assert.deepEqual(opened.history, replay ? [
      { role:'user', text:'request' }, { role:'assistant', text:'one!' }, { role:'assistant', text:'two' },
    ] : undefined);
    assert.deepEqual(events, []);
    if (scenario === 'limited') {
      await assert.rejects(driver.prompt({ text:'image', images:[{ data:'YWJj', mimeType:'image/png' }] }),
        { code:'unsupported_capability' });
    }
    await driver.prompt({ text:'next' });
    assert.deepEqual(events, [{ type:'text', text:'next' }]);
  });
}

test('failed child replay closes the channel without issuing another fork', timed, async t => {
  const driver = await client(t, 'fork-error');
  const options = { id:'source', fork:true, replay:true };
  await assert.rejects(driver.open(options), { code:'outcome_unknown' });
  await driver.exited;
  await assert.rejects(driver.open(options), { code:'unavailable' });
});

test('read import loads exactly one existing session and never enables a live turn or control change', timed, async t => {
  const received = [];
  const driver = await client(t, 'read-import', {
    onEvent:event => received.push(event), request:input => received.push(input),
  });
  assert.equal(driver.capabilities.readOnlyReplay, true);
  await assert.rejects(driver.open({ readOnly:true }), { code:'invalid_request' });
  await assert.rejects(driver.open({ id:'source', readOnly:true, fork:true }), { code:'invalid_request' });
  await assert.rejects(driver.open({ id:'source', readOnly:true, replay:false }), { code:'invalid_request' });
  const result = await driver.open({ id:'source', readOnly:true, replay:true });
  assert.equal(result.id, 'source');
  assert.deepEqual(result.history, [
    { role:'user', text:'request' }, { role:'assistant', text:'one!' }, { role:'assistant', text:'two' },
  ]);
  await assert.rejects(driver.select('permission','yolo'), { code:'unsupported_semantics' });
  await assert.rejects(driver.prompt({ text:'next' }), { code:'unsupported_semantics' });
  await assert.rejects(driver.list(), { code:'unsupported_semantics' });
  await assert.rejects(driver.open(), { code:'session_busy' });
  assert.deepEqual(received, []);
  await driver.close();
});

for (const scenario of ['read-interactive','read-mismatch','resume-only']) {
  test('read import cannot be completed via ' + scenario, timed, async t => {
    const received = [];
    const driver = await client(t, scenario, {
      onEvent:event => received.push(event), request:input => received.push(input),
    });
    assert.equal(driver.capabilities.readOnlyReplay, scenario !== 'resume-only');
    await assert.rejects(driver.open({ id:'source', readOnly:true }), { code:'history_unavailable' });
    assert.deepEqual(received, []);
  });
}

test('reports only a confirmed selection and consumes unsolicited config and slash command changes', timed, async t => {
  const changes = [];
  const driver = await client(t, 'normal', { onEvent:e => changes.push(e) });
  await driver.open();
  await assert.rejects(driver.select('permission', 'invented'), { code:'unsupported_capability' });
  await assert.rejects(driver.select('permission', 'auto'), { code:'outcome_unknown' });
  await assert.rejects(driver.select('permission', 'yolo'), { code:'execution_failed' });
  assert.equal(changes.at(-1).config.permission, 'default');
  assert.equal((await driver.select('permission', 'plan')).permission, 'plan');
  await driver.prompt({ text:'change' });
  assert.equal(changes.at(-1).type, 'config');
  assert.equal(changes.at(-1).config.permission, 'plan');
  assert.equal(changes.at(-1).config.commands[0].id, 'review');
});

test('round trips distinct native approvals and typed answers during a streaming turn', timed, async t => {
  const events = [], requests = [];
  const driver = await client(t, 'normal', {
    onEvent:event => events.push(event),
    request:async input => {
      requests.push(input);
      return input.kind === 'approval' ? 'allow-session' : { answers:[['alpha'],['b','a'],['  user text  ']] };
    },
  });
  await driver.open();
  assert.deepEqual(await driver.prompt({ text:'interact' }), { stopReason:'end_turn' });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].title, 'Read file');
  assert.match(requests[0].description, /sample/);
  assert.deepEqual(requests[0].options.map(o => [o.id, o.kind]), [
    ['read:once','allow_once'], ['allow-project','allow_always'], ['allow-session','allow_always'],
    ['reject','reject_once'], ['never','reject_always'],
  ]);
  assert.deepEqual(requests[1].questions.map(q => [q.id, q.multiple]), [
    ['target',false], ['features',true], ['reason',false],
  ]);
  assert.deepEqual(requests[1].questions[0].options, [{ id:'alpha', label:'First' }]);
  assert.deepEqual(events.slice(0,3).map(e => [e.id,e.name,e.status]), [
    ['read','Read file','pending'], ['read','Read file','running'], ['read','Read file','completed'],
  ]);
  assert.deepEqual(JSON.parse(events[2].input), { path:'sample' });
  assert.equal(events[2].output, 'read result');
  assert.deepEqual(events.slice(3), [
    { type:'reasoning', text:'thinking' }, { type:'text', text:'answer' }, { type:'text', text:'!' },
    { type:'plan', items:[{ text:'Read', state:'completed' }] }, { type:'usage', used:36, total:8192 },
  ]);
});

test('never exposes unrelated sessions or acts as a filesystem or terminal client', timed, async t => {
  const events = [];
  const driver = await client(t, 'normal', { onEvent:e => events.push(e) });
  await driver.open();
  assert.deepEqual(await driver.prompt({ text:'isolation' }), { stopReason:'end_turn' });
  assert.deepEqual(events, []);
});

test('prompt cancellation withdraws pending approvals, waits for the native stop and allows reuse', timed, async t => {
  const cancel = new AbortController();
  const offered = Promise.withResolvers(), late = Promise.withResolvers();
  const driver = await client(t, 'normal', { request:input => { offered.resolve(input); return late.promise; } });
  await driver.open();
  const prompt = driver.prompt({ text:'cancel', signal:cancel.signal });
  const card = await offered.promise;
  assert.equal(card.kind, 'approval');
  assert.equal(card.signal.aborted, false);
  await assert.rejects(driver.prompt({ text:'overlap' }), { code:'session_busy' });
  cancel.abort();
  assert.equal(card.signal.aborted, true);
  assert.deepEqual(await prompt, { stopReason:'cancelled' });
  late.resolve('allow-project');
  await assert.rejects(driver.prompt({ text:'never dispatch', signal:cancel.signal }), { code:'cancelled' });
  assert.equal((await driver.prompt({ text:'next' })).stopReason, 'end_turn');
});

test('steering requires advertised support and injected confirmation on a live turn', timed, async t => {
  const ready = Promise.withResolvers();
  const driver = await client(t, 'steer', { onEvent:e => ready.resolve(e) });
  assert.equal(driver.capabilities.steer, true);
  await driver.open();
  await assert.rejects(driver.steer('idle'), { code:'unsupported_semantics' });
  const prompt = driver.prompt({ text:'steer' });
  await ready.promise;
  await assert.rejects(driver.steer('late'), { code:'unsupported_semantics' });
  await driver.steer('more');
  assert.equal((await prompt).stopReason, 'end_turn');
});

test('lifetime abort closes the owned channel even when the prompt has no deadline', timed, async t => {
  const lifetime = new AbortController();
  const driver = await client(t, 'normal', { signal:lifetime.signal, onEvent:() => lifetime.abort() });
  await driver.open();
  await assert.rejects(driver.prompt({ text:'hang' }), { code:'cancelled' });
  await driver.exited;
});

test('classifies auth and incompatible protocol failures without carrying diagnostic data', timed, async t => {
  await assert.rejects(client(t, 'version'), { code:'unsupported_version' });
  const driver = await client(t, 'auth');
  await assert.rejects(driver.open(), err => {
    assert.equal(err.code, 'authentication_required');
    assert.equal(err.message, err.code);
    assert.equal(err.rpcMessage, undefined);
    assert.equal(err.data, undefined);
    assert.doesNotMatch(JSON.stringify(err), /private|diagnostic|token/);
    return true;
  });
});

test('does not retry a dispatched prompt after losing the agent', timed, async t => {
  const driver = await client(t);
  await driver.open();
  await assert.rejects(driver.prompt({ text:'break' }), { code:'outcome_unknown' });
  await driver.exited;
});

// Write complete bursts to one pipe. No timers separate the setter response,
// the following native updates, or two concurrent requests from the agent.
const bursts = String.raw`
  const {createInterface} = require('node:readline');
  const send = (...frames) => process.stdout.write(frames.map(f =>
    JSON.stringify({jsonrpc:'2.0', ...f}) + '\n').join(''));
  const modes = currentValue => ({configOptions:[{
    id:'mode', category:'mode', type:'select', currentValue,
    options:['default','plan','auto'].map(value => ({value,name:value})),
  }]});
  const update = (sessionUpdate, fields) => ({method:'session/update',
    params:{sessionId:'active',update:{sessionUpdate,...fields}}});
  const mode = currentModeId => update('current_mode_update',{currentModeId});
  const question = id => ({id,method:'elicitation/create',params:{
    sessionId:'active', mode:'form', message:typeof id, requestedSchema:{
      type:'object', properties:{value:{type:'string'}}, required:['value'],
    },
  }});
  const cancel = requestId => ({method:'$/cancel_request',params:{requestId}});
  let prompt;
  createInterface({input:process.stdin}).on('line', line => {
    const {id,method,params,result} = JSON.parse(line);
    if (method === 'initialize') send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
    else if (method === 'session/new' || method === 'session/load') {
      send(update('available_commands_update',{availableCommands:[{name:'help'}]}),
        update('config_option_update',modes('auto')),
        {id,result:{sessionId:'active',...modes('default')}},
        mode('default'), update('config_option_update',modes('auto')), mode('plan'));
    } else if (method === 'session/set_config_option') {
      if (params.value === 'default') {
        send({id,result:{}}, update('available_commands_update',{availableCommands:[{name:'review'}]}));
      } else if (params.value === 'plan') {
        const choices = modes('auto');
        choices.configOptions[0].options = choices.configOptions[0].options.filter(o => o.value !== 'plan');
        send({id,result:choices});
      } else send({id,result:modes(params.value)}, update('config_option_update',modes('default')));
    } else if (method === 'session/prompt') {
      prompt=id;
      send(question(id), question(String(id)), cancel('absent'), cancel(id), cancel(id));
    } else if (!method && id === prompt && result?.action === 'cancel') {
      send(update('agent_message_chunk',{content:{type:'text',text:'continue'}}));
    } else if (!method && id === String(prompt) && result?.action === 'accept' &&
               result.content.value === 'user reply') {
      send({id:prompt,result:{stopReason:'end_turn'}});
    } else process.exit(9);
  });
`;

test('setup and selection use the last applicable frame in a single stdout write', timed, async t => {
  const changes = [];
  const driver = await client(t, 'ordered', { args:['-e',bursts], onEvent:e => changes.push(e) });
  const { config } = await driver.open();
  assert.equal(config.permission, 'plan');
  assert.equal(config.commands[0].id, 'help');
  await assert.rejects(driver.select('permission','auto'), {code:'execution_failed'});
  assert.deepEqual(changes.map(e => e.config.permission), ['default']);
});

test('a command notification cannot resurrect an unconfirmed preset, but a fresh native picker can', timed, async t => {
  const changes = [], commands = Promise.withResolvers();
  const driver = await client(t, 'ordered', { args:['-e',bursts], onEvent:({config}) => {
    changes.push(config);
    if (config.commands?.[0].id === 'review') commands.resolve();
  } });
  assert.equal((await driver.open()).config.permission, 'plan');
  await assert.rejects(driver.select('permission','default'), error =>
    error.code === 'outcome_unknown' && !error.currentObserved);
  await commands.promise;
  assert.ok(changes.every(c => c.permission === undefined));
  assert.deepEqual(changes.at(-1).permissions.map(o => o.id), ['default','plan','auto']);
  await assert.rejects(driver.select('permission','plan'), {code:'outcome_unknown',currentObserved:true});
  assert.equal(changes.at(-1).permission, 'auto');
  assert.deepEqual(changes.at(-1).permissions.map(o => o.id), ['default','auto']);
});

test('read replay observes post-response settings without creating a live interaction', timed, async t => {
  const driver = await client(t, 'read-order', { args:['-e',bursts], onEvent:assert.fail, request:assert.fail });
  const { config, history } = await driver.open({ id:'active', readOnly:true });
  assert.equal(config.permission, 'plan');
  assert.deepEqual(history, []);
});

test('agent cancellation withdraws only its matching question and leaves the prompt running', timed, async t => {
  const signals = new Map(), live = Promise.withResolvers();
  const events = [];
  const driver = await client(t, 'withdraw', {
    args:['-e',bursts],
    request:({title, signal}) => {
      signals.set(title, signal);
      if (title === 'string') return live.promise;
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(null), {once:true}));
    },
    onEvent:event => {
      if (event.type !== 'text') return;
      events.push([event.text, signals.get('number').aborted, signals.get('string').aborted]);
      live.resolve({ answers:[['user reply']] });
    },
  });
  await driver.open();
  assert.equal((await driver.prompt({ text:'questions' })).stopReason, 'end_turn');
  assert.equal(signals.size, 2);
  assert.deepEqual(events, [['continue',true,false]]);
  assert.equal(signals.get('string').aborted, false);
});

test('opening titles are scoped by native ID and only an explicit clear removes one', timed, async t => {
  const events = [];
  const driver = await client(t,'title-events',{onEvent:e => events.push(e)});
  assert.equal((await driver.open()).title,'Existing');
  await driver.prompt({text:'replace and clear'});
  assert.deepEqual(events.filter(e => e.type === 'title'), [
    {type:'title',title:'Updated'}, {type:'title',title:null},
  ]);
});

test('session titles require the negotiated ACP capability and a stored value', timed, async t => {
  const driver = await client(t, 'titles');
  assert.equal(driver.capabilities.rename,true);
  await driver.open();
  assert.equal(await driver.rename(' Project notes '), 'Project notes');
  await assert.rejects(driver.rename('unconfirmed'), {code:'outcome_unknown'});
  await driver.close();
  const older = await client(t);
  assert.equal(older.rename,undefined);
});

for (const [scenario,expected] of [
  ['success','end_turn'],['split','end_turn'],['error','failed'],['cancel','cancelled'],
]) {
  test('Kimi waits for the native compaction result after ACP end_turn: ' + scenario, timed, async t => {
    const ready = Promise.withResolvers();
    const events = [];
    const driver = await client(t, 'compact-' + scenario, {onEvent:event => {
      events.push(event);
      if (event.title === 'past prompt reply') ready.resolve();
    }});
    await driver.open();
    const controller = new AbortController();
    const result = driver.prompt({text:'/compact preserve filenames', signal:controller.signal, compact:true});
    await ready.promise;
    await assert.rejects(driver.prompt({text:'new task'}), {code:'session_busy'});
    if (scenario === 'cancel') controller.abort();
    else await driver.list();
    assert.deepEqual(await result, {stopReason:expected,replay:expected === 'end_turn' ? 'compacted' : 'local'});
    assert.doesNotMatch(JSON.stringify(events),/private native diagnostic/);
  });
}

test('Kimi compaction distinguishes a rejected command from an unconfirmed exit', timed, async t => {
  const events = [];
  const first = await client(t, 'compact-reject', {onEvent:event => events.push(event)});
  await first.open();
  const input = {text:'/compact preserve filenames',compact:true};
  assert.equal((await first.prompt(input)).stopReason,'failed');
  assert.doesNotMatch(JSON.stringify(events),/private native diagnostic/);
  await first.close();
  const ready = Promise.withResolvers();
  const next = await client(t, 'compact-closed', {onEvent:event => {
    if (event.title === 'past prompt reply') ready.resolve();
  }});
  await next.open();
  const rejected = assert.rejects(next.prompt(input), {code:'outcome_unknown'});
  await ready.promise;
  await next.list().catch(() => {});
  await rejected;
});

test('an image-only user turn separates anonymous answers without replaying bytes', timed, async t => {
  const driver = await client(t,'image-boundary');
  const {history} = await driver.open({id:'source',replay:true,readOnly:true});
  assert.deepEqual(history.slice(-2),[{role:'assistant',text:'before'},{role:'assistant',text:'after'}]);
});

test('Kimi marks the model stream separately from local status notices for replay', timed, async t => {
  const events = [];
  const driver = await client(t,'normal',{onEvent:event=>events.push(event)});
  await driver.open();
  await driver.prompt({text:'notice'});
  assert.deepEqual(events.filter(e=>e.type==='text'),[
    {type:'text',text:'Retrying'},{type:'text',text:'reply',tagged:true},
  ]);
});

test('Copilot rename checks the durable ID on both sides of one slash command', timed, async t => {
  for (const scenario of ['title','no-ack','withdrawn','missing','foreign','shadow','custom']) {
    const events = [];
    const driver = await client(t,'copilot-' + scenario,{agent:'copilot',onEvent:e => events.push(e)});
    const {config} = await driver.open();
    const enabled = !['shadow','custom'].includes(scenario);
    assert.equal(!!config.commandRename,enabled);
    if (scenario === 'title') {
      await assert.rejects(driver.rename('first\nsecond'), {code:'invalid_request'});
      await assert.rejects(driver.rename('first\u2028second'), {code:'invalid_request'});
      await assert.rejects(driver.rename('cancelled',{signal:AbortSignal.abort()}), {code:'cancelled'});
      assert.equal(await driver.rename(' 新标题 '),'新标题');
    } else {
      const code = {'no-ack':'outcome_unknown',withdrawn:'stale_revision',missing:'unsupported_semantics',
        foreign:'unsupported_semantics'}[scenario];
      await assert.rejects(driver.rename('新标题'),{code:code ?? 'unsupported_capability'});
    }
    assert.ok(!events.some(e => ['title','text'].includes(e.type)));
    await driver.close();
  }
});

test('Hermes confirms only a marked, bounded replay before the next prompt', timed, async t => {
  for (const scenario of ['marked','merged','fallback','unmarked','extra','short']) {
    const events = [];
    const driver = await client(t,'hermes-' + scenario,{agent:'hermes',onEvent:e => events.push(e)});
    await driver.open();
    const result = driver.prompt({text:'/compress',verifyCompression:true});
    if (['marked','merged','fallback'].includes(scenario)) {
      assert.deepEqual(await result,{stopReason:'end_turn',replay:'local',
        compressed:[{role:'assistant',text:'earlier summary'},{role:'user',text:'kept'}]});
      assert.equal(events.at(-1).type,'config');
      assert.equal(events.at(-1).config.permission,'plan');
      assert.equal((await driver.prompt({text:'next'})).stopReason,'end_turn');
    } else {
      await assert.rejects(result,{code:'outcome_unknown'});
    }
    assert.ok(!JSON.stringify(events).includes('earlier summary'));
    await driver.close();
  }
});

test('Hermes title requires both the qualified installation and the local command', timed, async t => {
  for (const installedVersion of ['0.22.7','0.22.7+395.g36b29e8']) {
    const driver = await client(t,'hermes-title',{agent:'hermes',installedVersion});
    const {config} = await driver.open();
    if (installedVersion === '0.22.7') {
      assert.equal(config.commandRename,undefined);
      assert.equal(driver.rename,undefined);
    } else {
      assert.equal(config.commandRename,'title');
      assert.equal(await driver.rename('新标题'),'新标题');
    }
    await driver.close();
  }
});

test('Kimi retry and review notices exclude provider diagnostics even before a model reply', timed, async t => {
  const events = [];
  const driver = await client(t,'notice-only',{onEvent:e => events.push(e)});
  await driver.open();
  assert.equal((await driver.prompt({text:'notice-only'})).stopReason,'cancelled');
  assert.deepEqual(events.map(e => e.text.trim()),[
    'Model request failed; retrying (attempt 2)','Model request failed; retrying (attempt 2)',
    'Tool approval review unavailable',
  ]);
  assert.ok(events.every(e => e.notice));
  assert.doesNotMatch(JSON.stringify(events),/private/);
});
