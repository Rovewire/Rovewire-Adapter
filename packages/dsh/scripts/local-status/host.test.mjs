import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mountWorkspaces} from './host.mjs';

test('DSH reuses native IDs and registers only missing directories',async()=>{
  const known=[{id:'primary',path:'/one'},{id:'extra',path:'/other'}];
  const created=[];
  const registry={
    list:()=>known,
    create:async path=>{
      created.push(path);
      const entry={id:'new',path};
      known.push(entry);
      return entry;
    }
  };
  const paths=['/one','/two'];
  const selected=await mountWorkspaces(registry,paths,false);
  assert.deepEqual([...selected.keys()],['primary','new']);
  const all=await mountWorkspaces(registry,paths,true);
  assert.deepEqual([...all.keys()],['primary','new','extra']);
  assert.deepEqual(created,['/two']);
});
