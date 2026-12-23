// Keep provider registration and the runtime handshake for older launchers.
// Pi decides which tools may run. This extension never intercepts tool calls.
type Extension = {
  registerCommand(name:string, options:{handler:()=>Promise<void>}):void;
  registerProvider(name:string, config:object):void;
};

export default function activate(pi:Extension) {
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
  pi.registerCommand('rovewire-approval-ready',{handler:async()=>{}});
}
