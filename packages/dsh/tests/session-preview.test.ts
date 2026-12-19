import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionPreview } from '../src/session-preview.js';

const baseline={epoch:'epoch',attempt_id:'a',after:'10',active:true,blocks:[{block_id:'m',kind:'text',order:'0',text:''}]};
const frames=['A','B'].map((text,i)=>({attempt_id:'a',kind:'content.delta',epoch:'epoch',index:String(i+11),
  through_index:String(i+11),payload:{block_id:'m',order:'0',kind:'text',text}}));
const page = { frames, next: '12', epoch: 'epoch' };

test('live replay, stale baseline, commit before or after deltas and hole repair', () => {
  const view = new SessionPreview();
  view.baseline(baseline);
  assert.throws(() => view.apply({ ...page, frames: frames.slice(1) }));
  view.apply(page);
  view.apply(page);
  view.baseline(baseline);
  assert.equal(view.drafts()[0]?.text, 'AB');
  view.commit('m');
  assert.deepEqual(view.drafts(), []);
  const early = new SessionPreview();
  early.commit('m');
  early.baseline(baseline);
  early.apply(page);
  assert.deepEqual(early.drafts(), []);
  assert.throws(() => early.apply({ ...page, epoch: 'other' }));
});

test('reconnect counts accepted text once, including baseline and emoji', () => {
  const view = new SessionPreview();
  view.baseline({ ...baseline, blocks:[{...baseline.blocks[0],text:'茶🍵'}] });
  assert.deepEqual(view.apply(page).map(x => x.chars), [3, 4]);
  assert.deepEqual(view.apply(page), []);
  view.baseline({ ...baseline, after:'12' });
  assert.equal(view.drafts()[0]?.text, '茶🍵AB');
  view.baseline({active:false});
  assert.deepEqual(view.drafts(),[]);
});
