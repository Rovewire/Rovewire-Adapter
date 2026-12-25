import { createHash } from 'node:crypto';
import { globSync, lstatSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

function writeConfig(file, data) {
  // JSON is valid YAML and keeps model identifiers quoted.
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag:'wx', mode:0o600 });
}

function inside(directory, file) {
  const path = relative(directory, file);
  return path !== '' && !isAbsolute(path) && path.split(sep)[0] !== '..';
}

// Hermes PM keys its installed Python dependencies by the canonical checkout
// path under each data root. A fresh root would otherwise trigger a package
// sync. Share only the installed generations, keeping profile and PM state local.
function useInstalledRuntime(command, home) {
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
  const installed = join(dirname(repo), 'installs', key);
  const facts = join(installed, 'facts.json');
  // Standalone virtual environments and sealed distributions need no PM record.
  const info = lstatSync(facts, { throwIfNoEntry:false });
  if (!info) return;
  if (!info.isFile() || relative(installed, realpathSync.native(installed))) {
    throw Error('Expected local Hermes dependency metadata');
  }
  const record = JSON.parse(readFileSync(facts, 'utf8').replace(/^\uFEFF/, ''));
  const selected = record.packages?.venv?.environment;
  if (!selected) return;
  const generations = join(installed, 'environments');
  if (!isAbsolute(selected) || !inside(generations, selected) || relative(generations, realpathSync.native(generations))) {
    throw Error('Expected a local Hermes dependency directory');
  }
  const environment = realpathSync.native(selected);
  // Hermes tries to repair an incomplete recorded environment on startup.
  const packages = process.platform === 'win32' ? 'Lib/site-packages' : 'lib/python3.*/site-packages';
  if (!inside(generations, environment) ||
      !lstatSync(join(environment, 'pyvenv.cfg'), { throwIfNoEntry:false })?.isFile() ||
      !globSync(packages, { cwd:environment }).length) {
    throw Error('Hermes acceptance requires a complete installed dependency environment');
  }
  const local = join(home, 'installs', key);
  mkdirSync(local, { recursive:true, mode:0o700 });
  symlinkSync(generations, join(local, 'environments'), process.platform === 'win32' ? 'junction' : 'dir');
  writeConfig(join(local, 'facts.json'), { packages:{ venv:{ environment } } });
}

export async function hermesProfile({ settings, provider }) {
  const { baseURL, openAIBaseURL, model, apiKey } = provider;
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL) || openAIBaseURL !== baseURL + '/v1' || !apiKey || !model) {
    throw Error('Hermes acceptance requires the local loopback provider');
  }
  const home = join(settings.home, '.hermes');
  mkdirSync(home, { mode:0o700 });
  useInstalledRuntime(settings.command, home);
  const key = 'HERMES_CUSTOM_ROVEWIRE_API_KEY';
  writeConfig(join(home, 'config.yaml'), {
    model:{ provider:'custom:rovewire', default:model },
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
