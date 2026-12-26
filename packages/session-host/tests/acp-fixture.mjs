// A deterministic stdio peer for acp.test.mjs. Every continuation is driven
// by a frame from the client, including cancellation with a live permission.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const scenario = process.argv[2];
const copilot = scenario.startsWith('copilot-');
const hermesTitle = scenario === 'hermes-title';
let storedTitle = 'Before';
const send = value => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...value }) + '\n');
const reply = (id, result) => send({ id, result });
const error = (id, code) => send({ id, error:{ code, message:'native private diagnostic',
  data:{ details:'private response', token:'not for display' } } });
let sessionId, active, cancelled, response, attemptedResume;
const update = (sessionUpdate, data, target = sessionId) => send({
  method:'session/update', params:{ sessionId:target, update:{ sessionUpdate, ...data } },
});
const chunk = (text, target) => update('agent_message_chunk', { content:{ type:'text', text } }, target);
const done = (stopReason = 'end_turn') => {
  reply(active, { stopReason });
  active = undefined;
};
const permission = {
  toolCall:{ toolCallId:'read' },
  options:[
    { optionId:'read:once', kind:'allow_once', name:'Read once' },
    { optionId:'allow-project', kind:'allow_always', name:'Always in project' },
    { optionId:'allow-session', kind:'allow_always', name:'For session' },
    { optionId:'reject', kind:'reject_once', name:'Reject' },
    { optionId:'never', kind:'reject_always', name:'Never' },
  ],
};
function ask(id, method, params) { send({ id, method, params }); }

function finishCancellation() {
  if (response && cancelled) {
    assert.deepEqual(response, { outcome:{ outcome:'cancelled' } });
    done('cancelled');
  }
}

function handleResponse({ id, result, error:failure }) {
  if (id === 'cancel') {
    response = result;
    finishCancellation();
  } else if (id === 'foreign' || id === 'terminal' || id === 'filesystem') {
    assert.equal(failure.code, id === 'foreign' ? -32602 : -32601);
    if (id === 'filesystem') done();
  } else if (id === 'approval') {
    assert.deepEqual(result, { outcome:{ outcome:'selected', optionId:'allow-session' } });
    update('tool_call_update', { toolCallId:'read', status:'completed',
      content:[{ type:'content', content:{ type:'text', text:'read result' } }] });
    ask('form', 'elicitation/create', { sessionId, mode:'form', message:'Where and why?',
      requestedSchema:{ type:'object', required:['target','features','reason'], properties:{
        target:{ type:'string', title:'Destination', oneOf:[{ const:'alpha', title:'First' }] },
        features:{ type:'array', title:'Features', items:{ anyOf:[
          { const:'a', title:'Feature A' }, { const:'b', title:'Feature B' },
        ] } },
        reason:{ type:'string' },
      } } });
  } else if (id === 'form') {
    assert.deepEqual(result, { action:'accept', content:{ target:'alpha', features:['b','a'], reason:'  user text  ' } });
    update('agent_thought_chunk', { content:{ type:'text', text:'thinking' } });
    update('agent_message_chunk', { delta:{ text:'answer' } });
    chunk('!');
    update('plan', { entries:[{ content:'Read', status:'completed', priority:'high' }] });
    update('usage_update', { used:36, size:8192, cost:{ amount:1, currency:'USD' } });
    done();
  } else assert.fail('unexpected reverse response');
}

