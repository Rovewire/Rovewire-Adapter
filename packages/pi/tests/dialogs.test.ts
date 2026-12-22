import assert from 'node:assert/strict';
import test from 'node:test';
import type { LocalExchange, Row } from '@rovewire-labs/common/session-exchange';
import { PiDialogs } from '../src/pi/dialogs.js';

const request = (body: Row): LocalExchange => ({
  op: 'interaction.respond', method: 'host_exchange', revision: 3, request_id: 'request',
  target: { session_id: 's', workspace_id: 'w', binding_id: 'b' }, body,
});

test('dialog handles expire on runtime progress, timeout and the first successful answer', t => {
  const dialogs = new PiDialogs();
  const item = { id: 'native', type: 'extension_ui_request', method: 'select', title: 'Pick', options: ['A', 'B'], timeout: 10 };
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  dialogs.capture(item, undefined);
  dialogs.capture({ ...item, options: ['B','B'] }, 'a');
  assert.deepEqual(dialogs.list('scope', 'a'), []);
  dialogs.capture(item, 'a');
  const body = { interaction_id: dialogs.list('scope', 'a')[0]!.interaction_id, revision: '1', value: '1' };
  const take = (changes: Row = {}, scope = 'scope') => dialogs.take(scope, 'a', request({ ...body, ...changes }));
  assert.throws(() => take({}, 'foreign'), /interaction_expired/);
  assert.throws(() => take({ revision: '2' }), /stale_revision/);
  assert.throws(() => take({ decision: 'cancel' }), /invalid_request/);
  assert.deepEqual(take(), { id: 'native', type: 'extension_ui_response', value: 'B' });
  assert.throws(() => take(), /interaction_expired/);
  dialogs.capture(item, 'a');
  assert.throws(() => take(), /interaction_expired/);
  now += 10;
  assert.deepEqual(dialogs.list('scope', 'a'), []);
  dialogs.capture(item, 'a');
  assert.deepEqual(dialogs.list('scope', 'b'), []);
});

test('one writer confirms or declines one native tool invocation and cannot replay it',()=>{
  const dialogs=new PiDialogs();
  for(const decision of ['allow_once','decline']){
    dialogs.capture({type:'extension_ui_request',method:'confirm',title:'Rovewire: write',id:decision},'turn');
    const item=dialogs.list('writer','turn')[0]!;
    assert.deepEqual(item.available_decisions,['allow_once','decline','cancel']);
    const answer=request({interaction_id:item.interaction_id,revision:item.revision,decision});
    assert.throws(()=>dialogs.take('reader','turn',answer),/interaction_expired/);
    assert.deepEqual(dialogs.take('writer','turn',answer),{
      type:'extension_ui_response',id:decision,confirmed:decision==='allow_once'
    });
    assert.throws(()=>dialogs.take('writer','turn',answer),/interaction_expired/);
  }
});
