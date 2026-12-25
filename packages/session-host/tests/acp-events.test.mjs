import test from 'node:test';
import assert from 'node:assert/strict';
import { TurnEvents } from '../acp-events.mjs';
import { respond } from '../acp-interactions.mjs';

const turn = () => {
  const events = [];
  return { events, stream:new TurnEvents(event => events.push(event)) };
};
const text = value => ({ type:'content', content:{ type:'text', text:value } });

test('approval includes the native command and context even if the request is a sparse patch', async () => {
  const { stream } = turn();
  stream.update({ sessionUpdate:'tool_call', toolCallId:'cmd', name:'Bash', title:'Run checks', status:'pending',
    rawInput:{ command:'echo sample', _meta:{ internal:'hidden' } }, locations:[{ path:'/project' }] });
  const params = {
    toolCall:{ toolCallId:'cmd', content:[text('echo sample'),text('Working directory\n/project')] },
    options:[
      { kind:'allow_always', optionId:'permit:session', name:'Only this session' },
      { kind:'reject_always', optionId:'deny:session', name:'Reject for session' },
    ],
  };
  const choice = await respond('session/request_permission', params, stream, async card => {
    assert.equal(card.title, 'Run checks');
    assert.match(card.description, /echo sample\nWorking directory\n\/project/);
    assert.doesNotMatch(card.description, /hidden/);
    assert.deepEqual(card.options[1], { id:'deny:session', label:'Reject for session', kind:'reject_always' });
    return 'deny:session';
  });
  assert.deepEqual(choice, { outcome:{ outcome:'selected', optionId:'deny:session' } });
  assert.deepEqual(await respond('session/request_permission', params, stream, async () => null),
    { outcome:{ outcome:'cancelled' } });
  await assert.rejects(respond('session/request_permission', params, stream, async () => 'allow_once'),
    { rpcCode:-32602 });
});

test('pending diffs become changes only on completion, never on denial or failure', () => {
  const { events, stream } = turn();
  const preview = { type:'diff', path:'file.txt', oldText:'before', newText:'after' };
  for (const toolCallId of ['failed','completed']) {
    stream.update({ sessionUpdate:'tool_call', toolCallId, name:'Edit', status:'pending',
      content:[preview], rawInput:{ password:'sensitive value' } });
    assert.ok(!events.some(e => e.type === 'diff'));
    stream.update({ sessionUpdate:'tool_call_update', toolCallId, status:toolCallId,
      content:[text('result')], rawOutput:{ _meta:{ token:'private' } } });
  }
  assert.deepEqual(events.filter(e => e.type === 'diff'), [preview]);
  assert.doesNotMatch(JSON.stringify(events), /sensitive value|private/);
  stream.update({ sessionUpdate:'tool_call', toolCallId:'create', status:'completed', name:'Create',
    content:[{ type:'diff', path:'new.txt', newText:'new' }] });
  assert.deepEqual(events.at(-1), { type:'diff', path:'new.txt', oldText:null, newText:'new' });
  stream.update({ sessionUpdate:'tool_call', toolCallId:'private', status:'pending', content:[preview] });
  stream.update({ sessionUpdate:'tool_call_update', toolCallId:'private', status:'completed',
    content:[{ ...preview, newText:'password = sensitive value' }] });
  assert.equal(events.filter(e => e.type === 'diff').length, 2);
  assert.doesNotMatch(JSON.stringify(events), /sensitive value/);
});

