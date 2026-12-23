import {alias,record,gap,toolArguments} from '@rovewire-labs/common/session-exchange';
import type {Native} from './rpc.js';
import {tail} from '@rovewire-labs/common/live-window';
export function tool(item:Native,end:boolean){
  const name=item.tool??item.name??item.type;
  const args=toolArguments(item.command??item.arguments??item.input,true);
  const result=toolArguments(item.aggregatedOutput??item.output,true);
  return {call_id:item.id,name,phase:end?'end':'start',
    status:!end?'running':item.status==='failed'||item.exitCode?'failed':item.status==='declined'?'cancelled':'completed',
    arguments_state:args.arguments_state,...(args.arguments_state==='available'?{arguments:JSON.stringify(args.arguments)}:{}),
    ...(result.arguments_state==='available'?{output:tail(String(result.arguments),32768)}:{}),
    ...(Number.isSafeInteger(item.durationMs)?{duration_ms:String(item.durationMs)}:{}),
    ...(Number.isSafeInteger(item.exitCode)?{exit_code:item.exitCode}:{})};
}
export function project(item:Native,turn:string){
  const key=alias(turn,item.id),id=String(item.id??key);
  const base={order:'0',revision:'1',truncated:false,availability:'available'};
  if(['agentMessage','userMessage','reasoning','plan'].includes(item.type)){
    const parts=item.type==='userMessage'?item.content.map((c:Native)=>c.type==='text'?c.text:null):
      item.type==='reasoning'?[...(item.summary??[]),...(item.content??[])]:[item.text];
    if(!parts.length)parts.push(null);
    const blocks=parts.map((text:unknown,i:number)=>({...base,block_id:i?alias(id,i):id,order:String(i),
      kind:item.type==='reasoning'?'reasoning':'text',...(typeof text==='string'?{text}:{availability:'restricted'})}));
    return [record(key,'message.committed',id,{message_id:id,role:item.type==='userMessage'?'user':'assistant',blocks})];
  }
  if(['commandExecution','fileChange','mcpToolCall','dynamicToolCall','webSearch','collabAgentToolCall'].includes(item.type))
    return [record(key,'tool.execution',id,{...base,block_id:id,kind:'tool_execution',tool:tool(item,true)})];
  return [gap(key,'/items')];
}
