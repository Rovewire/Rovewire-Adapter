import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { responses } from '@rovewire-labs/common/contract-data';
import { TurnWindow } from '@rovewire-labs/common/live-window';
import { valid } from '@rovewire-labs/common/manifest';
import { TurnEvents } from '../acp-events.mjs';
import { respond } from '../acp-interactions.mjs';
import { Interactions } from '../interactions.mjs';

const invalid = { message:'unsupported_semantics' };
const stale = { message:'stale_revision' };
const row = (id, ...selected_ids) => ({ id, selected_ids });
const custom = (id, value) => ({ ...row(id), custom:value });
const listeners = signal => getEventListeners(signal, 'abort').length;

function fixture() {
  const window = new TurnWindow('attempt', 'turn');
  const changes = [];
  const pending = new Interactions(window, () => changes.push(pending.ids));
  const frames = () => window.pull({ epoch:window.epoch, after:'0' }).frames;
  const ask = input => pending.offer(input);
  const form = (properties, required) => respond('elicitation/create', {
    mode:'form', message:'Choose settings', requestedSchema:{ type:'object', properties, required },
  }, null, ask);
  const prepare = ({ interaction_id, revision }, answer, match = revision) => pending.prepare({
    body:{ interaction_id, revision, answer }, if_match:{ interaction_revision:match },
  });
  return { pending, changes, frames, ask, form, prepare };
}

test('ACP forms preserve native IDs and distinguish omitted, unselected and empty text fields', async () => {
  const { form, pending, prepare } = fixture();
  const reply = form({
    target:{ type:'string', enum:['env:first', 'env:second'], enumNames:['Same label', 'Same label'] },
    notes:{ type:'string' },
    parts:{ type:'array', items:{ anyOf:[{ const:'x/1', title:'One' }, { const:'y/2', title:'Two' }] } },
    optional:{ type:'boolean' },
    empty:{ type:'string' },
  }, ['target', 'parts']);
  const [card] = pending.cards;
  assert.ok(valid(responses.$defs.Interaction, card, responses));
  assert.deepEqual(card.questions[0].options, [
    { id:'env:first', label:'Same label' }, { id:'env:second', label:'Same label' },
  ]);
  const target = row('target', 'env:second');
  const parts = row('parts', 'y/2', 'x/1');
  for (const answers of [
    [parts], [row('target'), parts], [row('target', 'Same label'), parts],
    [target, parts, row('other')], [target, parts, row('notes'), row('notes')],
  ]) assert.throws(() => prepare(card, { answers }), invalid);
  assert.deepEqual(pending.cards, [card]);
  prepare(card, { answers:[parts, row('optional'), custom('empty', ''), target] })();
  assert.deepEqual(await reply, { action:'accept', content:{
    target:'env:second', parts:['y/2', 'x/1'], empty:'',
  } });
  assert.deepEqual(pending.ids, []);
});

test('invalid numeric answers keep the same form and revision open until corrected', async () => {
  const { form, pending, prepare, changes, frames } = fixture();
  const reply = form({
    count:{ type:'integer', minimum:0 }, ratio:{ type:'number', minimum:-1, maximum:1 },
    enabled:{ type:'boolean' }, extra:{ type:'number' },
  }, ['count', 'ratio', 'enabled']);
  const [card] = pending.cards;
  const revision = card.revision;
  assert.ok(valid(responses.$defs.Interaction, card, responses));
  const answer = (count, ratio) => ({
    answers:[custom('count', count), custom('ratio', ratio), row('enabled', 'false')],
  });
  for (const bad of [' ', '1.5', '9007199254740992', '-1', '0x10']) {
    assert.throws(() => prepare(card, answer(bad, '0')), invalid);
  }
  for (const bad of ['', 'NaN', 'Infinity', '1e500', '-1.2', '2', '0.5x']) {
    assert.throws(() => prepare(card, answer('0', bad)), invalid);
  }
  assert.equal(pending.cards[0].revision, revision);
  assert.deepEqual(changes, [[card.interaction_id]]);
  assert.deepEqual(frames().map(f => f.kind), ['interaction.changed']);
  prepare(card, answer('0', ' -2.5e-1 '))();
  assert.deepEqual(await reply, { action:'accept', content:{ count:0, ratio:-0.25, enabled:false } });
  assert.deepEqual(frames().at(-1).payload, { interaction_id:card.interaction_id, reason:'answered' });
});

test('explicit decline, cancellation and accepting an empty optional form are distinct', async () => {
  const { form, pending, prepare } = fixture();
  for (const decision of ['decline', 'cancel']) {
    const reply = form({ reason:{ type:'string' } }, ['reason']);
    const [card] = pending.cards;
    assert.deepEqual(card.available_decisions, ['decline', 'cancel']);
    assert.throws(() => prepare(card, { decision:'allow_once' }), invalid);
    assert.throws(() => prepare(card, { decision, fields:{ reason:'unhandled' } }), invalid);
    prepare(card, { decision })();
    assert.deepEqual(await reply, { action:decision });
  }
  const reply = form({ comment:{ type:'string' } });
  prepare(pending.cards[0], { answers:[] })();
  assert.deepEqual(await reply, { action:'accept', content:{} });
});

