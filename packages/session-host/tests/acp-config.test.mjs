import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionConfig } from '../acp-config.mjs';

const option = value => ({ value, name:value, _meta:{ token:'hidden' } });
const picker = (id, category, currentValue, ids) => ({
  id, category, currentValue, type:'select', options:ids.map(option),
});
const modes = (currentModeId, ids) => ({
  currentModeId, availableModes:ids.map(id => ({ id, name:id })),
});
const models = (currentModelId, ids) => ({
  currentModelId, availableModels:ids.map(modelId => ({ modelId, name:modelId })),
});

test('Kimi groups, thought_level and permission modes are replaced together on model changes', async () => {
  const config = new SessionConfig('kimi-code');
  const ids = ['default','plan','auto','yolo'];
  const mode = picker('mode','mode','default',ids);
  const model = picker('model','model','test/one',[]);
  model.options = [
    { group:'native', name:'Grouped', options:[option('test/one')] },
    { group:'other', name:'More', options:[{ ...option('provider/a/b'), description:'Second model' }] },
  ];
  const thought = picker('thinking','thought_level','on',['off','on']);
  config.apply({ modes:modes('default',ids), configOptions:[model, thought, mode] });
  assert.deepEqual(config.snapshot.models, [
    { id:'test/one', label:'test/one' }, { id:'provider/a/b', label:'provider/a/b', description:'Second model' },
  ]);
  assert.equal(config.snapshot.mode, undefined);
  assert.deepEqual(config.snapshot.modes, []);
  assert.deepEqual(config.snapshot.permissions.map(v => v.id), ids);
  config.apply({ currentModeId:'auto' });
  assert.equal(config.snapshot.permission, 'auto');
  const first = await config.select('reasoning','off', async (method, body) => {
    assert.equal(method, 'session/set_config_option');
    assert.deepEqual(body, { configId:'thinking', value:'off' });
    return { configOptions:[model, { ...thought, currentValue:'off' }, mode] };
  });
  assert.equal(first.reasoning, 'off');
  const next = await config.select('model','provider/a/b', async (method, body) => {
    assert.equal(method, 'session/set_config_option');
    assert.deepEqual(body, { configId:'model', value:'provider/a/b' });
    return { configOptions:[{ ...model, currentValue:body.value }, mode] };
  });
  assert.equal(next.model, 'provider/a/b');
  assert.deepEqual(next.reasoningOptions, []);
  assert.equal(next.reasoning, undefined);
  assert.equal(first.reasoning, 'off');
  await assert.rejects(config.select('reasoning','off',assert.fail), { code:'unsupported_capability' });
  await assert.rejects(config.select('model','unlisted',assert.fail), { code:'model_unavailable' });
});

test('Copilot permission IDs stay independent of URL mode IDs and their legacy mirror', async () => {
  const config = new SessionConfig('copilot');
  const modesList = ['agent','plan','autopilot'].map(s => 'https://agentclientprotocol.com/protocol/session-modes#' + s);
  const mode = picker('mode','mode',modesList[0],modesList);
  const permissions = picker('allow_all','permissions','off',['off','auto','on']);
  config.apply({ modes:modes(modesList[0],modesList), configOptions:[mode, permissions] });
  const result = await config.select('permission','auto', async (method, body) => {
    assert.equal(method, 'session/set_config_option');
    assert.deepEqual(body, { configId:'allow_all', value:'auto' });
    return { configOptions:[mode, { ...permissions, currentValue:'auto' }] };
  });
  assert.equal(result.permission, 'auto');
  assert.deepEqual(result.modes.map(o => o.id), modesList);
  assert.equal(result.mode, modesList[0]);
  await config.select('mode',modesList[2], async (method, body) => {
    assert.equal(method, 'session/set_config_option');
    assert.deepEqual(body, { configId:'mode', value:modesList[2] });
    config.apply({ sessionUpdate:'config_option_update', configOptions:[
      { ...mode, currentValue:modesList[2] }, { ...permissions, currentValue:'auto' },
    ] });
    return {};
  });
  assert.equal(config.snapshot.mode, modesList[2]);
  assert.equal(config.snapshot.permission, 'auto');
  config.apply({ configOptions:[permissions] });
  assert.equal(config.snapshot.mode, undefined);
  assert.deepEqual(config.snapshot.modes, []);
});

