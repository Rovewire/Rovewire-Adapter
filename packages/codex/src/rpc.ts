import {launch,type Installation} from './process.js';
import {Rejection} from '@rovewire-labs/common/session-exchange';
export type Native=Record<string,any>;
export type Handler=(method:string,p:Native,id?:number|string)=>void;
export interface Channel {
  call(method:string,params:Native):Promise<Native>;
  reply(id:string|number,result:Native,failed?:boolean):void;
  exited:Promise<void>;
  drain(force?:boolean):void;
}
function deadline(exited:Promise<void>,ms:number){
  return new Promise<boolean>(resolve=>{
    const timer=setTimeout(()=>resolve(false),ms);
    void exited.then(()=>{clearTimeout(timer);resolve(true)});
  });
}

// Reader, probe and writer processes all own their stdio connection. A
// force attempt is only permitted while the channel is safe to retire.
export async function drainChannel(rpc:Channel,canForce:()=>boolean=()=>true){
  rpc.drain();
  if(await deadline(rpc.exited,3000))return true;
  if(canForce())rpc.drain(true);
  return deadline(rpc.exited,2000);
}
function isHistoryRead(method:string){
  return ['thread/read','thread/turns/list','thread/items/list'].includes(method);
}

// Only a refusal to acquire the writer proves that no turn was sent.
// A lock diagnostic after dispatch cannot establish that fact.
export function rpcFailure(method: string, params: Native, error: Native) {
  const message = typeof error.message === 'string' ? error.message : '';
  if (isHistoryRead(method)) {
    if (error.timedOut) return 'timeout';
    if (/permission denied|access denied|EACCES|EPERM/i.test(message)) return 'permission_denied';
  }
  if(method==='turn/steer'&&error.code===-32600&&/no active turn|turn.*mismatch|expected active turn/i.test(message))
    return 'stale_revision';
  if (method === 'thread/resume' && typeof params.threadId === 'string' &&
      (message === 'thread ' + params.threadId + ' already has an active writer' ||
       /\blocked\b|already in use/i.test(message))) return 'external_locked';
  return error.code === -32602 ? 'invalid_request' : 'outcome_unknown';
}

