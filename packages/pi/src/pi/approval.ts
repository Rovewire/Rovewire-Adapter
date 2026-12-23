// Loaded explicitly by the managed Pi RPC child. The parent verifies the guard
// through the command directory before allowing the first prompt.
type Context = {ui:{confirm(title:string, message:string, options:{timeout:number}):Promise<boolean>}};
type Call = {toolName:string; input:Record<string,unknown>};
type Extension = {
  on(event:'tool_call', handler:(call:Call, context:Context)=>Promise<{block:true;reason:string}|undefined>):void;
  registerCommand(name:string, options:{handler:()=>Promise<void>}):void;
  registerProvider(name:string, config:object):void;
};
const reads = new Set(['read','ls','grep','find']);
const writes = new Set(['edit','write','bash','powershell']);

export default function activate(pi:Extension) {
  const tools = (process.env.PI_ROVEWIRE_TOOLS ?? '').split(',').filter(name=>reads.has(name)||writes.has(name));
  const apiKey = process.env.ROVEWIRE_PI_API_KEY;
  delete process.env.ROVEWIRE_PI_API_KEY;
  if (apiKey) {
    const id = process.env.ROVEWIRE_PI_MODEL;
    const baseUrl = process.env.ROVEWIRE_PI_BASE_URL;
    if (!id || !baseUrl || new URL(baseUrl).protocol !== 'https:') throw Error('invalid_provider');
    pi.registerProvider('rovewire-runtime',{baseUrl,apiKey,api:'openai-completions',
      models:[{id,name:id,reasoning:false,input:['text'],contextWindow:65536,maxTokens:8192,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
  }
  pi.on('tool_call',async ({toolName,input},ctx)=>{
    if (reads.has(toolName)) return;
    try {
      const description = JSON.stringify(input);
      if (!/(?:bearer\s+|sk-[a-z0-9_-]{16,}|api[_-]?key[" ]*[:=])/i.test(description) &&
          writes.has(toolName) && tools.includes(toolName) && Buffer.byteLength(description) <= 16384 &&
          await ctx.ui.confirm('Rovewire: '+toolName,description,{timeout:60000}) === true) return;
    } catch { /* No decision authorizes execution on a broken channel. */ }
    return {block:true, reason:'Tool execution was not approved'};
  });
  pi.registerCommand('rovewire-approval-ready',{handler:async()=>{}});
}
