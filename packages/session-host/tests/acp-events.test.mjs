import test from 'node:test';
import assert from 'node:assert/strict';
import { Journal } from '@rovewire-labs/common/journal';
import { TurnEvents } from '../acp-events.mjs';
import { respond } from '../acp-interactions.mjs';
import { Turn } from '../turn.mjs';

const turn = () => {
  const events = [];
  return { events, stream:new TurnEvents(event => events.push(event)) };
};
const text = value => ({ type:'content', content:{ type:'text', text:value } });

function sessionTurn(t) {
  const journal = new Journal(':memory:');
  const session = { id:'session', root:process.cwd(), workspace:'project', title:'Test', sequence:0, active:'turn' };
  const run = new Turn({ peer:'owner', attempt:'attempt', turn:session.active, root:session.root, changed() {} });
  const stream = new TurnEvents(event => run.event(event));
  t.after(() => {
    run.close();
    journal.close();
  });
  function commit() {
    journal.atomic(() => run.settle(journal, session, 'completed'));
    return journal.session(session.id, session.root);
  }
  return { stream, run, journal, session, commit };
}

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

test('a write preview supplied only with request_permission survives a text-only completion', async t => {
  const { stream, run, journal, session, commit } = sessionTurn(t);
  const toolCallId = 'write';
  const preview = { type:'diff', path:'file.txt', oldText:'before\n', newText:'after\n' };
  stream.update({ sessionUpdate:'tool_call', toolCallId, title:'Write', status:'pending',
    rawInput:{ filePath:preview.path, content:preview.newText } });
  const response = await respond('session/request_permission', {
    toolCall:{ toolCallId, title:'Write', content:[preview], rawInput:{ filepath:preview.path, diff:'patch' } },
    options:[{ optionId:'once', name:'Allow once', kind:'allow_once' },
      { optionId:'reject', name:'Reject', kind:'reject_once' }],
  }, stream, async card => {
    assert.match(card.description, /Before\nbefore\n\nAfter\nafter/);
    return 'once';
  });
  assert.deepEqual(response, { outcome:{ outcome:'selected', optionId:'once' } });
  stream.update({ sessionUpdate:'tool_call_update', toolCallId, status:'in_progress' });
  stream.update({ sessionUpdate:'tool_call_update', toolCallId, status:'completed',
    content:[text('Wrote file successfully.')] });
  commit();
  const changes = journal.find('changes', session.id, run.window.turn);
  assert.deepEqual(changes.files.map(file => file.path), ['file.txt']);
  assert.match(changes.files[0].diff, /-before\n\+after\n/);
  assert.equal(run.window.baseline().blocks[0].tool.output, 'Wrote file successfully.');
});

test('early approval previews stay scoped to their tool and are replaced by newer native diffs', () => {
  const { stream, events } = turn();
  const preview = { type:'diff', path:'one.txt', oldText:'old', newText:'proposal' };
  const second = { ...preview, path:'two.txt' };
  stream.approvalDetails({ toolCallId:'patch', content:[text('Approve patch?'), preview, second] });
  stream.approvalDetails({ toolCallId:'edit', content:[preview] });
  assert.deepEqual(events, []);
  stream.update({ sessionUpdate:'tool_call', toolCallId:'patch', title:'Apply patch', status:'in_progress' });
  assert.equal(events.at(-1).output, undefined);
  const final = { ...preview, newText:'actual' };
  stream.update({ sessionUpdate:'tool_call_update', toolCallId:'edit', status:'completed', content:[final] });
  stream.update({ sessionUpdate:'tool_call_update', toolCallId:'patch', status:'completed', content:[text('Done')] });
  assert.deepEqual(events.filter(e => e.type === 'diff'), [final, preview, second]);
});

