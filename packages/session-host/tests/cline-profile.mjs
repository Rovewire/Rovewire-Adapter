import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export async function clineProfile({ settings, provider }) {
  const { args, env, home } = settings;
  const { model, openAIBaseURL } = provider;
  if (!isAbsolute(home) || env === process.env || env.HOME !== home || env.USERPROFILE !== home ||
      !/^http:\/\/127\.0\.0\.1:\d+$/.test(provider.baseURL) || openAIBaseURL !== provider.baseURL + '/v1') {
    throw Error('Cline requires an isolated home and a loopback provider');
  }

  // Cline 3.0.77 resolves ACP model IDs against its catalog, even with CLINE_MODEL set.
  // Create a fresh registry so an existing profile can never supply credentials.
  const config = join(home, '.cline');
  const directory = join(config, 'data', 'settings');
  await mkdir(config, { mode:0o700 });
  await mkdir(directory, { recursive:true, mode:0o700 });
  const capabilities = ['tools', 'streaming', 'reasoning', 'images'];
  const catalog = {
    version:1,
    providers:{
      test:{
        provider:{
          name:'Loopback', baseUrl:openAIBaseURL, defaultModelId:model,
          protocol:'openai-chat', client:'openai-compatible',
        },
        models:{
          [model]:{ name:'Primary', capabilities, contextWindow:131072 },
          'rovewire-other':{ name:'Other', capabilities, contextWindow:131072 },
        },
      },
    },
  };
  await writeFile(join(directory, 'models.json'), JSON.stringify(catalog), { flag:'wx', mode:0o600 });

  // ACP checks for a nonempty key before session creation, even for a local provider.
  Object.assign(env, {
    CLINE_DIR:config, CLINE_PROVIDER:'test', CLINE_MODEL:model, CLINE_API_KEY:'unused',
    CLINE_SESSION_BACKEND_MODE:'local', CLINE_NO_AUTO_UPDATE:'1', CLINE_LOG_ENABLED:'0',
  });
  args.push('--acp');
}
