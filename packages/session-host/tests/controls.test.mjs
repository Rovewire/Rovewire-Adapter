import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionConfig } from '../acp-config.mjs';
import { changedSettings, choices, compactCommand, directory, kimiBuiltin, normalize, selection } from '../controls.mjs';

const first = 'vendor/family/first';
const second = 'vendor/family/second';
const session = provider => ({
  id:'same-session',
  config:normalize({
    provider, model:first,
    models:[{ id:first, label:'First' }, { id:second, label:'Second' }],
  }),
});
const list = (s, body = {}) => directory('cline',s,true,'model.list',body);
const select = (s, revision, provider_id, model_id) => selection('cline',s,{
  op:'model.select', body:{ scope:'session', provider_id, model_id },
  if_match:{ entity_revision:revision },
});

test('Cline state, catalog filtering and selection use the same provider and opaque model IDs', () => {
  const s = session('test');
  const { model } = choices('cline',s,true);
  assert.equal(model.provider_id,'test');
  assert.equal(model.model_id,first);
  assert.deepEqual(choices('cline',s,false).model, { ...model, source:'cached' });
  const catalog = list(s);
  assert.deepEqual(catalog.providers, [
    { provider_id:'test', label:'test', configured:true, is_default:true },
  ]);
  assert.deepEqual(catalog.models.map(m => [m.provider_id,m.model_id]), [['test',first],['test',second]]);
  assert.deepEqual(list(s,{ provider_id:'test' }),catalog);
  assert.deepEqual(select(s,model.revision,'test',second), { kind:'model', field:'model', id:second });
  for (const other of ['cline','vendor','Test']) {
    const filtered = list(s,{ provider_id:other });
    assert.deepEqual(filtered.models,[]);
    assert.deepEqual(filtered.providers,[]);
    assert.throws(() => select(s,model.revision,other,second), { message:'model_unavailable' });
  }
  assert.throws(() => select(s,model.revision,'test','family/second'), { message:'model_unavailable' });
});

test('a provider-only change invalidates Cline model selection and pagination for identical catalogs', () => {
  const before = session('test');
  const after = session('Test');
  const { revision } = choices('cline',before,true).model;
  const { next } = list(before,{ limit:1 });
  assert.ok(next);
  assert.equal(list(before,{ page:next }).models[0].model_id,second);
  assert.notEqual(choices('cline',after,true).model.revision,revision);
  assert.throws(() => list(after,{ page:next }), { message:'stale_cursor' });
  assert.throws(() => select(after,revision,'Test',second), { message:'stale_revision' });
});

test('the Cline catalog retains its provider while the current model is unconfirmed', () => {
  const s = session('test');
  delete s.config.model;
  const { model } = choices('cline',s,true);
  assert.equal(model.source,'unknown');
  assert.equal(model.model_id,null);
  assert.equal(model.provider_id,'test');
  assert.deepEqual(list(s).models.map(m => m.provider_id),['test','test']);
});

test('legacy sessions and other agents retain their existing provider conventions', () => {
  const legacy = session();
  const { model } = choices('cline',legacy,false);
  assert.equal(model.provider_id,'cline');
  assert.equal(model.model_id,first);
  assert.equal(select(legacy,model.revision,'cline',second).id,second);
  for (const invalid of ['bad\nvalue','x'.repeat(257),{ id:'test' }]) {
    assert.deepEqual(session(invalid),legacy);
  }
  for (const [agent, provider, id] of [
    ['opencode','vendor','family/first'],
    ['minimax-code','minimax-code',first],
  ]) {
    const current = choices(agent,session('test'),true).model;
    assert.deepEqual(current,choices(agent,legacy,true).model);
    assert.equal(current.provider_id,provider);
    assert.equal(current.model_id,id);
  }
});

