import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';

// Run an acceptance command against a local Anthropic Messages stream.
// The fixture checks resumed context in memory and never records request bodies.
const secret = randomBytes(32).toString('hex');
let streamed = 0;
let resumed = false;
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url.split('?')[0] !== '/v1/messages') {
    res.writeHead(404).end();
    return;
  }
  if (req.headers['x-api-key'] !== secret && req.headers.authorization !== 'Bearer '+secret) {
    res.writeHead(401).end();
    return;
  }
  try {
    let data = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      data += chunk;
      if (data.length > 16*1024*1024) throw Error();
    }
    const { model, messages, tools, stream } = JSON.parse(data);
    if (!stream || !tools?.length || messages.at(-1)?.role !== 'user') throw Error();
    const prior = messages.slice(0,-1);
    resumed ||= prior.some(x => x.role === 'assistant') && prior.some(x => x.role === 'user');
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    const send = e => res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n');
    send({ type:'message_start', message:{ id:'msg_check_'+(++streamed), type:'message', role:'assistant',
      content:[],model,stop_reason:null,stop_sequence:null,usage:{ input_tokens:12, output_tokens:0 } } });
    send({ type:'content_block_start',index:0,content_block:{ type:'text',text:'' } });
    for (const text of ['RW_', 'OK']) {
      send({ type:'content_block_delta',index:0,delta:{ type:'text_delta',text } });
    }
    send({ type:'content_block_stop',index:0 });
    send({ type:'message_delta',delta:{ stop_reason:'end_turn',stop_sequence:null },usage:{ output_tokens:3 } });
    send({ type:'message_stop' });
    res.end();
  } catch { res.writeHead(400).end(); }
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
try {
  const env = { ...process.env, ROVEWIRE_CLAUDE_API_KEY_MODE:'1', ANTHROPIC_API_KEY:secret,
    ANTHROPIC_BASE_URL:'http://127.0.0.1:'+server.address().port, ANTHROPIC_MODEL:'claude-sonnet-4-6',
    HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1', NO_PROXY:'127.0.0.1' };
  delete env.ANTHROPIC_AUTH_TOKEN;
  const child = spawn(process.execPath, process.argv.slice(2), { env, stdio:'inherit', windowsHide:true });
  const [code] = await once(child,'close');
  console.log(JSON.stringify({provider:'loopback',streamed,resumed}));
  if (code !== 0 || !resumed || !streamed) process.exitCode=1;
} finally {
  server.close();
  server.closeAllConnections();
}
