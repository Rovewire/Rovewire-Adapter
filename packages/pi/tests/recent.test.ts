import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {open,rm,appendFile,readdir,readFile,stat} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {PiHostService} from '../src/host.js';
import {createTestEnvironment,userEntry} from './support/fake-runtime.js';

test('managed Pi reads committed parents near the tail across a restart, branch and append',async t=>{
  const env=await createTestEnvironment();
  const space={id:'ws',title:'Workspace',path:env.workspace,read_peers:['peer'],
    continue_peers:[],create_peers:[]};
  const start=()=>new PiHostService({instanceId:'managed-history',workspaces:[space],
    agentDir:env.agentDir,stateDir:env.stateDir,sessionDir:env.sessionDir,piCli:'unused',
    runtimeFactory:async()=>assert.fail('history must not start a writer')});
  let host=start();
  t.after(async()=>{await host.close();await rm(env.root,{recursive:true,force:true})});
  const marker=randomUUID();
  const data=marker+'x'.repeat(8000);
  const line=(n:number,parent=n-1)=>JSON.stringify({...userEntry(String(n),n+' '+data),parentId:parent?String(parent):null})+'\n';
  const size=Number(process.env.ROVEWIRE_HISTORY_STRESS_MIB??12);
  assert.ok(Number.isInteger(size)&&size>=6&&size<=2048);
  const file=await open(env.sessionFile,'w');
  let total=0,bytes=0;
  try{
    await file.writeFile(JSON.stringify({type:'session',id:env.sessionId,cwd:env.workspace})+'\n');
    while(bytes<size*1024*1024){
      const block=Array.from({length:64},()=>line(++total)).join('');
      bytes+=Buffer.byteLength(block);
      await file.writeFile(block);
    }
  }finally{await file.close()}
  const proto=Object.getPrototypeOf(file);
  let received=0;
  const native=proto.read;
  t.mock.method(proto,'read',async function(this:unknown,...params:unknown[]){
    const result=await native.apply(this,params);
    received+=result.bytesRead;
    return result;
  });
  const report:Record<string,number>={total,bytes};
  async function measure<T>(name:string,fn:()=>Promise<T>){
    const before=received;
    const value=await fn();
    report[name]=received-before;
    assert.ok(report[name]!<1800*1024,name);
    return value;
  }
  const catalog=await measure('discovery',()=>host.catalog('peer'));
  assert.equal(catalog.sessions[0]!.native_session_id,env.sessionId);
  const bind=()=>host.open('peer',{native_session_id:env.sessionId,mode:'read',workspace_id:'ws',window_only:true});
  const s=await measure('bind',bind);
  assert.equal(s.entries.length,0);
  const call=async(op:string,body:object,checkpoint?:unknown)=>{
    const result=await host.exchange('peer',{method:'host_exchange',revision:3,op,request_id:randomUUID(),
      target:{session_id:s.session_id,binding_id:'b'},body,
      route:{workspace_id:'ws',view_id:'v',import:true,native_window:4,mode:'read',checkpoint}});
    return (result as {result:Record<string,any>}).result;
  };
  const page=await measure('first',()=>call('history.page',{limit:50}));
  assert.equal(page.records.length,50);
  assert.ok(JSON.stringify(page.records.at(-1)).includes(total+' '+marker));
  const cut=page.checkpoint.head;
  let walk=page;
  for(let i=0;i<9;i++){
    const last=walk.checkpoint.first;
    walk=await measure('older',()=>call('history.page',{before:last,through:cut,limit:50},walk.checkpoint));
    assert.equal(Number(walk.checkpoint.first),Number(last)-50);
  }
  await host.close();
  host=start();
  await measure('restartBind',bind);
  const recent=await measure('restartPage',()=>call('history.page',{limit:50},walk.checkpoint));
  assert.deepEqual(recent.records,page.records);
  const pull=()=>call('sync.pull',{view_id:'v',after:cut,limit:10},page.checkpoint);
  assert.deepEqual((await measure('idle',pull)).records,[]);
  // The middle row belongs to an abandoned branch. A torn JSON line is
  // not a committed event, even if some of its fields are already readable.
  await appendFile(env.sessionFile,line(total+1)+line(total+2)+line(total+3,total+1)+'{"type":"message"');
  const delta=await measure('append',pull);
  assert.equal(delta.records.length,2);
  assert.ok(JSON.stringify(delta.records[1]).includes((total+3)+' '+marker));
  const older=()=>call('history.page',{limit:50,before:page.checkpoint.first,through:cut},delta.checkpoint);
  const old=await measure('afterAppendOlder',older);
  assert.equal(old.records.length,50);
  const target=total-72;
  assert.ok(JSON.stringify(old).includes(target+' '+marker));
  // Rewrite one row on an earlier page while committing a new entry.
  // The tail can advance, but revisiting that proven page must resync.
  const tail=Buffer.byteLength(line(total+1)+line(total+2)+line(total+3,total+1));
  const edit=await open(env.sessionFile,'r+');
  try {
    const end=(await stat(env.sessionFile)).size-Buffer.byteLength('{"type":"message"');
    const offset=end-tail-Array.from({length:73},(_,i)=>Buffer.byteLength(line(total-i))).reduce((a,b)=>a+b,0);
    await edit.write(Buffer.from(line(target).replace(marker,'y'.repeat(marker.length))),0,Buffer.byteLength(line(target)),offset);
    await edit.truncate(end);
  } finally {await edit.close()}
  await appendFile(env.sessionFile,line(total+4));
  const more=await measure('appendWithOldEdit',()=>call('sync.pull',
    {view_id:'v',after:delta.checkpoint.head,limit:10},delta.checkpoint));
  assert.equal(more.records.length,1);
  assert.equal((await measure('revisit',older)).resync_required,true);
  const dir=join(env.stateDir,'history-windows');
  for(const path of await readdir(dir)){
    const body=await readFile(join(dir,path),'utf8');
    assert.ok(body.length<65536);
    assert.ok(!body.includes(marker));
  }
  t.diagnostic(JSON.stringify(report));
});