function handlePrompt(blocks) {
  const text = blocks[0].text;
  if (scenario.startsWith('hermes-') && text === '/compress') {
    if (scenario === 'hermes-merged') {
      chunk('Compres');
      chunk('sed: 8 → ');
      update('agent_message_delta',{delta:{text:'2 messages'}});
    } else if (scenario === 'hermes-short') chunk('Compressed: 8 → 3 messages');
    else if (scenario === 'hermes-fallback') chunk('Compressed with fallback: 8 → 2 messages');
    else chunk('Compressed: 8 → 2 messages');
    done();
    return;
  }
  if (scenario === 'title-events') {
    update('session_info_update',{title:'Updated'});
    update('session_info_update',{title:null},'another');
    update('session_info_update',{updatedAt:'2026-01-01T00:00:00Z'});
    update('session_info_update',{title:null});
    done();
  } else if (scenario.startsWith('compact-')) {
    assert.equal(text,'/compact preserve filenames');
    if (scenario === 'compact-reject') {
      chunk('/compact failed: private native diagnostic');
      done();
      return;
    }
    chunk('Context compaction scheduled — it will run right after the current turn finishes.');
    done();
    chunk('Compaction cancelled.', 'foreign');
    update('agent_message_chunk', {messageId:'model', content:{type:'text',text:'Compaction cancelled.'}});
    update('session_info_update', {title:'past prompt reply'});
  } else if (text === 'notice-only') {
    const title = 'Model request failed; retrying (attempt 2)';
    update('notice',{severity:'warning',title,description:'private native diagnostic'});
    chunk('\n\n' + title + ' · private native diagnostic\n\n');
    update('notice',{severity:'warning',title:'Tool approval review unavailable',description:'private native diagnostic'});
    done('cancelled');
  } else if (text === 'notice') {
    chunk('Retrying');
    update('agent_message_chunk', {messageId:'model',content:{type:'text',text:'reply'}});
    done();
  } else if (text === 'interact' || text === 'cancel') {
    update('tool_call', { toolCallId:'read', status:'pending', title:'Read file', rawInput:{ path:'sample' } });
    update('tool_call_update', { toolCallId:'read', status:'in_progress' });
    ask(text === 'interact' ? 'approval' : 'cancel', 'session/request_permission', { sessionId, ...permission });
  } else if (text === 'isolation') {
    chunk('wrong text', 'foreign');
    update('current_mode_update', { currentModeId:'wrong' }, 'foreign');
    ask('foreign', 'session/request_permission', { sessionId:'foreign', ...permission });
    ask('terminal', 'terminal/create', { sessionId });
    ask('filesystem', 'fs/read_text_file', { sessionId });
  } else if (text === 'steer' || text === 'hang') {
    chunk('ready');
  } else if (text === 'break') {
    process.exit(2);
  } else if (text === 'image') {
    assert.deepEqual(blocks, [{ type:'text', text }, { type:'image', mimeType:'image/png', data:'YWJj' }]);
    done();
  } else if (text === 'change') {
    update('config_option_update', { configOptions:[picker('plan')] });
    update('available_commands_update', { availableCommands:[{ name:'review', description:'Review now' }] });
    done();
  } else {
    chunk(text);
    done();
  }
}

const picker = value => ({ id:'mode', type:'select', category:'mode', currentValue:value,
  options:['default','plan','auto','yolo'].map(value => ({ value, name:value })) });