const picker = (id, category, currentValue, values) => ({
  type:'select', id, category, currentValue,
  options:values.map(value => ({value, name:value, _meta:{internal:'private-extension'}})),
});
function nativeConfig(...configOptions) {
  const native = new SessionConfig('copilot');
  native.apply({configOptions});
  return normalize(native.snapshot);
}

test('a hidden preset or its configId invalidates permission selection and pagination without exposing ACP state', () => {
  const tools = picker('native-tools','permissions','ask',['ask','all']);
  const files = picker('native-files','permissions','workspace',['workspace','readonly']);
  const before = {id:'same-session', config:nativeConfig(tools,files)};
  const {current, next} = directory('copilot',before,true,'permission.list',{limit:1});
  assert.ok(next);
  assert.equal(current.preset_id,'ask');
  assert.equal(typeof before.config.selectorState,'string');
  assert.deepEqual(normalize(JSON.parse(JSON.stringify(before.config))), before.config);
  assert.equal(choices('copilot',before,false).permissions.revision,current.revision);
  const select = (s, revision) => selection('copilot',s,{
    op:'permission.select', body:{scope:'session', selection:{preset_id:'readonly'}},
    if_match:{entity_revision:revision},
  });
  for (const field of [
    {...files,currentValue:'readonly'}, {...files,id:'native-replacement'}, {...files,currentValue:'native-unlisted'},
  ]) {
    const after = {...before, config:nativeConfig(tools,field)};
    assert.equal(changedSettings(before.config, after.config), true);
    const state = choices('copilot',after,true);
    const page = directory('copilot',after,true,'permission.list',{});
    assert.deepEqual(page.current,state.permissions);
    assert.notEqual(page.current.revision,current.revision);
    assert.deepEqual({...page.current, revision:current.revision}, current);
    assert.deepEqual(page.items.map(v => v.id), ['ask','all','workspace','readonly']);
    assert.throws(() => directory('copilot',after,true,'permission.list',{page:next}), {message:'stale_cursor'});
    assert.throws(() => select(after,current.revision), {message:'stale_revision'});
    const selected = select(after,page.current.revision);
    assert.deepEqual(selected, {kind:'permission', field:'permissions', id:'readonly'});
    assert.doesNotMatch(JSON.stringify({state,page,selected}), /selectorState|native-|private-extension|_meta/);
  }
});

test('a change of focus alone is harmless on reconnect while single settings and selector membership still matter', () => {
  const tools = picker('tools','permissions','ask',['ask','all']);
  const files = picker('files','permissions','workspace',['workspace','readonly']);
  const mode = picker('mode','mode','plan',['plan','build']);
  const before = nativeConfig(tools,files,mode);
  const reopened = nativeConfig(mode,files,tools);
  assert.equal(before.permission,'ask');
  assert.equal(reopened.permission,'workspace');
  assert.equal(changedSettings(before,reopened),false);
  // Native values match, but a cursor into the old presentation order cannot
  // be continued against the newly ordered list.
  const page = (config, body) => directory('copilot',{id:'same-session',config},true,'permission.list',body);
  const {next} = page(before,{limit:1});
  assert.ok(next);
  assert.throws(() => page(reopened,{page:next}), {message:'stale_cursor'});
  assert.equal(changedSettings(before,{...reopened,mode:'build'}),true);
  assert.equal(changedSettings({...before,provider:'first'},{...reopened,provider:'second'}),true);
  assert.equal(changedSettings(before,nativeConfig({...files,currentValue:'readonly'},tools,mode)),true);
  const single = nativeConfig(tools,mode);
  assert.equal(changedSettings(before,single),true);
  assert.equal(changedSettings(single,before),true);
  assert.equal(changedSettings(normalize(),before),false);
  assert.equal(changedSettings(single,nativeConfig(tools)),true);
  assert.equal(Object.hasOwn(normalize({selectorState:{_meta:'private'}}),'selectorState'),false);
});