test('MiniMax process permission presets coexist with independent legacy plan mode', async () => {
  const config = new SessionConfig('minimax-code');
  const ids = ['default','auto','bypassPermissions'];
  const access = picker('permissionMode', '_permission', 'auto', ids);
  access.options.forEach((o, i) => { o.name = ['Ask','Auto','Full access'][i]; });
  const modelIds = ['minimax/MiniMax-M3#thinking','custom_provider:local/rovewire-loopback'];
  const model = picker('model','model',modelIds[1],modelIds);
  config.apply({ modes:modes('default',['default','plan']), models:models(modelIds[0],modelIds),
    configOptions:[access,model] });
  assert.equal(config.snapshot.model, modelIds[1]);
  assert.deepEqual(config.snapshot.permissions.map(v => [v.id,v.label]), [
    ['default','Ask'], ['auto','Auto'], ['bypassPermissions','Full access'],
  ]);
  const next = await config.select('permission','bypassPermissions', async (method, p) => {
    assert.equal(method, 'session/set_config_option');
    assert.deepEqual(p, { configId:'permissionMode', value:'bypassPermissions' });
    return { configOptions:[{ ...access, currentValue:p.value }, model] };
  });
  assert.equal(next.permission, 'bypassPermissions');
  assert.equal(next.mode, 'default');
  const planned = await config.select('mode','plan', async (method, p) => {
    assert.equal(method, 'session/set_mode');
    assert.deepEqual(p, { modeId:'plan' });
    return {};
  });
  assert.equal(planned.mode, 'plan');
  assert.equal(planned.permission, 'bypassPermissions');
});

test('OpenCode and Kilo workflow choices do not imply permission presets or reasoning', () => {
  for (const [agent, ids] of [['opencode',['build','plan']], ['kilo',['code','ask','debug','orchestrator','plan']]]) {
    const config = new SessionConfig(agent);
    config.apply({ configOptions:[
      picker('mode','mode',ids[0],ids),
      picker('contextWindow','model_config','100',['100','200']),
      picker('speed','speed','fast',['fast','slow']),
    ] });
    assert.deepEqual(config.snapshot.modes.map(v => v.id), ids);
    assert.deepEqual(config.snapshot.permissions, []);
    assert.deepEqual(config.snapshot.reasoningOptions, []);
  }
});

test('legacy setters use the right native method and cannot override a conflicting native update', async () => {
  const config = new SessionConfig('cline');
  config.apply({ modes:modes('act',['act','plan']), models:models('old',['old','new']) });
  const changed = await config.select('model','new', async (method, params) => {
    assert.equal(method, 'session/set_model');
    assert.deepEqual(params, { modelId:'new' });
    return {};
  });
  assert.equal(changed.model, 'new');
  await assert.rejects(config.select('mode','plan', async () => {
    config.apply({ currentModeId:'act' });
    return {};
  }), { code:'execution_failed' });
  assert.equal(config.snapshot.mode, 'act');
  await assert.rejects(config.select('mode','plan', async () => ({ unexpected:true })), { code:'outcome_unknown' });
});

test('boolean configuration is typed on the wire and string IDs remain opaque', async () => {
  const config = new SessionConfig('copilot');
  const flag = { id:'allow_all', category:'permissions', type:'boolean', currentValue:false };
  config.apply({ configOptions:[flag] });
  assert.equal(config.snapshot.permission, 'false');
  const current = await config.select('permission','true', async (method, p) => {
    assert.equal(method, 'session/set_config_option');
    assert.deepEqual(p, { configId:'allow_all', type:'boolean', value:true });
    return { configOptions:[{ ...flag, currentValue:true }] };
  });
  assert.equal(current.permission, 'true');
});

