import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {disposeLockProbes,externalOccupancy,lockFile,probeLock} from '../src/lock-observer.js';
import {holdLock,type LockHolder} from './lock-holder.js';

test('the native writer lock decides occupancy; stale lock files stay free and untouched',{timeout:60000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'codex-lock-probe-'));
  const home=join(dir,'home');
  mkdirSync(join(home,'thread-writer-locks'),{recursive:true});
  t.after(()=>{disposeLockProbes();rmSync(dir,{recursive:true,force:true})});
  const held='0199aaaa-1111-7222-8333-444455556666';
  const stale='0199bbbb-1111-7222-8333-444455556666';
  const missing='0199cccc-1111-7222-8333-444455556666';
  const heldFile=lockFile(home,held)!;
  writeFileSync(heldFile,'');
  writeFileSync(lockFile(home,stale)!,'');
  let holder:LockHolder|undefined;
  try{
    assert.equal(await probeLock(home,missing),'free');
    assert.equal(await probeLock(home,stale),'free');
    const before=statSync(heldFile);
    holder=await holdLock(heldFile);
    assert.equal(await probeLock(home,held),'locked');
    const ids=Array.from({length:32},(_,i)=>i%2?held:stale);
    const batch=await Promise.all(ids.map(id=>probeLock(home,id)));
    assert.deepEqual(batch,ids.map(id=>id===held?'locked':'free'));
    const during=statSync(heldFile);
    assert.equal(during.size,before.size);
    assert.equal(during.mtimeMs,before.mtimeMs);
    await holder.release();holder=undefined;
    assert.equal(await probeLock(home,held),'free');
    assert.ok(existsSync(heldFile));
    assert.equal(existsSync(lockFile(home,missing)!),false);
    assert.equal(externalOccupancy('locked'),'external_locked');
    assert.equal(externalOccupancy('free'),'detached_idle');
    assert.equal(externalOccupancy('unknown'),'external_unknown');
    assert.equal(lockFile(home,'../escape'),undefined);
  }finally{if(holder)await holder.release()}
});

test('an unusable probe is unknown, never free, and recovers when the tool returns',{timeout:60000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'codex-lock-unknown-'));
  const home=join(dir,'home');
  mkdirSync(join(home,'thread-writer-locks'),{recursive:true});
  t.after(()=>{disposeLockProbes();rmSync(dir,{recursive:true,force:true})});
  const id='0199dddd-1111-7222-8333-444455556666';
  const file=lockFile(home,id)!;
  writeFileSync(file,'');
  assert.equal(await probeLock(home,''),'unknown');
  assert.equal(await probeLock(home,'../'+id),'unknown');
  disposeLockProbes();
  const key=process.platform==='win32'?'SystemRoot':'PATH';
  const saved=process.env[key];
  if(process.platform==='win32')process.env.SystemRoot='C:\\rw-codex-missing-system-root';
  else process.env.PATH='/nonexistent-rw-lock-probe';
  try{assert.equal(await probeLock(home,id),'unknown')}
  finally{
    if(saved===undefined)delete process.env[key];else process.env[key]=saved;
    disposeLockProbes();
  }
  assert.equal(await probeLock(home,id),'free');
  assert.ok(existsSync(file));
});