for (const [reason, rawInput] of [
  ['restricted', { command:'new command', password:'confidential value' }],
  ['oversized', { command:'new command', payload:'x'.repeat(32769) }],
  ['oversized after rendering as a string', { command:'new command', payload:'"'.repeat(9000) }],
]) {
  test(reason + ' replacement explicitly withdraws previous tool arguments from events and approvals', () => {
    const { stream, events } = turn();
    const id = 'cmd';
    const patch = fields => stream.update({ sessionUpdate:'tool_call_update', toolCallId:id, ...fields });
    const approval = () => stream.approvalDetails({ toolCallId:id });
    stream.update({ sessionUpdate:'tool_call', toolCallId:id, title:'Shell', rawInput:{command:'old command'},
      content:[text('Native description')], locations:[{path:'example.txt'}] });
    patch({status:'in_progress'});
    patch({rawInput:null});
    assert.match(approval().description, /old command/);
    assert.equal(events.at(-1).input, events[0].input);
    patch({rawInput});
    const withdrawn = events.at(-1);
    assert.equal(withdrawn.status, 'running');
    assert.equal(withdrawn.inputRestricted, true);
    assert.equal('input' in withdrawn, false);
    patch({status:'pending'});
    assert.equal(events.at(-1).inputRestricted, true);
    assert.equal('input' in events.at(-1), false);
    const card = approval();
    assert.match(card.description, /withheld/i);
    assert.match(card.description, /Native description/);
    assert.match(card.description, /example.txt/);
    assert.doesNotMatch(JSON.stringify([withdrawn,events.at(-1),card]), /old command|new command|confidential|x{50}/);
    patch({rawInput:{command:'revised'}});
    assert.equal(events.at(-1).inputRestricted, undefined);
    assert.match(events.at(-1).input, /revised/);
    assert.match(approval().description, /revised/);
    assert.doesNotMatch(approval().description, /withheld/i);
  });
}

test('a restricted argument patch on the permission request also updates the pending tool', () => {
  const { stream, events } = turn();
  const toolCallId = 'tool';
  stream.update({sessionUpdate:'tool_call',toolCallId,title:'Edit',rawInput:{path:'old.txt'}});
  const offer = stream.approvalDetails({toolCallId,rawInput:{api_key:'confidential value'}});
  assert.equal(offer.description, '[Tool arguments withheld]');
  assert.equal(stream.approvalDetails({toolCallId}).description, offer.description);
  assert.deepEqual(events.at(-1), { type:'tool', id:toolCallId, name:'Edit', status:'pending', inputRestricted:true });
  assert.equal(events.length, 2);
  assert.doesNotMatch(JSON.stringify([offer,events.at(-1)]), /old.txt|confidential/);
});

test('literal approval placeholder text is ordinary native input', () => {
  const { stream, events } = turn();
  const toolCallId = 'literal';
  stream.update({sessionUpdate:'tool_call',toolCallId,rawInput:{password:'confidential value'}});
  assert.equal(events[0].inputRestricted, true);
  const rawInput = '[Tool arguments withheld]';
  stream.approvalDetails({toolCallId,rawInput});
  assert.equal(events.at(-1).input, rawInput);
  assert.equal(events.at(-1).inputRestricted, undefined);
});

test('a cancelled tool stays cancelled, discards its preview and releases its cached fields', () => {
  const { stream, events } = turn();
  const toolCallId = 'edit';
  stream.update({sessionUpdate:'tool_call', toolCallId, title:'Edit', rawInput:{path:'old.txt'},
    content:[{type:'diff',path:'old.txt',oldText:'original',newText:'proposal'}]});
  stream.update({sessionUpdate:'tool_call_update', toolCallId, status:'cancelled'});
  assert.equal(events.at(-1).status, 'cancelled');
  assert.equal(events.at(-1).name, 'Edit');
  assert.equal(events.some(e => e.type === 'diff'), false);
  stream.update({sessionUpdate:'tool_call', toolCallId, title:'Reuse'});
  assert.equal(events.at(-1).status, 'pending');
  assert.equal(events.at(-1).input, undefined);
  assert.equal(stream.approvalDetails({toolCallId}).description, undefined);
});

