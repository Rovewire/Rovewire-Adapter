import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PiQueue } from '../src/pi-queue.js';

test('abort leaves the native queue visible until consumption or runtime replacement', () => {
  const q = new PiQueue();
  q.capture({ type: 'queue_update', steering: ['now'], followUp: ['same', 'same'] });
  const before = q.view(3);
  q.capture({ type: 'agent_settled', aborted: true });
  assert.deepEqual(q.view(3), before);
  assert.deepEqual(before.queue.map(i => i.content[0]?.text), ['now', 'same', 'same']);
  q.capture({ type: 'queue_update', steering: [], followUp: ['same'] });
  assert.deepEqual(q.view(1).queue, before.queue.slice(2));
  assert.equal(q.view(0).queue_status, 'unknown');
  const restarted = new PiQueue();
  assert.notEqual(restarted.epoch, q.epoch);
  assert.deepEqual(restarted.view(0).queue, []);
});
