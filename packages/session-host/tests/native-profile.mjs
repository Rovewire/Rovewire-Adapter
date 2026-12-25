import { hermesProfile } from './hermes-profile.mjs';
import { clineProfile } from './cline-profile.mjs';
import { zcodeLoopbackConfig } from './zcode-loopback.mjs';
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

// These profiles are only used by explicit local acceptance. Do not import
// the parent's provider environment, project settings, login or home.
function fresh(path, data) {
  mkdirSync(dirname(path), { recursive:true });
  writeFileSync(path, data, {flag:'wx', mode:0o600});
}

export function readToolReply(cwd) {
  let called = false;
  return ({tools, hasToolResult}) => {
    if (called || hasToolResult || !tools.length) return {text:'RW_OK'};
    const read = tools.find(t => /^(?:read_?file|read|view)$/i.test(t.name));
    const path = Object.keys(read?.schema?.properties ?? {}).find(k => /^(file_?)?path$/i.test(k));
    if (path && read.schema.required?.every(k => k === path)) {
      called = true;
      return {tool:{name:read.name, arguments:{[path]:cwd ? join(cwd,'README.md') : 'README.md'}}};
    }
    const files = tools.find(t => t.name === 'read_files');
    if (cwd && files?.schema?.properties?.files) {
      called = true;
      return {tool:{name:files.name, arguments:{files:[{path:join(cwd,'README.md')}]}}};
    }
    const glob = tools.find(t => /^glob$/i.test(t.name));
    if (glob) {
      called = true;
      return {tool:glob.name};
    }
    const search = tools.find(t => t.name === 'tool_search');
    if (search) {
      called = true;
      return {tool:{name:search.name, arguments:search.schema?.properties?.query
        ? {query:'read_file'} : undefined}};
    }
    // Never fall back to an arbitrary tool on a real agent.
    return {text:'RW_OK'};
  };
}

