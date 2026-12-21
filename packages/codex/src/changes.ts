import {alias,Rejection,type LocalExchange} from '@rovewire-labs/common/session-exchange';
import type {Native} from './rpc.js';
import {slice} from './catalog.js';
export class Changes{
  private turn='';
  private diff:string|undefined;
  private files=new Map<string,Native>();
  capture(turn:string,changes?:Native[],diff?:string){
    if(turn!==this.turn){this.turn=turn;this.files.clear();this.diff=undefined}
    if(diff!==undefined)this.diff=Buffer.byteLength(diff)<=1048576?diff:undefined;
    for(const v of changes??[]){
      const file_id=alias(turn,v.path);
      if(this.files.size<256)this.files.set(file_id,{file_id,path:v.path,kind:v.kind?.type??'unknown',
        diff:typeof v.diff==='string'&&Buffer.byteLength(v.diff)<=32768?v.diff:undefined});
    }
  }
  read(x:LocalExchange){
    const turn_id=String(x.body.turn_id),change_id=alias(turn_id,'changes');
    const same=turn_id===this.turn;
    const base={turn_id,change_id,revision:alias(this.diff,[...this.files]),lifetime:'session'};
    if(x.op==='changes.summary')return {...base,availability:same?'available':'unavailable',
      ...slice(x,same?[...this.files.values()].map(({diff,...f})=>f):[],'files')};
    if(change_id!==x.body.change_id)throw new Rejection('stale_revision');
    const value=x.body.file_id?this.files.get(String(x.body.file_id))?.diff:this.diff;
    if(!same||value===undefined)return {...base,availability:'unavailable',truncated:false};
    const bytes=Buffer.from(value),offset=Number(x.body.offset??0);
    let end=Math.min(bytes.length,offset+Number(x.body.max_bytes??262144));
    while(end>offset&&(bytes[end]!&192)===128)end--;
    if(offset>bytes.length||(bytes[offset]!&192)===128||end===offset&&offset<bytes.length)throw new Rejection('invalid_request');
    return {...base,availability:'available',diff:bytes.subarray(offset,end).toString(),truncated:end<bytes.length,
      ...(end<bytes.length?{next_offset:String(end)}:{})};
  }
}
