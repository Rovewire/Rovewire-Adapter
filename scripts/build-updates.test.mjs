import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,verify} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildUpdates} from './build-updates.mjs';
import {encode,inspect,pack,publish,sha256} from './archive.mjs';
import {filename,readAdapter,json} from './validate-contracts.mjs';

test('sign independent releases and refuse modified input',t=>{
  const dir=mkdtempSync(join(tmpdir(),'release-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const name=filename('pi');
  const files=new Map([['adapter.json',encode(readAdapter('pi'))],['package.json',encode({version:'0.0.1'})],['launch.mjs',Buffer.from('export {};')],
    ['licenses/Apache-2.0.txt',Buffer.from('test')],['node_modules/@rovewire-labs/common/package.json',encode({})]]);
  publish(dir,name,pack(files));
  const plan={pi:{version:'0.0.2',notes:'连接修复'}};
  const out=join(dir,'out');
  buildUpdates(dir,plan,out,privateKey);
  const {payload,signature}=json(join(out,'index.json'));
  assert.ok(verify(null,Buffer.from(payload),publicKey,Buffer.from(signature,'base64')));
  const {adapters}=JSON.parse(payload);
  assert.deepEqual(Object.keys(adapters),['pi']);
  const bytes=readFileSync(join(out,'pi-windows-x64-v0.0.2.zip'));
  assert.equal(sha256(bytes),adapters.pi.sha256);
  assert.equal(bytes.length,adapters.pi.size_bytes);
  assert.equal(JSON.parse(inspect(bytes,['adapter.json']).get('adapter.json')).version,'0.0.2');
  writeFileSync(join(dir,name),'damaged');
  assert.throws(()=>buildUpdates(dir,plan,join(dir,'bad'),privateKey));
});