export async function createProfile({agent, entry, root, provider, compactTest = false}) {
  if (!isAbsolute(entry) || !isAbsolute(root) ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(provider.baseURL)) throw Error('Local acceptance only');
  const home = join(root, 'home'), cwd = join(root, 'project');
  const env = {
    PATH:process.platform === 'win32' ? join(process.env.SystemRoot, 'System32') : '/usr/local/bin:/usr/bin:/bin',
    HOME:home, USERPROFILE:home, TMPDIR:join(root,'tmp'), TEMP:join(root,'tmp'), TMP:join(root,'tmp'),
    XDG_CONFIG_HOME:join(home,'config'), XDG_DATA_HOME:join(home,'data'), XDG_CACHE_HOME:join(home,'cache'),
    XDG_STATE_HOME:join(home,'state'), APPDATA:join(home,'AppData','Roaming'), LOCALAPPDATA:join(home,'AppData','Local'),
    ...(process.platform === 'win32' && {SystemRoot:process.env.SystemRoot, ComSpec:process.env.ComSpec}),
    TERM:'dumb', LANG:'C.UTF-8', NO_COLOR:'1', CI:'1', DO_NOT_TRACK:'1', NO_PROXY:'127.0.0.1,localhost',
    HTTP_PROXY:'http://127.0.0.1:1', HTTPS_PROXY:'http://127.0.0.1:1',
  };
  const state = process.platform === 'win32' ? join(env.LOCALAPPDATA,'Rovewire','hosts','test') : join(root, 'state');
  for (const path of [home, state, cwd, env.TMPDIR, env.APPDATA, env.LOCALAPPDATA])
    mkdirSync(path, {recursive:true, mode:0o700});
  fresh(join(cwd,'README.md'), 'Rovewire loopback read fixture.\n');
  const script = ['.js','.cjs','.mjs'].includes(extname(entry));
  const command = script ? process.execPath : entry;
  const args = script ? [entry] : [];
  const settings = {command,args,env,cwd,home,state};
  const model = provider.model;
  const other = 'rovewire-other';
  if (agent === 'kimi-code') {
    env.KIMI_API_KEY = provider.apiKey;
    env.KIMI_CODE_HOME = join(home,'.kimi-code');
    env.KIMI_CODE_TELEMETRY = '0';
    env.KIMI_CODE_REGION_MARKER = 'off';
    const tables = [model,other].map(id => [
      '[models."test/' + id + '"]', 'provider = "test"', 'model = ' + JSON.stringify(id),
      'max_context_size = 131072', 'capabilities = ["thinking","tool_use","image_in"]',
    ].join('\n')).join('\n\n');
    fresh(join(env.KIMI_CODE_HOME, 'config.toml'), [
      'default_model = "test/' + model + '"', '[providers.test]', 'type = "openai"',
      'api_key_env = "KIMI_API_KEY"', 'base_url = "' + provider.openAIBaseURL + '"', tables, '',
    ].join('\n'));
    args.push('acp');
  } else if (agent === 'opencode' || agent === 'kilo') {
    // Both agents expose effort controls through ACP only when the active
    // provider declares reasoning. Use distinct choices on the local models.
    const capabilities = {attachment:true, modalities:{input:['text','image'],output:['text']},
      reasoning:true, variants:{low:{reasoningEffort:'low'},high:{reasoningEffort:'high'}}};
    const config = {
      model:'test/' + model, enabled_providers:['test'],
      provider:{test:{npm:'@ai-sdk/openai-compatible', name:'Test',
        options:{baseURL:provider.openAIBaseURL, apiKey:'{env:' + agent.toUpperCase() + '_API_KEY}'},
        models:{[model]:{name:'Primary',...capabilities}, [other]:{name:'Other',...capabilities}}}},
      permission:{read:'ask',bash:'deny'},
    };
    const prefix = agent.toUpperCase() + '_';
    env[prefix + 'API_KEY'] = provider.apiKey;
    env[prefix + 'CONFIG'] = join(env.XDG_CONFIG_HOME, agent, agent + '.json');
    fresh(env[prefix + 'CONFIG'], JSON.stringify(config));
    for (const flag of ['MODELS_FETCH', 'AUTOUPDATE','DEFAULT_PLUGINS','LSP_DOWNLOAD','CLAUDE_CODE'])
      env[prefix + 'DISABLE_' + flag] = '1';
    args.push('acp');
  } else if (agent === 'copilot') {
    // A private provider registry exposes both native model IDs over ACP.
    // This loopback requires no key and never reads the user's Copilot home.
    env.COPILOT_PROVIDERS_CONFIG = join(home,'.copilot','providers.json');
    env.COPILOT_AUTO_UPDATE = 'false';
    env.COPILOT_MODEL = 'test/' + model;
    fresh(env.COPILOT_PROVIDERS_CONFIG, JSON.stringify({
      providers:[{name:'test', type:'openai', baseUrl:provider.openAIBaseURL, wireApi:'completions'}],
      models:[model,other].map(id => ({id, provider:'test',
        capabilities:{supports:{toolCalls:true, streaming:true, vision:true, reasoning_effort:['low','medium','high']}},
      })),
    }));
    args.push('--acp','--stdio');
  } else if (agent === 'minimax-code') {
    env.MCODE_PROVIDER_API_KEY = provider.apiKey;
    env.MINIMAX_DISABLE_TELEMETRY = '1';
    try {
      await promisify(execFile)(command, [...args, 'provider', 'add', '--name','local',
        '--base-url', provider.openAIBaseURL, '--api-format','openai-completions','--model',model,
        '--model',other,'--api-key-env','MCODE_PROVIDER_API_KEY','--context-limit','131072',
        '--output-limit','4096','--support-image','--use'], {cwd, env, windowsHide:true, timeout:60000});
    } catch {
      throw Error('MiniMax Code did not accept its local provider');
    }
    args.push('acp');
  } else if (agent === 'qoder') {
    env.QODER_CONFIG_DIR = env.QODERCN_CONFIG_DIR = join(home,'.qoder');
    args.push('--acp');
  } else if (agent === 'cursor') {
    env.CURSOR_CONFIG_DIR = join(home,'.cursor');
    args.push('acp');
  } else if (agent === 'hermes') {
    await hermesProfile({settings, provider, compactTest});
  } else if (agent === 'cline') {
    await clineProfile({settings, provider});
  } else if (agent === 'zcode') {
    env.ZCODE_DATA_BASE_DIR = home;
    env.ZCODE_STORAGE_DIR = join(home, '.zcode');
    env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = join(dirname(entry), '..','config','provider','zcode-builtin.json');
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = join(home,'.zcode','v2','provider_config.json');
    fresh(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE,
      JSON.stringify(zcodeLoopbackConfig({...provider, apiKey:'unused'}, other)));
    args.push('app-server', '--stdio');
  } else {
    throw Error('No isolated local profile for ' + basename(agent));
  }
  return settings;
}