test('Cline keeps a pinned provider outside the auth choices and sends only the opaque model value', async () => {
  const config = new SessionConfig('cline');
  const provider = picker('provider','_provider','test',['cline','cline-pass']);
  const ids = ['vendor/a','vendor/family/b'];
  const model = picker('model','model',ids[0],ids);
  config.apply({ models:models(ids[0],ids), configOptions:[provider,model] });
  assert.equal(config.snapshot.provider, 'test');
  assert.equal(config.snapshot.model, ids[0]);
  assert.deepEqual(config.snapshot.models.map(m => m.id), ids);
  assert.doesNotMatch(JSON.stringify(config.snapshot), /cline-pass|hidden/);
  await assert.rejects(config.select('provider','cline-pass',assert.fail), { code:'unsupported_capability' });
  const selected = await config.select('model',ids[1],async (method, body) => {
    assert.equal(method,'session/set_config_option');
    assert.deepEqual(body, { configId:'model', value:ids[1] });
    return { configOptions:[provider, { ...model, currentValue:body.value }] };
  });
  assert.equal(selected.provider, 'test');
  assert.equal(selected.model, ids[1]);
  config.apply({ currentModelId:ids[0] });
  assert.equal(config.snapshot.provider, 'test');
  assert.equal(config.snapshot.model, ids[0]);
  config.apply({ configOptions:[model] });
  assert.equal(config.snapshot.provider, undefined);
});

test('a Cline model acknowledgement cannot confirm the same ID under a different provider', async () => {
  const config = new SessionConfig('cline');
  const state = (provider, model) => ({ configOptions:[
    picker('provider','_provider',provider,['cline','cline-pass']),
    picker('model','model',model,['first','shared']),
  ] });
  config.apply(state('cline','first'));
  await assert.rejects(config.select('model','shared',async (_, body, onResult) => {
    const reply = state('cline',body.value);
    onResult(reply);
    config.apply(state('cline-pass',body.value));
    return reply;
  }), { code:'outcome_unknown' });
  assert.equal(config.snapshot.provider, 'cline-pass');
  assert.equal(config.snapshot.model, 'shared');
});

test('only the Cline provider select can scope the catalog', () => {
  const provider = picker('provider','_provider','test',['test']);
  const model = picker('model','model','a/b',['a/b']);
  for (const [agent, field] of [
    ['opencode',provider],
    ['cline',{ ...provider, category:'_account' }],
    ['cline',{ ...provider, id:'organization' }],
    ['cline',{ ...provider, type:'boolean', currentValue:true }],
  ]) {
    const config = new SessionConfig(agent);
    config.apply({ configOptions:[field,model] });
    assert.equal(config.snapshot.provider, undefined);
    assert.equal(config.snapshot.model, 'a/b');
  }
});

test('Cline auto_approve is independent of workflow, while Hermes and Qoder use access modes', async () => {
  const cline = new SessionConfig('cline');
  cline.apply({ configOptions:[
    picker('mode','mode','act',['act','plan']),
    picker('auto_approve',undefined,'false',['false','true']),
  ] });
  assert.equal(cline.snapshot.mode, 'act');
  assert.equal(cline.snapshot.permission, 'false');
  for (const [agent, ids] of [
    ['hermes',['default','accept_edits','dont_ask']],
    ['qoder',['default','plan','bypass_permissions']],
  ]) {
    const config = new SessionConfig(agent);
    config.apply({ modes:modes('default',ids) });
    assert.deepEqual(config.snapshot.modes, []);
    assert.deepEqual(config.snapshot.permissions.map(o => o.id), ids);
    const selected = await config.select('permission',ids[1], async (method, body) => {
      assert.equal(method, 'session/set_mode');
      assert.deepEqual(body, { modeId:ids[1] });
      return {};
    });
    assert.equal(selected.permission, ids[1]);
  }
});