test('an unrecognized cached selector format cannot suppress a change to the visible preset', () => {
  const config = nativeConfig(picker('tools','permissions','ask',['ask','all']));
  const state = config => choices('copilot',{id:'same-session',config},false).permissions;
  for (const selectorState of ['opaque-state', '{"permission":true}']) {
    const cached = normalize({...config,selectorState});
    assert.equal(changedSettings(cached,{...cached,permission:'all'}),true);
    assert.notEqual(state(cached).revision,state(config).revision);
    assert.doesNotMatch(JSON.stringify(state(cached)), /selectorState|opaque-state/);
  }
});

test('hidden model and effort changes share a revision while unrelated mode and permission selections stay valid', () => {
  const fields = [
    picker('primary','model','one',['one','two']), picker('backup','model','three',['three','four']),
    picker('effort','thought_level','low',['low','high']), picker('thinking','thought_level','on',['on','off']),
    picker('mode','mode','plan',['plan','build']), picker('layout','mode','fast',['fast','slow']),
    picker('tools','permissions','ask',['ask','all']), picker('files','permissions','workspace',['workspace','readonly']),
  ];
  const before = {id:'same-session', config:nativeConfig(...fields)};
  const original = choices('copilot',before,true);
  const body = {scope:'session', provider_id:'copilot', model_id:'one'};
  for (const [id, value, affected] of [
    ['backup','four','model'], ['thinking','off','model'], ['layout','slow','mode'], ['files','readonly','permissions'],
  ]) {
    const config = nativeConfig(...fields.map(f => f.id === id ? {...f, currentValue:value} : f));
    const after = {...before, config};
    const current = choices('copilot',after,true);
    assert.equal(changedSettings(before.config,config),true);
    for (const [kind, field, request] of [
      ['model','model',{...body,model_id:'two'}], ['reasoning','model',{...body,reasoning_effort:'high'}],
      ['mode','mode',{scope:'session',mode_id:'build'}],
      ['permission','permissions',{scope:'session',selection:{preset_id:'all'}}],
    ]) {
      const select = () => selection('copilot',after,{
        op:kind + '.select', body:request, if_match:{entity_revision:original[field].revision},
      });
      if (field === affected) {
        assert.notEqual(current[field].revision,original[field].revision);
        assert.throws(select, {message:'stale_revision'});
      } else {
        assert.deepEqual(current[field],original[field]);
        assert.equal(select().kind,kind);
      }
    }
  }
});

test('native context requires both a confirmed agent implementation and a live command', () => {
  const config = normalize({commands:[{id:'compact'},{id:'compress'}]});
  for (const [agent, version, command] of [
    ['kimi-code','2.11.0','compact'], ['hermes','0.22.7+395.g36b29e8','compress'],
    ['minimax-code','0.9.2','compact'], ['copilot','1.0.129','compact'],
  ]) {
    assert.equal(compactCommand(agent, version, config), command);
    assert.equal(compactCommand(agent, version, normalize()), undefined);
    assert.equal(compactCommand(agent, 'unknown', config), undefined);
  }
  for (const agent of ['opencode','kilo','cline','qoder','cursor']) {
    assert.equal(compactCommand(agent,'2.11.0',config), undefined);
  }
  assert.equal(compactCommand('kimi-code', '2.11.0', {
    commands:[...config.commands, {id:'skill:compact'}],
  }), undefined);
});

test('Kimi identifies only an available built-in with no same-name skill on the qualified version', () => {
  const config = {commands:[{id:'help'},{id:'compact'},{id:'skill:compact'},{id:'review'}]};
  const builtin = (text, version = '2.11.0') => kimiBuiltin('kimi-code',version,config,text);
  assert.equal(builtin('/help'), 'help');
  assert.equal(builtin('/  help  args'), 'help');
  assert.equal(builtin('/help','2.12.0'), undefined);
  assert.equal(kimiBuiltin('copilot','2.11.0',config,'/help'), undefined);
  for (const text of ['help',' /help','/help/example','/compact','/review','/usage','/skill:compact']) {
    assert.equal(builtin(text),undefined);
  }
});
