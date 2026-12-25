import assert from 'node:assert/strict';
import test from 'node:test';
import { choices, compactCommand, directory, normalize, selection } from '../controls.mjs';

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
