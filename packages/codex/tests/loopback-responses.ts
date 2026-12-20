import type { ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

// A deterministic test provider. Match the last user input only. Earlier
// instructions are still present in the conversation when a queued turn starts.
export function replyFor(input:unknown) {
  const content = Array.isArray(input) ? input.slice().reverse().find(item => item?.role === 'user')?.content : input;
  const prompt = typeof content === 'string' ? content :
    Array.isArray(content) ? content.map(part => part?.text ?? '').join('') : '';
  if (prompt.includes('下一轮') || prompt.includes('gateway-queued')) return '现在是下一轮。排队消息已送达，上一轮已经结束。';
  if (prompt.includes('插话') || prompt.includes('gateway-steer')) return '我在当前轮收到了插话，已按你的要求改用中文。';
  if (prompt.includes('等待')) return '已收到等待请求，本轮继续处理。';
  if (prompt.includes('重开')) return '重开后我收到了你的消息，我们还在同一条对话里。';
  return '你好，我是本地模拟提供商。这条消息是即时返回的中文正文。';
}

export function respond(response:ServerResponse, text:string) {
  response.writeHead(200, {'Content-Type':'text/event-stream; charset=utf-8'});
  const emit = (type:string, value:object) => response.write('event: '+type+'\ndata: '+JSON.stringify({type,...value})+'\n\n');
  const id = 'resp_'+randomUUID();
  const item = {id:'msg_'+randomUUID(),type:'message',role:'assistant',status:'completed',
    content:[{type:'output_text',text,annotations:[]}]};
  emit('response.created',{response:{id,object:'response',status:'in_progress',output:[]}});
  emit('response.output_item.added',{item:{...item,status:'in_progress',content:[]},output_index:0});
  for (const delta of text.match(/[^。]+。?/gu) ?? [text]) {
    emit('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta});
  }
  emit('response.output_item.done',{item,output_index:0});
  emit('response.completed',{response:{id,object:'response',status:'completed',output:[item],
    usage:{input_tokens:2,output_tokens:2,total_tokens:4}}});
  response.end();
}
