import assert from 'node:assert/strict';
import {test} from 'node:test';
import {LiveWindows} from '../src/live-windows.js';
test('producer reserves before a reader exists and releases at settlement',t=>{
  let now=0;
  t.mock.method(Date,'now',()=>now);
  const windows=new LiveWindows();
  const first=windows.beginTurn('first','a');
  first.text('b','text','opening');
  now+=120000;
  assert.match(JSON.stringify(windows.current('first')?.baseline()),/opening/);
  for(let i=1;i<8;i++)windows.beginTurn(String(i),'a');
  assert.throws(()=>windows.beginTurn('extra','b'),/backpressure/);
  windows.delete('first');
  assert.deepEqual(first.counts,{blocks:0,frames:0,baseline:0,ring:0});
  windows.beginTurn('extra','b');windows.clear();
  assert.equal(windows.size,0);
});
