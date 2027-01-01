import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {ids} from './adapter-ids.mjs';
import {historyCapabilities} from './history-capabilities.mjs';

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');

test('every published adapter declares its history evidence and measurement boundary',()=>{
  assert.deepEqual(Object.keys(historyCapabilities).sort(),[...ids].sort());
  const guide=read('docs/native-history-windows.md');
  // The two archive builders ship only exported common modules.
  const pkg=JSON.parse(read('packages/common/package.json'));
  assert.deepEqual(pkg.exports['./recent-history'],{
    types:'./dist/recent-history.d.ts',default:'./dist/recent-history.js',
  });
  for (const id of ids) {
    const manifest=JSON.parse(read('packages/'+id+'/adapter.json'));
    assert.equal(manifest.agent_id,id);
    const {source,access,accounting,test}=historyCapabilities[id];
    assert.ok(source && guide.includes('`'+id+'`'),id);
    const allowed={seek:['file'],paged:['rpc'],'passive-range':['rpc'],
      observation:['projection'],replay:['journal','in-flight']};
    assert.ok(allowed[access]?.includes(accounting),id);
    assert.ok(read('packages/'+test).includes('test('),id);
    if (source==='session/load')assert.equal(access,'replay',id);
    if (source==='observeSession')assert.equal(access,'observation',id);
  }
});