test('native updates retain stream order, plan replacement and zero usage without forwarding metadata', () => {
  const { events, stream } = turn();
  stream.update({ sessionUpdate:'agent_message_chunk', content:{ type:'image', data:'hidden' } });
  stream.update({ sessionUpdate:'user_message_chunk', content:{ type:'text', text:'echo' } });
  stream.update({ sessionUpdate:'agent_thought_chunk', content:{ type:'text', delta:'why', signature:'hidden' } });
  stream.update({ sessionUpdate:'agent_message_chunk', delta:'ready' });
  stream.update({ sessionUpdate:'agent_message_delta', content:{ type:'text_delta', delta:{ text:'!' } } });
  stream.update({ sessionUpdate:'plan_update', plan:{ planId:'p', entries:[{ content:'Read', status:'in_progress' }] } });
  stream.update({ sessionUpdate:'plan_removed', planId:'foreign' });
  stream.update({ sessionUpdate:'plan_removed', planId:'p' });
  stream.update({ sessionUpdate:'usage_update', used:0, size:12000 });
  stream.update({ sessionUpdate:'usage_update', used:-1, size:12000 });
  assert.deepEqual(events, [
    { type:'reasoning', text:'why' }, { type:'text', text:'ready' }, { type:'text', text:'!' },
    { type:'plan', items:[{ text:'Read', state:'in_progress' }] },
    { type:'plan', items:[] }, { type:'usage', used:0, total:12000 },
  ]);
});

test('form answers use raw enum IDs and typed values, including safe handling of arbitrary property names', async () => {
  const schema = { type:'object', properties:{
    ['__proto__']:{ type:'string', enum:['a','b'], enumNames:['Alpha','Beta'] },
    enabled:{ type:'boolean' }, count:{ type:'integer' }, ratio:{ type:'number' },
    notes:{ type:'string' }, optional:{ type:'string' },
  }, required:['__proto__','enabled','count','ratio','notes'] };
  const params = { mode:'form', message:'Preferences', requestedSchema:schema };
  const rows = [['b'],['false'],['3'],['0.5'],['  user text  '],[]];
  const result = await respond('elicitation/create', params, null, async card => {
    assert.equal(card.questions[0].options[1].label, 'Beta');
    return { answers:rows };
  });
  assert.deepEqual(result, { action:'accept', content:{
    ['__proto__']:'b', enabled:false, count:3, ratio:0.5, notes:'  user text  ',
  } });
  assert.deepEqual(await respond('elicitation/create', params, null, async () => null), { action:'cancel' });
  rows[0] = ['Beta'];
  await assert.rejects(respond('elicitation/create', params, null, async () => ({ answers:rows })), { rpcCode:-32602 });
  await assert.rejects(respond('elicitation/create', { mode:'url' }, null, assert.fail), { rpcCode:-32602 });
});

test('Cursor questions and plan acceptance preserve native outcomes and never decide on their own', async () => {
  const { stream, events } = turn();
  const params = { title:'Choose', questions:[
    { id:'targets', prompt:'Which?', allowMultiple:true, options:[{ id:'x', label:'X' },{ id:'y', label:'Y' }] },
    { id:'time', prompt:'When?', options:[{ id:'later', label:'Next week' }] },
  ] };
  const result = await respond('cursor/ask_question', params, stream, async input => {
    assert.equal(input.questions[0].multiple, true);
    return { answers:[['y','x'],['later']] };
  });
  assert.deepEqual(result, { outcome:{ outcome:'answered', answers:[
    { questionId:'targets', selectedOptionIds:['y','x'] }, { questionId:'time', selectedOptionIds:['later'] },
  ] } });
  const plan = { name:'Work', overview:'Steps', plan:'Read file' };
  for (const decision of [null, 'rejected', 'accepted']) {
    const reply = await respond('cursor/create_plan', plan, stream, async input => {
      assert.equal(input.description, 'Steps\nRead file');
      return decision;
    });
    assert.deepEqual(reply, { outcome:{ outcome:decision ?? 'cancelled' } });
  }
  stream.todos({ todos:[{ id:'a', content:'Read', status:'pending' }, { id:'b', content:'Write', status:'pending' }] });
  stream.todos({ merge:true, todos:[{ id:'a', content:'Read', status:'completed' }] });
  assert.deepEqual(events.at(-1).items, [{ text:'Read', state:'completed' }, { text:'Write', state:'pending' }]);
});