for await (const line of createInterface({ input:process.stdin })) {
  const frame = JSON.parse(line);
  const { id, method, params:p } = frame;
  if (!method) {
    handleResponse(frame);
    continue;
  }
  if (scenario.startsWith('read-') && method !== 'initialize') {
    assert.equal(method, 'session/load');
    assert.equal(sessionId, undefined);
    assert.deepEqual(p, { sessionId:'source', cwd:process.cwd(), mcpServers:[] });
  }
  switch (method) {
    case 'initialize':
      assert.equal(p.protocolVersion, 1);
      assert.equal(p.clientCapabilities.fs, undefined);
      if (scenario === 'notice-only') assert.deepEqual(p.clientCapabilities.session.notices,{});
      assert.equal(p.clientCapabilities.terminal, undefined);
      assert.deepEqual(p.clientCapabilities.elicitation, { form:{} });
      reply(id, { protocolVersion:scenario === 'version' ? 2 : 1, agentInfo:{ name:'Fixture', version:copilot ? '1.0.129' : hermesTitle ? '0.22.7' : '2.11.0' },
        agentCapabilities:scenario === 'limited' ? { loadSession:true } :
          scenario === 'resume-only' ? { sessionCapabilities:{ resume:{} } } : {
          loadSession:true, sessionCapabilities:{ list:{}, resume:{}, fork:{}, close:{},
            ...(scenario === 'titles' && {title:{}}) },
          promptCapabilities:{ image:true },
        }, _meta:{ steering:{ supported:scenario === 'steer' } } });
      break;
    case 'session/list':
      if (copilot || hermesTitle) {
        assert.equal(p.cwd,process.cwd());
        if (scenario === 'copilot-withdrawn') update('available_commands_update',{availableCommands:[]});
        if (!p.cursor || scenario === 'copilot-missing') {
          reply(id,{sessions:[{sessionId:'other',cwd:p.cwd,title:'新标题'}], nextCursor:'next'});
        } else {
          assert.equal(p.cursor,'next');
          const cwd = scenario === 'copilot-foreign' ? p.cwd + '/unrelated-project' : p.cwd;
          reply(id,{sessions:[{sessionId,cwd,title:storedTitle}]});
        }
        break;
      }
      if (scenario.startsWith('compact-')) {
        reply(id, {sessions:[]});
        const report = 'Compaction completed.\n- Messages compacted: 23\n- Tokens before: 2,170\n- Tokens after: 731';
        if (scenario === 'compact-success') chunk(report);
        if (scenario === 'compact-split') {
          const split = report.indexOf(',') + 1;
          chunk(report.slice(0, 4));
          chunk(report.slice(4, split));
          chunk(report.slice(split));
        }
        if (scenario === 'compact-error') {
          // Quoted text and fragments separated by model output are not confirmations.
          chunk('Example: ' + report);
          chunk(report.slice(0, 4));
          update('agent_message_chunk', {messageId:'model', content:{type:'text', text:report}});
          chunk(report.slice(4));
          chunk('Compaction failed: private native diagnostic');
        }
        if (scenario === 'compact-closed') process.stdin.destroy();
        break;
      }
      assert.deepEqual(p, { cursor:'opaque/1==', cwd:process.cwd() });
      reply(id, { sessions:[{ sessionId:'source', cwd:p.cwd, title:'Example', updatedAt:'2026-01-02T00:00:00Z',
        _meta:{ private:true } }, { sessionId:'missing-root' }], nextCursor:'opaque/2==' });
      break;
    case 'session/new':
    case 'session/load':
    case 'session/resume':
    case 'session/fork': {
      if (scenario === 'auth') {
        error(id, -32000);
        break;
      }
      assert.equal(p.cwd, process.cwd());
      assert.deepEqual(p.mcpServers, []);
      if (method === 'session/fork') assert.equal(p.sessionId, 'source');
      if (scenario === 'fallback') {
        if (method === 'session/resume') {
          assert.equal(attemptedResume, undefined);
          attemptedResume = true;
          error(id, -32601);
          break;
        }
        assert.equal(attemptedResume, true);
        assert.equal(method, 'session/load');
      }
      if (scenario === 'fork-error' && method === 'session/load') {
        assert.equal(p.sessionId, 'child');
        error(id, -32603);
        break;
      }
      if (scenario === 'fork' && method === 'session/load') assert.equal(p.sessionId, 'child');
      sessionId = method === 'session/fork' ? 'child' : p.sessionId ?? 'new';
      if (scenario === 'title-events') {
        update('session_info_update',{title:'Existing'});
        update('session_info_update',{title:null},'another');
        update('session_info_update',{updatedAt:'2026-01-01T00:00:00Z'});
      }
      if (scenario === 'read-interactive') {
        ask('approval', 'session/request_permission', { sessionId, ...permission });
        break;
      }
      if (scenario === 'read-mismatch') {
        reply(id, { sessionId:'different' });
        break;
      }
      if (hermesTitle) {
        update('available_commands_update',{availableCommands:[{name:'title',description:'Show or set the session title'}]});
      } else if (copilot) {
        const commands = [{name:'rename', description:'Rename the current session'}];
        if (scenario === 'copilot-shadow') commands.push({name:'skill:rename'});
        if (scenario === 'copilot-custom') commands[0].description = 'Custom command';
        update('available_commands_update',{availableCommands:commands});
      } else update('available_commands_update', {availableCommands:scenario.startsWith('compact-')
        ? [{name:'compact'}] : [{name:'init', description:'Initialize'}]});
      update('available_commands_update', { availableCommands:[{ name:'foreign' }] }, 'foreign');
      if (method === 'session/load' && scenario.startsWith('hermes-')) {
        const key = scenario === 'hermes-merged' ? 'containsCompactionSummary' : 'compactionSummary';
        update('agent_message_chunk',{content:{type:'text',text:'earlier summary'},
          _meta:{hermes:{[key]:scenario !== 'hermes-unmarked'}}});
        update('user_message_chunk',{content:{type:'text',text:'kept'}});
        if (scenario === 'hermes-extra') update('user_message_chunk',{content:{type:'text',text:'a concurrent turn'}});
        reply(id,{sessionId,configOptions:[picker('plan')]});
        break;
      }
      if (method === 'session/load') {
        if (scenario === 'read-import') update('current_mode_update', { currentModeId:'auto' });
        update('user_message_chunk', { content:{ type:'text', text:'request' } });
        update('agent_thought_chunk', { content:{ type:'text', text:'private' } });
        chunk('not in replay', 'foreign');
        for (const [messageId, text] of [['a','one'],['a','!'],['b','two']]) {
          update('agent_message_chunk', { messageId, content:{ type:'text', text } });
        }
        update('tool_call', { toolCallId:'past', status:'completed' });
        if (scenario === 'image-boundary') {
          chunk('before');
          update('user_message_chunk', {content:{type:'image',mimeType:'image/png',data:'YWJj'}});
          chunk('after');
        }
      }
      const mode = method === 'session/resume' ? 'auto' : method === 'session/load' ? 'plan' : 'default';
      reply(id, { ...(method === 'session/new' || method === 'session/fork' ? {sessionId} : {}),
        configOptions:[picker(mode)] });
      break;
    }
    case 'session/set_title':
      assert.equal(scenario, 'titles');
      assert.equal(p.sessionId, sessionId);
      if (p.title === 'unconfirmed') reply(id, {});
      else reply(id, {title:p.title.trim()});
      break;
    case 'session/set_config_option':
      assert.equal(p.sessionId, sessionId);
      assert.equal(p.configId, 'mode');
      if (p.value === 'auto') reply(id, {});
      else if (p.value === 'yolo') reply(id, { configOptions:[picker('default')] });
      else reply(id, { configOptions:[picker(p.value)] });
      break;
    case 'session/prompt':
      assert.equal(p.sessionId, sessionId);
      assert.equal(active, undefined);
      active = id;
      if (copilot || hermesTitle) {
        assert.ok(hermesTitle || ['copilot-title','copilot-no-ack'].includes(scenario));
        assert.deepEqual(p.prompt,[{type:'text',text:hermesTitle ? '/title 新标题' : '/rename 新标题'}]);
        update('session_info_update',{title:'新标题'});
        chunk('Renamed');
        if (scenario === 'copilot-title' || hermesTitle) storedTitle = '新标题';
        done();
        break;
      }
      handlePrompt(p.prompt);
      break;
    case 'session/cancel':
      assert.equal(id, undefined);
      assert.equal(p.sessionId, sessionId);
      if (scenario === 'compact-cancel') {
        chunk('Compaction cancelled.');
        break;
      }
      cancelled = true;
      finishCancellation();
      break;
    case '_session/steering':
      assert.equal(p.sessionId, sessionId);
      assert.equal(p._meta.steering.idleBehavior, 'promptRequired');
      if (p.prompt[0].text === 'late') reply(id, { outcome:'promptRequired' });
      else {
        assert.deepEqual(p.prompt, [{ type:'text', text:'more' }]);
        reply(id, { outcome:'injected' });
        done();
      }
      break;
    case 'session/close':
      assert.equal(p.sessionId, sessionId);
      reply(id, {});
      break;
    default: assert.fail('unexpected method ' + method);
  }
}
