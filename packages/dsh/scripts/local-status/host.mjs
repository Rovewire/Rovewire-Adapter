import { writeFile } from 'node:fs/promises';
import * as adapter from '../../dist/dsh-host.js';

export const inject = [...adapter.inject, 'webServer', 'llm'];

export async function apply(ctx) {
  const root = process.env.ROVEWIRE_LOCAL_ROOT;
  if (!root || ctx.webServer.host !== '127.0.0.1') {
    throw new Error('Local profile required');
  }
  const paths = JSON.parse(process.env.ROVEWIRE_LOCAL_WORKSPACES || 'null') ?? [root + '/workspace'];
  const entries = await mountWorkspaces(ctx.workspaceRegistry, paths, process.env.ROVEWIRE_DSH_IMPORT === '1');
  const workspace = entries.values().next().value;
  await writeFile(root + '/dsh-mounts.json', JSON.stringify([...entries.values()]));
  await writeFile(root + '/workspace-id', workspace.id);
  const provider = 'rw-local';
  await adapter.apply(ctx, {
    port: 17862, tokenFile: root + '/dsh-auth',
    registerDisable(disable) {
      process.on('message', msg => {
        if (msg?.action !== 'disable') return;
        disable();
        process.send?.({ action: 'disabled' });
      });
    },
    async localCatalog() {
      const models = await ctx.llm.listModels(provider);
      return {
        groups: [{ id: provider, models: models.map(({ id, name }) => ({ id, name: name ?? id })) }],
        failures: [],
        routableProviders: [provider],
      };
    },
  });
}

export async function mountWorkspaces(registry, paths, importAll) {
  const entries = new Map();
  for (const path of paths) {
    const current = registry.list().find(item => item.path === path);
    const entry = current ?? await registry.create(path, path === paths[0] ? 'Rovewire' : path.split('/').pop());
    entries.set(entry.id, {id:entry.id,path});
  }
  if (importAll) {
    for (const {id,path} of registry.list()) entries.set(id,{id,path});
  }
  return entries;
}
