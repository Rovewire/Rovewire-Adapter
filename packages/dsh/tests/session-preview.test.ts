import assert from 'node:assert/strict';
import test from 'node:test';
import { SessionPreview } from '../src/session-preview.js';

const baseline = { epoch: 'epoch', revision: '10', active: [
  { message_id: 'm', stream_id: 's', next_index: 2, blocks: [{ id: 'p', type: 'text', text: '' }] },
] };
const frames = ['A', 'B'].map((text, i) => ({ stream_id: 's', message_id: 'm', block_id: 'p',
  kind: 'content.delta', epoch: 'epoch', revision: String(i + 11), index: i + 2, payload: { type: 'text', text } }));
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
  view.baseline({ ...baseline, active: [{ ...baseline.active[0], blocks: [{ id: 'p', type: 'text', text: '茶🍵' }] }] });
  assert.deepEqual(view.apply(page).map(x => x.chars), [3, 4]);
  assert.deepEqual(view.apply(page), []);
  view.baseline({ ...baseline, revision: '12' });
  assert.equal(view.drafts()[0]?.text, '茶🍵AB');
  const end = { ...frames[1], revision: '13', index: 4, kind: 'stream.ended', payload: {} };
  assert.equal(view.apply({ ...page, frames: [end], next: '13' })[0]?.chars, 4);
  assert.deepEqual(view.drafts(), []);
});