test('Hermes edit policy has a single native selector even when the ACP mode is its legacy alias', async () => {
  const c = new SessionConfig('hermes');
  const edit = current => picker('edit_approval_policy', 'mode', current, ['ask','workspace_session','session']);
  c.apply({modes:modes('default',['default','accept_edits','dont_ask']), configOptions:[edit('ask')]});
  assert.deepEqual(c.snapshot.modes, []);
  assert.deepEqual(c.snapshot.permissions.map(v => v.id), ['ask','workspace_session','session']);
  c.apply({currentModeId:'accept_edits'});
  assert.equal(c.snapshot.permission, 'workspace_session');
  c.apply({currentModeId:'unrecognized'});
  assert.equal(c.snapshot.permission, 'workspace_session');
  const result = await c.select('permission','ask',async (method, body) => {
    assert.equal(method,'session/set_config_option');
    assert.deepEqual(body, {configId:'edit_approval_policy', value:'ask'});
    c.apply({currentModeId:'default'});
    return {configOptions:[edit('ask')]};
  });
  assert.equal(result.permission,'ask');
  assert.deepEqual(result.modes, []);
});

test('a newer native permission snapshot wins over the full response to a model change', async () => {
  const config = new SessionConfig('copilot');
  const state = (model, permission) => ({ configOptions:[
    picker('model','model',model,['one','two']),
    picker('allow_all','permissions',permission,['off','auto','on']),
  ] });
  config.apply(state('one','off'));
  const selected = await config.select('model', 'two', async (method, body, onResult) => {
    const reply = state('two','off');
    onResult(reply);
    config.apply(state('two','auto'));
    return reply;
  });
  assert.equal(selected.model, 'two');
  assert.equal(selected.permission, 'auto');
  assert.equal(config.snapshot.permission, 'auto');
});

test('a newer Hermes mode alias can contradict the edit policy setter acknowledgement', async () => {
  const config = new SessionConfig('hermes');
  const state = value => ({ configOptions:[
    picker('edit_approval_policy','mode',value,['ask','workspace_session','session']),
  ] });
  config.apply(state('ask'));
  await assert.rejects(config.select('permission','session', async (method, body, onResult) => {
    const reply = state('session');
    onResult(reply);
    config.apply({ currentModeId:'accept_edits' });
    return reply;
  }), { code:'execution_failed' });
  assert.equal(config.snapshot.permission, 'workspace_session');
  assert.deepEqual(config.snapshot.modes, []);
});

test('independent selectors keep distinct native choices and confirm against the owning configId', async () => {
  const config = new SessionConfig('copilot');
  const tools = picker('tools','permissions','ask',['ask','all']);
  const files = picker('files','permissions','workspace',['workspace','readonly']);
  const disabled = picker('other','permissions','unknown',[]);
  config.apply({ configOptions:[disabled, tools, files] });
  assert.equal(config.snapshot.permission, 'ask');
  assert.deepEqual(config.snapshot.permissions.map(o => o.id), ['ask','all','workspace','readonly']);
  assert.deepEqual(JSON.parse(config.snapshot.selectorState).permission, [
    ['files','select','workspace'], ['other','select','unknown'], ['tools','select','ask'],
  ]);
  const next = await config.select('permission','readonly', async (method, p) => {
    assert.equal(method, 'session/set_config_option');
    assert.deepEqual(p, { configId:'files', value:'readonly' });
    return { configOptions:[tools, { ...files, currentValue:p.value }] };
  });
  assert.equal(next.permission, 'readonly');
  config.apply({ configOptions:[tools, { ...files, currentValue:'workspace' }] });
  assert.equal(config.snapshot.permission, 'workspace');
  config.apply({ configOptions:[tools] });
  assert.equal(config.snapshot.permission, 'ask');
  assert.equal(Object.hasOwn(config.snapshot, 'selectorState'), false);
  await assert.rejects(config.select('permission','readonly',assert.fail), { code:'unsupported_capability' });
  await assert.rejects(config.select('permission','all',async () => ({
    configOptions:[picker('different','permissions','all',['ask','all'])],
  })), { code:'outcome_unknown' });
});

