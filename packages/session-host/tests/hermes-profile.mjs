import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

function writeConfig(file, data) {
  // JSON is valid YAML and keeps model identifiers quoted.
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag:'wx', mode:0o600 });
}

// PM-managed environments create leases inside the selected generation.
// A private HERMES_HOME alone cannot isolate those writes. Use an isolated
// checkout and virtual environment for acceptance, never a writable junction.
function checkRuntime(command) {
  const parent = dirname(dirname(realpathSync.native(command)));
  // The managed bin directory can be beside the checkout or inside it.
  // A checkout may also have its own venv/Scripts or .hermes/bin launcher.
  const checkout = [join(parent, 'hermes-agent'), parent, dirname(parent)].find(dir =>
    /^hermes-agent$/i.test(basename(dir)) &&
    lstatSync(join(dir, 'hermes_cli', 'main.py'), { throwIfNoEntry:false })?.isFile());
  if (!checkout) return;
  const repo = realpathSync.native(checkout);
  // hermes_cli.main also loads a developer checkout's dotenv, even with a
  // private HERMES_HOME. Refuse that installation without opening the file.
  if (lstatSync(join(repo, '.env'), { throwIfNoEntry:false })) {
    throw Error('Hermes acceptance needs a checkout without a developer .env');
  }

  const key = createHash('sha256').update(repo).digest('hex').slice(0, 16);
  const facts = join(dirname(repo), 'installs', key, 'facts.json');
  if (lstatSync(facts, {throwIfNoEntry:false}) && basename(parent) !== 'venv')
    throw Error('Use an isolated Hermes virtual environment for acceptance');
}

export async function hermesProfile({ settings, provider, compactTest }) {
  const { baseURL, openAIBaseURL, model, apiKey } = provider;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL) || openAIBaseURL !== baseURL + '/v1' || !apiKey || !model) {
    throw Error('Hermes acceptance requires the local loopback provider');
  }
  const home = join(settings.home, '.hermes');
  mkdirSync(home, { mode:0o700 });
  checkRuntime(settings.command);
  const key = 'HERMES_CUSTOM_ROVEWIRE_API_KEY';
  writeConfig(join(home, 'config.yaml'), {
    model:{ provider:'custom:rovewire', default:model },
    ...(compactTest && {compression:{protect_first_n:1, protect_last_n:2}}),
    providers:{
      rovewire:{
        base_url:openAIBaseURL, key_env:key, api_mode:'chat_completions',
        default_model:model, models:[model, 'rovewire-other'], context_length:131072, discover_models:false,
      },
    },
    // Background generations must not consume the scripted conversation.
    auxiliary:{ title_generation:{ model_upgrade_enabled:false }, background_review:{ enabled:false } },
    // The ACP viewer can leave its detached gateway alive for ten minutes.
    gateway:{ unmanaged_idle_exit_seconds:1 },
    model_catalog:{ enabled:false },
    updates:{ check:false },
  });
  Object.assign(settings.env, {
    HERMES_HOME:home, HERMES_REAL_HOME:settings.home, HERMES_DISABLE_LAZY_INSTALLS:'1',
    PYTHONNOUSERSITE:'1', PYTHONUTF8:'1', PYTHONDONTWRITEBYTECODE:'1', [key]:apiKey,
  });
  settings.args.push('acp');
}