test('ordinary native questions still require answers and do not acquire a decline decision', async () => {
  const { pending, ask, prepare } = fixture();
  const reply = respond('cursor/ask_question', { title:'Choose', questions:[
    { id:'q', prompt:'Where?', options:[{ id:'native/path', label:'Project' }] },
  ] }, null, ask);
  const [card] = pending.cards;
  assert.deepEqual(card.available_decisions, ['cancel']);
  for (const answer of [{ decision:'decline' }, { answers:[] }, { answers:[row('q')] }]) {
    assert.throws(() => prepare(card, answer), invalid);
  }
  prepare(card, { answers:[row('q', 'native/path')] })();
  assert.deepEqual(await reply, { outcome:{ outcome:'answered', answers:[
    { questionId:'q', selectedOptionIds:['native/path'] },
  ] } });
});

test('only unique explicit one-time meanings create shortcuts and every raw option remains selectable', async () => {
  const { pending, ask, prepare } = fixture();
  const options = [
    { optionId:'A', name:'First', kind:'allow_once' }, { optionId:'B', name:'Second', kind:'allow_once' },
    { optionId:'no', name:'Decline', kind:'reject_once' }, { optionId:'never', name:'Never', kind:'reject_always' },
    { optionId:'project', name:'Project', kind:'allow_always' },
  ];
  const permission = () => respond('session/request_permission', {
    toolCall:{ toolCallId:'edit', title:'Edit file?' }, options,
  }, new TurnEvents(assert.fail), ask);
  for (const option of options) {
    const reply = permission();
    const [card] = pending.cards;
    assert.equal(card.kind, 'select');
    assert.deepEqual(card.available_decisions, ['decline', 'cancel']);
    assert.deepEqual(card.choices, options.map(o => ({ id:o.optionId, label:o.name })));
    assert.throws(() => prepare(card, { decision:'allow_once' }), invalid);
    assert.throws(() => prepare(card, { decision:'allow_session' }), invalid);
    prepare(card, { value:option.optionId })();
    assert.deepEqual(await reply, { outcome:{ outcome:'selected', optionId:option.optionId } });
  }
  const reply = ask({ kind:'approval', options:[
    { id:'allow_once', label:'Custom action', kind:'custom' },
    { id:'a', label:'No', kind:'reject_once' }, { id:'b', label:'No with note', kind:'reject_once' },
  ] });
  const [card] = pending.cards;
  assert.deepEqual(card.available_decisions, ['cancel']);
  assert.throws(() => prepare(card, { decision:'decline' }), invalid);
  prepare(card, { value:'allow_once' })();
  assert.equal(await reply, 'allow_once');

  const repeated = ask({ kind:'approval', options:[
    { id:'a', label:'First action', kind:'allow_once' }, { id:'b', label:'Second action', kind:'allow_once' },
  ] });
  const [picker] = pending.cards;
  assert.equal(picker.kind, 'select');
  assert.deepEqual(picker.available_decisions, ['cancel']);
  prepare(picker, { value:'b' })();
  assert.equal(await repeated, 'b');
});

const approval = signal => ({ kind:'approval', title:'Apply?', signal, options:[
  { id:'once', label:'Apply once', kind:'allow_once' }, { id:'deny', label:'Reject', kind:'reject_once' },
] });

test('native withdrawal retires only its own card and invalidates late and prepared responses', async () => {
  const { pending, ask, changes, frames, prepare } = fixture();
  const first = new AbortController(), second = new AbortController();
  const original = ask(approval(first.signal));
  const concurrent = ask(approval(second.signal));
  const [old, other] = pending.cards;
  const allow = { decision:'allow_once' };
  const deliver = prepare(old, allow);
  assert.equal(listeners(first.signal), 1);
  first.abort();
  assert.equal(await original, null);
  assert.equal(listeners(first.signal), 0);
  assert.equal(listeners(second.signal), 1);
  assert.deepEqual(pending.cards, [other]);
  assert.deepEqual(changes.at(-1), [other.interaction_id]);
  assert.deepEqual(frames().at(-1).payload, { interaction_id:old.interaction_id, reason:'withdrawn' });
  assert.throws(deliver, stale);
  assert.throws(() => prepare(old, allow), stale);

  const revised = ask({ ...approval(), title:'Apply revised edit?' });
  const replacement = pending.cards[1];
  assert.notEqual(replacement.revision, old.revision);
  assert.throws(() => prepare({ ...replacement, revision:old.revision }, allow), stale);
  assert.throws(() => prepare(replacement, allow, old.revision), stale);
  prepare(other, { decision:'decline' })();
  assert.equal(await concurrent, 'deny');
  assert.equal(listeners(second.signal), 0);
  second.abort();
  assert.deepEqual(pending.cards, [replacement]);
  prepare(replacement, allow)();
  assert.equal(await revised, 'once');
  assert.deepEqual(pending.ids, []);
});

test('pre-aborted offers are invisible and closing a turn detaches live listeners', async () => {
  const { pending, ask, changes, frames } = fixture();
  const stopped = new AbortController();
  stopped.abort();
  assert.equal(await ask(approval(stopped.signal)), null);
  assert.equal(listeners(stopped.signal), 0);
  assert.deepEqual(changes, []);
  assert.deepEqual(frames(), []);
  const current = new AbortController();
  const reply = ask(approval(current.signal));
  pending.close();
  assert.equal(await reply, null);
  assert.equal(listeners(current.signal), 0);
  current.abort();
  assert.deepEqual(frames().map(f => f.kind), ['interaction.changed', 'interaction.closed']);
});
