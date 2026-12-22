import {Rpc,type Native} from './rpc.js';
import {methods} from './compatibility.js';
import type {Installation} from './process.js';
import {Rejection} from '@rovewire-labs/common/session-exchange';

export class Reader{
  private flight:Promise<Rpc>|undefined;
  constructor(private readonly install:Installation){}
  private async open(){
    const rpc=new Rpc(this.install,(_m,_p,id)=>{if(id!==undefined)rpc.drain()});
    void rpc.exited.then(()=>{this.flight=undefined});
    try{return await rpc.initialize(true)}catch(e){rpc.drain();throw e}
  }
  async call(method:string,params:Native={}){
    if(!methods.includes(method)&&method!=='thread/queue/list'&&method!=='project/list')throw new Rejection('grant_denied');
    this.install.verify();
    const rpc=await(this.flight??=this.open());
    return rpc.call(method,params);
  }
  async close(){
    const rpc=await this.flight?.catch(()=>undefined);
    if(rpc){rpc.drain();await rpc.exited}
  }
}
