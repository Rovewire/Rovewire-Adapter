import { writeFile } from 'node:fs/promises';
import * as adapter from '../../dist/dsh-host.js';

export const inject = [...adapter.inject, 'webServer', 'llm'];

export async function apply(ctx) {
  const root = process.env.ROVEWIRE_LOCAL_ROOT;
  if (!root || ctx.webServer.host !== '127.0.0.1') {
    throw new Error('Local profile required');
  }
  const workspace = await ctx.workspaceRegistry.create(root + '/workspace', 'Rovewire');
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