test('failed, cancelled or superseded approval previews cannot become committed edits', () => {
  const { stream, events } = turn();
  const preview = { type:'diff', path:'file.txt', oldText:'before', newText:'proposal' };
  for (const status of ['failed','cancelled','completed']) {
    const toolCallId = status;
    stream.update({ sessionUpdate:'tool_call', toolCallId, title:'Edit', status:'pending' });
    stream.approvalDetails({ toolCallId, content:[preview] });
    if (status === 'completed') {
      stream.approvalDetails({ toolCallId, content:[{ ...preview, newText:'password = confidential' }] });
    }
    stream.update({ sessionUpdate:'tool_call_update', toolCallId, status, content:[text('Done')] });
    stream.update({ sessionUpdate:'tool_call', toolCallId, status:'completed', title:'Reused ID' });
  }
  assert.equal(events.some(e => e.type === 'diff'), false);
  assert.doesNotMatch(JSON.stringify(events), /proposal|confidential/);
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

test('Kimi argument text cannot survive a withheld result in the live window or committed history', t => {
  const { stream, run, journal, session, commit } = sessionTurn(t);
  const toolCallId = 'read';
  const rawInput = { path:'notes.txt' };
  const args = JSON.stringify(rawInput);
  stream.update({ sessionUpdate:'tool_call', toolCallId, title:'Read', status:'in_progress',
    rawInput, content:[text(args)] });
  stream.update({ sessionUpdate:'tool_call_update', toolCallId, content:null, rawOutput:null });
  const before = run.window.baseline();
  assert.equal(before.blocks[0].tool.output, args);
  const result = 'password = confidential';
  stream.update({ sessionUpdate:'tool_call_update', toolCallId, status:'completed',
    content:[text(result)], rawOutput:result });
  const live = run.window.baseline().blocks[0].tool;
  assert.equal(live.status, 'completed');
  assert.equal(live.arguments, args);
  assert.equal(live.output, '');
  const { frames } = run.window.pull({ epoch:before.epoch, after:before.after });
  assert.deepEqual(frames.at(-1).payload.tool, live);
  commit();
  const { records } = journal.history(session, { view_id:'owner' });
  const message = records.find(record => record.kind === 'message.committed');
  assert.deepEqual(message.payload.blocks[0].tool, live);
  assert.doesNotMatch(JSON.stringify(records), /confidential/);
});

test('explicit empty or unrenderable outputs replace prior text while sparse updates preserve it', () => {
  for (const replacement of [
    { content:[] }, { content:[text('')], rawOutput:{ metadata:'internal' } },
    { content:[text('x'.repeat(32769))] }, { rawOutput:{ password:'confidential' } },
    { rawOutput:{ body:'"'.repeat(9000) } },
  ]) {
    const { stream, events } = turn();
    const toolCallId = 'cmd';
    const patch = fields => stream.update({ sessionUpdate:'tool_call_update', toolCallId, ...fields });
    stream.update({ sessionUpdate:'tool_call', toolCallId, title:'Shell', content:[text('old output')] });
    patch({ status:'in_progress' });
    assert.equal(events.at(-1).output, 'old output');
    patch(replacement);
    assert.equal(events.at(-1).output, '');
    patch({ status:'in_progress' });
    assert.equal(events.at(-1).output, '');
    assert.equal(stream.approvalDetails({ toolCallId }).description, undefined);
    patch({ status:'completed', rawOutput:'final result' });
    assert.equal(events.at(-1).output, 'final result');
  }
});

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

test('a turn without a plan preserves the previous session plan', t => {
  const { stream, run, session, commit } = sessionTurn(t);
  const previous = { plan_id:'previous', revision:'one', items:[{ text:'Continue', state:'pending' }] };
  session.plan = previous;
  stream.update({ sessionUpdate:'agent_message_chunk', content:{ type:'text', text:'Continuing' } });
  assert.equal(run.plan, undefined);
  assert.deepEqual(commit().plan, previous);
});

test('an explicit empty plan immediately clears the previous plan and removes it on commit', t => {
  const { stream, run, session, commit } = sessionTurn(t);
  session.plan = { plan_id:'previous', revision:'one', items:[{ text:'Old task', state:'pending' }] };
  stream.update({ sessionUpdate:'plan', entries:[] });
  assert.equal(run.plan, null);
  assert.equal(Object.hasOwn(commit(), 'plan'), false);
  assert.equal(Object.hasOwn(session, 'plan'), false);
});

test('only an explicit removal clears a valid plan and a later plan replaces it', t => {
  const { stream, run, commit } = sessionTurn(t);
  const plan = { planId:'p', entries:[{ content:'Read', status:'in_progress' }] };
  stream.update({ sessionUpdate:'plan_update', plan });
  assert.deepEqual(run.plan.items, [{ text:'Read', state:'in_progress' }]);
  stream.update({ sessionUpdate:'plan_update', plan:{ planId:'other', entries:[{ content:'', status:'pending' }] } });
  stream.update({ sessionUpdate:'plan_removed', planId:'other' });
  assert.equal(run.plan.items[0].text, 'Read');
  stream.update({ sessionUpdate:'plan_removed', planId:'p' });
  assert.equal(run.plan, null);
  stream.update({ sessionUpdate:'plan', entries:[{ content:'Write', status:'pending' }] });
  assert.deepEqual(run.plan.items, [{ text:'Write', state:'pending' }]);
  assert.deepEqual(commit().plan, run.plan);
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
