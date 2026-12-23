import assert from 'node:assert/strict';
import test from 'node:test';
import type { LocalExchange, Row } from '@rovewire-labs/common/session-exchange';
import { DshInteractions } from '../src/dsh-interactions.js';

const request = (body: Row): LocalExchange => ({
  op: 'interaction.respond', method: 'host_exchange', revision: 3, request_id: 'request',
  target: { session_id: 's', workspace_id: 'w', binding_id: 'b' }, body,
});

test('live responders are exclusive, scoped and invalidated on withdrawal, replacement or expiry', async t => {
  const agent = { session: { id: 's' } };
  let current = agent;
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const dialogs = new DshInteractions(() => current);
  t.after(() => dialogs.close());
  let claim_id='';const read=()=>dialogs.read('one',request({claim_id}));
  const next = async () => 'native';
  const ask = (extra = {}) => dialogs.listen('approval')({ agent, toolName: 'demo', ...extra }, next);
  assert.equal(await ask(), 'native');
  assert.throws(read,/interaction_expired/);
  claim_id=dialogs.claim('one',request({})).claim_id;
  assert.deepEqual(read(),[]);
  assert.equal(await ask({ wait: { timed: true } }), 'native');
  assert.throws(() => dialogs.claim('two', request({})), /session_busy/);
  const ctrl = new AbortController();
  const first = ask({ signal: ctrl.signal });
  const answer = () => request({ interaction_id: read()[0]!.interaction_id, revision:'1',claim_id,answer:{decision:'allow_once'} });
  const response = answer();
  assert.throws(() => dialogs.respond('two', response), /interaction_expired/);
  assert.throws(() => dialogs.respond('one', { ...response, target: { ...response.target, binding_id: 'other' } }), /interaction_expired/);
  ctrl.abort();
  assert.equal(await first, 'cancelled');
  assert.throws(() => dialogs.respond('one', response), /interaction_expired/);
  const second = ask();
  const stale = answer();
  current = { ...agent };
  assert.throws(() => dialogs.respond('one', stale), /interaction_expired/);
  now += 60000;
  assert.throws(read,/interaction_expired/);
  claim_id=dialogs.claim('one',request({})).claim_id;
  assert.deepEqual(read(),[]);
  assert.equal(await second, 'cancelled');
  current = agent;
  const third = ask();
  const expired = answer();
  now += 60000;
  assert.throws(() => dialogs.respond('one', expired), /interaction_expired/);
  dialogs.close();
  assert.equal(await third, 'cancelled');
});
