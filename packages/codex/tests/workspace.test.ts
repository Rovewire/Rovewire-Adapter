import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,symlinkSync,rmSync,writeFileSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {localPath} from '@rovewire-labs/common/workspace';
import {inventory,provenance} from '../src/store.js';
import {samePath} from '../src/catalog.js';
import {location} from '../src/wsl.js';
import {qualify} from '../src/compatibility.js';

test('only explicit WSL shares select a distro and Linux path',()=>{
  for(const server of ['wsl.localhost','wsl$']){
    assert.deepEqual(location('\\\\'+server+'\\Ubuntu-24.04\\home\\User A\\.codex'),
      {distro:'Ubuntu-24.04',path:'/home/User A/.codex'});
  }
  for(const path of ['C:\\work','\\\\server\\share\\home','\\\\wsl$\\-flag\\home',
    '\\\\wsl.localhost\\Ubuntu\\home\\..\\windows','/home/example'])assert.equal(location(path),undefined);
});

test('rejected kernel qualification removes only its private working directory',async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'probe-')));
  const local=process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA=root;
  t.after(()=>{
    if(local===undefined)delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA=local;
    rmSync(root,{recursive:true,force:true});
  });
  const app=join(root,'Rovewire');
  const state=join(app,'profile-'.repeat(18),'hosts','a'.repeat(96));
  const home=join(root,'home');
  mkdirSync(state,{recursive:true});mkdirSync(home);
  writeFileSync(join(app,'.probe-neighbor'),'keep');
  const before=readdirSync(app);
  await assert.rejects(qualify(process.execPath,home,state),/incompatible_kernel/);
  assert.deepEqual(readdirSync(app),before);
  assert.deepEqual(readdirSync(state),[]);
  assert.deepEqual(readdirSync(home),[]);
  assert.equal(readFileSync(join(app,'.probe-neighbor'),'utf8'),'keep');
});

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

test('a binary upgrade preserves the same native store but cannot adopt a replacement',t=>{
  const dir=mkdtempSync(join(tmpdir(),'codex-upgrade-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'codex-source.json');
  const ids=new Map([['state_5.sqlite','original']]);
  writeFileSync(file,JSON.stringify({format:1,root:'home',kernel:'prior-file',version:'prior-release',files:[...ids]}));
  const source=provenance(dir,'home');
  source.check(ids);
  assert.throws(()=>provenance(dir,'another').check(ids),/source_mismatch/);
  const replaced=new Map([['state_5.sqlite','replaced']]);
  assert.throws(()=>source.check(replaced),/source_mismatch/);
  source.record(ids);
  source.check(ids);
  assert.throws(()=>source.check(replaced),/source_mismatch/);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{format:2,root:'home',files:[...ids]});
});

test('observing a native turn does not copy or open the active journal',t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'codex-commit-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const name='turn_metadata_1.sqlite';
  writeFileSync(join(dir,name),'metadata');
  writeFileSync(join(dir,name+'-journal'),'busy');
  assert.throws(()=>inventory(dir,[name]),/store_busy/);
  const active=inventory(dir,[name],true);
  assert.deepEqual([...active.ids.keys()],[name]);
  assert.deepEqual(active.files,[name]);
  assert.throws(()=>inventory(dir,[],true),/incompatible_store/);
  assert.throws(()=>inventory(dir,[name]),/store_busy/);
});
