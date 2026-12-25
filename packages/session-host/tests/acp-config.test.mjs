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
  await assert.rejects(config.select('permission','readonly',assert.fail), { code:'unsupported_capability' });
  await assert.rejects(config.select('permission','all',async () => ({
    configOptions:[picker('different','permissions','all',['ask','all'])],
  })), { code:'outcome_unknown' });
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
  assert.deepEqual(config.snapshot.permissions.map(o => o.id), ['default','auto','plan','workspace','readonly']);
  assert.deepEqual(config.snapshot.modes, []);
});

test('model values shared across selectors use native order and no generated aliases', async () => {
  const config = new SessionConfig('opencode');
  const first = picker('primary','model','local/main',['local/main','auto']);
  const second = picker('secondary','model','remote/next',['auto','remote/next']);
  config.apply({ configOptions:[first, second] });
  assert.deepEqual(config.snapshot.models.map(v => v.id), ['local/main','auto','remote/next']);
  assert.equal(config.snapshot.model, 'local/main');
  const current = await config.select('model','auto', async (method, params) => {
    assert.deepEqual(params, { configId:'primary', value:'auto' });
    return { configOptions:[{ ...first, currentValue:'auto' }, second] };
  });
  assert.equal(current.model, 'auto');
  await assert.rejects(config.select('model','secondary:auto',assert.fail), { code:'model_unavailable' });
});