// An owned stdio handshake is the only source of the first-creation record.
// Cloned descriptors and desktop relays cannot populate it.
const observers=new WeakMap<Installation,(event:'initialized'|'turn')=>void>();
export function observeCreation(install:Installation,record:(event:'initialized'|'turn')=>void){
  observers.set(install,record);
}
let outstanding=0,buffered=0;
export class Rpc implements Channel{
  private id=0;
  private readonly pending=new Map<number,(ok:boolean,data:Native)=>void>();
  private readonly child;
  private size=0;
  private chunks:Buffer[]=[];
  readonly exited:Promise<void>;
  private fault=false;
  private gone=false;
  private forceTimer:NodeJS.Timeout|undefined;
  private closing:Promise<void>|undefined;
  constructor(private readonly i:Installation,private readonly handle:Handler){
    const child=this.child=launch(i);
    this.exited=new Promise(resolve=>{
      let drain:NodeJS.Timeout|undefined;
      const finish=()=>{
        child.off('close',finish);
        clearTimeout(drain);
        clearTimeout(this.forceTimer);
        this.gone=true;
        this.fail();
        child.stdout.destroy();
        child.stdin.destroy();
        resolve();
      };
      // A descendant can retain the stdout handle long after app-server
      // exits. Preserve replies already in the pipe without tying the slot
      // to an unrelated process. EOF alone never proves process exit.
      child.once('exit',()=>{
        this.gone=true;
        clearTimeout(this.forceTimer);
        if(child.stdout.readableEnded||child.stdout.destroyed)finish();
        else drain=setTimeout(finish,500).unref();
      });
      child.once('close',finish);
    });
    child.on('error',()=>this.fail());
    child.stdin.on('error',()=>this.fail());
    child.stdout.on('error',()=>this.fail());
    child.stdout.on('data',(chunk:Buffer)=>{
      while(chunk.length&&!this.fault){
        const end=chunk.indexOf(10);
        const part=end<0?chunk:chunk.subarray(0,end);
        if(this.size+part.length>8388608||buffered+part.length>33554432)return this.fail();
        this.size+=part.length;buffered+=part.length;this.chunks.push(part);
        if(end<0)break;
        const line=Buffer.concat(this.chunks,this.size);
        this.clear();
        try{
          const value=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(line));
          if(value.method==='turn/completed'&&!this.i.sharedEndpoint)observers.get(this.i)?.('turn');
          if(value.method)this.handle(value.method,value.params??{},value.id);
          else this.pending.get(value.id)?.(!value.error,value.error??value.result);
        }catch{return this.fail()}
        chunk=chunk.subarray(end+1);
      }
    });
  }
  private clear(){buffered-=this.size;this.size=0;this.chunks=[]}
  private fail(){
    this.fault=true;this.clear();
    for(const settle of this.pending.values())settle(false,{});
    this.child.stdin.end();
  }
  private send(msg:Native){
    if(this.gone||this.fault||!this.child.stdin.writable)throw new Rejection('outcome_unknown');
    const line=JSON.stringify(msg)+'\n';
    if(Buffer.byteLength(line)+this.child.stdin.writableLength>8388608)throw new Rejection('backpressure');
    this.child.stdin.write(line);
  }
  async initialize(experimental=false){
    const r=await this.call('initialize',{clientInfo:{name:'rovewire',title:'Rovewire',version:'0.0.1'},capabilities:experimental?{experimentalApi:true}:null});
    if(typeof r?.userAgent!=='string'||!r.userAgent.trim()||r.codexHome!==(this.i.wsl?.toLinux(this.i.home)??this.i.home))throw new Rejection('incompatible_kernel');
    this.send({method:'initialized'});
    if(!this.i.sharedEndpoint)observers.get(this.i)?.('initialized');
    return this;
  }
  call(method:string,params:Native):Promise<Native>{
    const control=method==='turn/interrupt';
    if(this.pending.size>=(control?32:28)||outstanding>=(control?128:124))throw new Rejection('backpressure');
    const id=++this.id;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>finish(false,{timedOut:true}),isHistoryRead(method)?90000:30000);
      const finish=(ok:boolean,data:Native)=>{
        clearTimeout(timer);
        if(!this.pending.delete(id))return;
        outstanding--;
        if(ok&&this.i.wsl)try{
          const {fromLinux}=this.i.wsl;
          const thread=(row:Native)=>{if(typeof row?.cwd==='string')row.cwd=fromLinux(row.cwd)};
          const project=(row:Native)=>{for(const root of row?.roots??[])root.path=fromLinux(root.path)};
          if(method.startsWith('thread/'))thread(data.thread);
          if(method==='thread/list')for(const row of data.data)thread(row);
          if(method==='project/list')for(const row of data.data)project(row);
          if(method==='project/create')project(data.project);
        }catch{reject(new Rejection('invalid_request'));return}
        if(ok)resolve(data);
        else reject(new Rejection(rpcFailure(method,params,data)));
      };
      outstanding++;this.pending.set(id,finish);
      try{
        const wsl=this.i.wsl;
        if(wsl){
          if(typeof params.cwd==='string')params={...params,cwd:wsl.toLinux(params.cwd)};
          if(method==='project/create')params={...params,roots:params.roots.map((r:Native)=>({...r,path:wsl.toLinux(r.path)}))};
        }
      }catch{finish(false,{code:-32602});return}
      try{this.send({id,method,params})}catch{finish(false,{})}
    });
  }
  reply(id:number|string,result:Native,failed=false){this.send(failed?{id,error:result}:{id,result})}
  private signalChild(signal:'SIGTERM'|'SIGKILL'){
    if(this.gone||this.child.exitCode!==null||this.child.signalCode!==null)return;
    // A failed signal still leaves the writer reserved until exit.
    try{this.child.kill(signal)}catch{}
  }
  close(){
    return this.closing??=drainChannel(this).then(exited=>{
      if(!exited)throw new Rejection('release_pending');
    });
  }
  drain(force=false){
    if(this.gone)return;
    if(!force||this.i.sharedEndpoint){this.child.stdin.end();return}
    if(this.forceTimer||this.child.exitCode!==null||this.child.signalCode!==null)return;
    // Only the owned stdio child may be signalled. Leave the second half
    // of Writer.release's two-second force window for its close event.
    this.forceTimer=setTimeout(()=>this.signalChild('SIGKILL'),1000);
    this.forceTimer.unref();
    this.signalChild('SIGTERM');
  }
}