test('native selector values survive focus changes, reordered reconnects and presentation updates', async () => {
  const config = new SessionConfig('copilot');
  const tools = picker('tools','permissions','ask',['ask','all']);
  const files = picker('files','permissions','workspace',['workspace','readonly']);
  const effort = picker('effort','thought_level','high',['low','high']);
  const thinking = picker('thinking','thought_level','on',['on','off']);
  const fields = [thinking, tools, effort, files];
  config.apply({configOptions:fields});
  const initial = config.snapshot;
  assert.equal(initial.permission, 'ask');
  assert.equal(initial.selectorState, JSON.stringify({
    permission:[['files','select','workspace'], ['tools','select','ask']],
    reasoning:[['effort','select','high'], ['thinking','select','on']],
  }));
  const selected = await config.select('permission','workspace', async (_, body) => {
    assert.deepEqual(body, {configId:'files',value:'workspace'});
    return {configOptions:fields};
  });
  assert.equal(selected.permission, 'workspace');
  assert.equal(selected.selectorState, initial.selectorState);

  const reopened = new SessionConfig('copilot');
  reopened.apply({configOptions:[tools, {...files, name:'Files', options:[...files.options].reverse()},
    effort, thinking]});
  assert.equal(reopened.snapshot.permission, 'ask');
  assert.equal(reopened.snapshot.reasoning, 'high');
  assert.equal(reopened.snapshot.selectorState, selected.selectorState);
  reopened.apply({availableCommands:[{name:'review'}]});
  assert.equal(reopened.snapshot.selectorState, selected.selectorState);
  reopened.apply({configOptions:[]});
  assert.equal(Object.hasOwn(reopened.snapshot, 'selectorState'), false);
});

test('empty pickers retain reported values without displacing selectable controls or storing extensions', () => {
  const config = new SessionConfig('copilot');
  const tools = picker('tools','permissions','ask',['ask','all']);
  const files = picker('files','permissions','native-only',[]);
  config.apply({configOptions:[tools, files]});
  const initial = config.snapshot;
  config.apply({configOptions:[files, tools]});
  assert.deepEqual(config.snapshot, initial);
  assert.equal(initial.permission,'ask');
  assert.deepEqual(initial.permissions.map(item => item.id), ['ask','all']);
  config.apply({configOptions:[{...files, currentValue:{_meta:'hidden'}}, tools]});
  assert.notEqual(config.snapshot.selectorState, initial.selectorState);
  assert.deepEqual(JSON.parse(config.snapshot.selectorState).permission, [
    ['files','select',null], ['tools','select','ask'],
  ]);
  assert.doesNotMatch(JSON.stringify(config.snapshot), /hidden|_meta/);
});

test('an unconfirmed write clears only the requested selector while keeping the last confirmed focus', async () => {
  const config = new SessionConfig('copilot');
  const tools = picker('tools','permissions','ask',['ask','all']);
  const files = picker('files','permissions','workspace',['workspace','readonly']);
  config.apply({configOptions:[files,tools]});
  await config.select('permission','all', async () => ({
    configOptions:[files,{...tools,currentValue:'all'}],
  }));
  assert.equal(config.snapshot.permission, 'all');
  await assert.rejects(config.select('permission','readonly', async (_, body) => {
    assert.deepEqual(body, {configId:'files',value:'readonly'});
    throw Object.assign(new Error('lost response'), {code:'outcome_unknown'});
  }), {code:'outcome_unknown'});
  config.apply({availableCommands:[{name:'review'}]});
  assert.equal(config.snapshot.permission, undefined);
  assert.deepEqual(JSON.parse(config.snapshot.selectorState).permission, [
    ['files','select',null], ['tools','select','all'],
  ]);
  config.apply({configOptions:[{...files,currentValue:'readonly'},{...tools,currentValue:'all'}]});
  assert.equal(config.snapshot.permission, 'all');
  assert.deepEqual(JSON.parse(config.snapshot.selectorState).permission, [
    ['files','select','readonly'], ['tools','select','all'],
  ]);
});

