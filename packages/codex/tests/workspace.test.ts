import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,symlinkSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {localPath} from '@rovewire-labs/common/workspace';
import {inventory} from '../src/store.js';
import {samePath} from '../src/catalog.js';

test('only Codex database journals block admission and unknown generations fail closed',t=>{
  const dir=mkdtempSync(join(tmpdir(),'inventory-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const other='.opencodex-native-main.owner.sqlite';
  for(const name of [other,other+'-journal','state_5.sqlite'])writeFileSync(join(dir,name),'untouched');
  const scan=()=>inventory(dir,[other,'state_5.sqlite']);
  assert.deepEqual(scan().files,['state_5.sqlite']);
  assert.equal(readFileSync(join(dir,other+'-journal'),'utf8'),'untouched');
  writeFileSync(join(dir,'state_5.sqlite-journal'),'busy');
  assert.throws(scan,/store_busy/);
  writeFileSync(join(dir,'state_5.sqlite-journal'),'');
  writeFileSync(join(dir,'state_6.sqlite'),'');
  assert.throws(scan,/incompatible_store/);
});

test('extended local paths, WSL drive mounts and junctions retain directory identity',t=>{
  for(const path of ['\\\\?\\D:\\project','/mnt/D/project','\\\\wsl.localhost\\Ubuntu\\mnt\\D\\project'])
    assert.equal(localPath(path,true),'D:\\project');
  assert.equal(localPath('\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\u\\p',true),'\\\\wsl.localhost\\Ubuntu\\home\\u\\p');
  assert.equal(localPath('\\\\?\\UNC\\server\\share',true),undefined);
  const dir=mkdtempSync(join(tmpdir(),'identity-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'work'));
  symlinkSync(join(dir,'work'),join(dir,'alias'),'junction');
  assert.ok(samePath(join(dir,'work'),join(dir,'alias')));
  assert.ok(!samePath(join(dir,'work'),dir));
});