test('a newer mode update keeps priority over a reply from another permission selector', async () => {
  const config = new SessionConfig('kimi-code');
  const mode = picker('mode','mode','default',['default','auto','plan']);
  const files = picker('files','permissions','workspace',['workspace','readonly']);
  config.apply({ configOptions:[mode, files] });
  await assert.rejects(config.select('permission','readonly', async (method, p, onResult) => {
    const reply = { configOptions:[mode, { ...files, currentValue:'readonly' }] };
    onResult(reply);
    assert.equal(config.snapshot.permission, 'readonly');
    config.apply({currentModeId:'plan'});
    return reply;
  }), { code:'outcome_unknown' });
  assert.equal(config.snapshot.permission, 'plan');
  assert.deepEqual(JSON.parse(config.snapshot.selectorState).permission, [
    ['files','select','readonly'], ['mode','select','plan'],
  ]);
  assert.deepEqual(config.snapshot.permissions.map(o => o.id), ['default','auto','plan','workspace','readonly']);
  assert.deepEqual(config.snapshot.modes, []);
});

test('only ambiguous model values get stable handles and each setter receives its original value', async () => {
  const config = new SessionConfig('opencode');
  const first = picker('primary','model','local/main',['local/main','auto']);
  const second = picker('secondary','model','remote/next',['auto','remote/next']);
  config.apply({ configOptions:[first, second] });
  const { models } = config.snapshot;
  const primary = models[1].id, secondary = models[2].id;
  assert.deepEqual(models.map(v => v.label), ['local/main','auto','auto','remote/next']);
  assert.deepEqual(models.map(v => v.id), ['local/main',primary,secondary,'remote/next']);
  assert.notEqual(primary, secondary);
  for (const id of [primary, secondary]) {
    assert.doesNotMatch(id, /primary|secondary|auto|\//);
    assert.ok(Buffer.byteLength(id) <= 256);
  }
  assert.equal(config.snapshot.model, 'local/main');
  await assert.rejects(config.select('model','auto',assert.fail), {code:'model_unavailable'});
  const reordered = [{...second, currentValue:'auto'}, {...first, currentValue:'auto'}];
  for (const [id, configId] of [[secondary,'secondary'],[primary,'primary']]) {
    const current = await config.select('model', id, async (method, params) => {
      assert.equal(method, 'session/set_config_option');
      assert.deepEqual(params, { configId, value:'auto' });
      return { configOptions:reordered };
    });
    assert.equal(current.model, id);
    assert.deepEqual(current.models.map(v => v.id), [secondary,'remote/next','local/main',primary]);
  }
  const other = new SessionConfig('opencode');
  other.apply({configOptions:reordered});
  assert.equal(other.snapshot.model, secondary);
  config.apply({configOptions:[reordered[1]]});
  assert.equal(config.snapshot.model, 'auto');
  await assert.rejects(config.select('model',primary,assert.fail), {code:'model_unavailable'});
});

test('independent permission switches keep both typed values even alongside a string picker', async () => {
  const config = new SessionConfig('copilot');
  const flag = (id, name, currentValue) => ({ id, name, currentValue, type:'boolean', category:'permissions' });
  const tools = flag('tools', 'Run tools', false), files = flag('files', 'Edit files', true);
  const policy = picker('policy','permissions','ask',['true','ask']);
  policy.options[0].name = 'Use configured policy';
  const fields = [tools, files, policy];
  config.apply({configOptions:fields});
  const choices = config.snapshot.permissions;
  assert.deepEqual(choices.map(o => o.label), [
    'Run tools (Off)','Run tools (On)','Edit files (Off)','Edit files (On)','Use configured policy','ask',
  ]);
  assert.equal(new Set(choices.map(o => o.id)).size, 6);
  assert.equal(choices[5].id, 'ask');
  assert.equal(config.snapshot.permission, choices[0].id);
  assert.deepEqual(JSON.parse(config.snapshot.selectorState).permission, [
    ['files','boolean','true'], ['policy','select','ask'], ['tools','boolean','false'],
  ]);
  for (const value of ['true','false']) {
    await assert.rejects(config.select('permission',value,assert.fail), {code:'unsupported_capability'});
  }
  for (const [index, body] of [
    [2,{configId:'files', type:'boolean', value:false}],
    [1,{configId:'tools', type:'boolean', value:true}],
    [4,{configId:'policy', value:'true'}],
    [5,{configId:'policy', value:'ask'}],
  ]) {
    const id = choices[index].id;
    const result = await config.select('permission', id, async (method, params) => {
      assert.equal(method, 'session/set_config_option');
      assert.deepEqual(params, body);
      fields.find(field => field.id === body.configId).currentValue = body.value;
      return { configOptions:fields };
    });
    assert.equal(result.permission, id);
    assert.deepEqual(result.permissions, choices);
    const state = JSON.parse(result.selectorState).permission;
    assert.deepEqual(state.find(([key]) => key === body.configId),
      [body.configId, body.type ?? 'select', String(body.value)]);
  }
});

test('sparse native updates resolve a shared value by selector, never by an unrelated focused control', () => {
  const config = new SessionConfig('opencode');
  const primary = picker('model','model','local/one',['local/one','auto']);
  const spare = picker('backup','model','remote/two',['remote/two','auto']);
  const other = picker('third','model','other/three',['other/three']);
  config.apply({configOptions:[spare,primary,other]});
  config.apply({currentModelId:'other/three'});
  assert.equal(config.snapshot.model,'other/three');
  config.apply({currentModelId:'auto'});
  assert.equal(config.snapshot.model,config.snapshot.models[3].id);
  assert.notEqual(config.snapshot.model,config.snapshot.models[1].id);
  assert.deepEqual(JSON.parse(config.snapshot.selectorState).model, [
    ['backup','select','remote/two'], ['model','select','auto'], ['third','select','other/three'],
  ]);
});

test('opaque handles cannot shadow a native ID, and Hermes aliases update the edit selector only', async () => {
  const config = new SessionConfig('hermes');
  const edit = picker('edit_approval_policy','mode','ask',['ask','session','workspace_session']);
  const tools = picker('tools','permissions','ask',['ask','session','once']);
  const legacy = modes('default',['default','accept_edits','dont_ask']);
  config.apply({modes:legacy, configOptions:[edit,tools]});
  const original = config.snapshot.permission;
  tools.options.push(option(original));
  config.apply({modes:legacy,configOptions:[edit,tools]});
  const permissions = config.snapshot.permissions;
  assert.deepEqual(config.snapshot.modes, []);
  assert.equal(permissions.length, 7);
  assert.equal(new Set(permissions.map(v => v.id)).size, 7);
  assert.notEqual(config.snapshot.permission, original);
  assert.equal(permissions.at(-1).id, original);
  const selected = await config.select('permission',original,async (_, body) => {
    assert.deepEqual(body, {configId:'tools',value:original});
    return {configOptions:[edit,{...tools,currentValue:original}]};
  });
  assert.equal(selected.permission, original);
  config.apply({currentModeId:'dont_ask'});
  assert.equal(config.snapshot.permission, permissions[1].id);
  assert.deepEqual(config.snapshot.modes, []);
  config.apply({modes:modes('default',['default']),configOptions:[{...edit,category:undefined},tools]});
  assert.deepEqual(config.snapshot.modes, []);
  config.apply({currentModeId:'accept_edits'});
  assert.equal(config.snapshot.permission,'workspace_session');
});

test('an unconfirmed model setter cannot revive the old model or effort via unrelated notifications', async () => {
  const config = new SessionConfig('opencode');
  const model = picker('model','model','one',['one','two']);
  const thought = picker('effort','thought_level','low',['low','high']);
  const mode = picker('mode','mode','build',['build','plan']);
  config.apply({configOptions:[model,thought,mode]});
  const before = config.snapshot;
  await assert.rejects(config.select('model','two', async (_, params, onResult) => {
    onResult({});
    config.apply({availableCommands:[{name:'review'}]});
    assert.equal(config.snapshot.model, undefined);
    assert.equal(config.snapshot.reasoning, undefined);
    return {};
  }), {code:'outcome_unknown'});
  config.apply({currentModeId:'plan'});
  config.apply({availableCommands:[{name:'help'}]});
  assert.equal(config.snapshot.model, undefined);
  assert.equal(config.snapshot.reasoning, undefined);
  assert.equal(config.snapshot.mode, 'plan');
  assert.deepEqual(config.snapshot.models, before.models);
  assert.deepEqual(config.snapshot.reasoningOptions, before.reasoningOptions);
  config.apply({currentModelId:'two'});
  assert.equal(config.snapshot.model, 'two');
  assert.equal(config.snapshot.reasoning, undefined);
  config.apply({configOptions:[{...model,currentValue:'two'},{...thought,currentValue:'high'},mode]});
  assert.equal(config.snapshot.reasoning, 'high');
});

test('lost replies invalidate only unobserved settings, and a definite rejection preserves current state', async () => {
  const config = new SessionConfig('kimi-code');
  const mode = picker('mode','mode','default',['default','plan','auto']);
  config.apply({configOptions:[mode]});
  const failed = code => Object.assign(new Error(code), {code});
  await assert.rejects(config.select('permission','plan',async () => {throw failed('execution_failed');}),
    {code:'execution_failed'});
  assert.equal(config.snapshot.permission,'default');
  await assert.rejects(config.select('permission','plan',async () => {throw failed('outcome_unknown');}),
    {code:'outcome_unknown'});
  config.apply({availableCommands:[{name:'help'}]});
  assert.equal(config.snapshot.permission,undefined);
  config.apply({currentModeId:'plan'});
  assert.equal(config.snapshot.permission,'plan');
  await assert.rejects(config.select('permission','default',async () => {
    config.apply({currentModeId:'auto'});
    throw failed('outcome_unknown');
  }), {code:'outcome_unknown'});
  config.apply({availableCommands:[{name:'review'}]});
  assert.equal(config.snapshot.permission,'auto');
});

test('native availability survives grouped options, booleans, legacy updates and picker replacement', async () => {
  const c = new SessionConfig('kimi-code');
  const model = picker('model','model','local/current',['local/current']);
  model.options.push({group:'more', disabled:true, options:[option('remote/other')]});
  const access = {id:'autoapprove',type:'boolean',currentValue:false,selectable:false};
  c.apply({configOptions:[model,access],availableCommands:[{name:'compact',disabled:true},{name:'help'}]});
  assert.equal(c.snapshot.model,'local/current');
  assert.equal(c.snapshot.models[1].selectable,false);
  assert.equal(c.snapshot.permission,'false');
  assert.ok(c.snapshot.permissions.every(item => item.selectable === false));
  assert.deepEqual(c.snapshot.commands.map(item=>item.id),['help']);
  assert.doesNotMatch(JSON.stringify(c.snapshot),/hidden|token/);
  await assert.rejects(c.select('model','remote/other',assert.fail),{code:'model_unavailable'});
  await assert.rejects(c.select('permission','true',assert.fail),{code:'unsupported_capability'});
  c.apply({configOptions:[{...access,selectable:true}]});
  const changed = await c.select('permission','true',async (_,body) => {
    assert.equal(body.value,true);
    return {configOptions:[{...access,selectable:true,currentValue:true}]};
  });
  assert.equal(changed.permission,'true');
  const legacy = modes('default',['default','custom']);
  legacy.availableModes[1].selectable = false;
  c.apply({configOptions:[],modes:legacy});
  await assert.rejects(c.select('permission','custom',assert.fail),{code:'unsupported_capability'});
});
