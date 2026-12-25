import { once } from 'node:events';
import { serve } from '@rovewire-labs/common/server';
import { connect as acp } from './acp.mjs';
import { connect as zcode } from './zcode.mjs';
import { Host } from './host.mjs';
import { qualify } from './installation.mjs';

// Only the private, verified launch contract selects an executable. Session
// content, provider responses and HTTP clients cannot supply launch arguments.
export async function startSessionHost(c, {home, token, table, verify, adapterVersion}) {
  const agent = c.agent_id;
  const state = c.state_dir;
  verify();
  const native = await qualify({ agent, installation:c.installation, home, state });
  function recheck(scope) {
    verify(scope);
    native.verify();
  }
  recheck();
  const host = new Host({
    ...native, agent, state, installationId:c.installation_id, host:c.host_ref,
    adapterVersion, workspaces:table(c.workspaces), verify:recheck,
  }, agent === 'zcode' ? zcode : acp);
  const server = serve({
    exchange(...args) {
      recheck(args[1]);
      return host.exchange(...args);
    },
    close:() => host.close(),
  }, token, c.listen.port, true);
  try {
    await once(server, 'listening');
  } catch (err) {
    await server.shutdown();
    throw err;
  }
  return {
    version:native.version, port:server.address().port,
    busy:() => host.busy,
    inventory:() => { recheck(); return host.inventory(); },
    update:grants => { native.verify(); return host.update(table(grants)); },
    stop:() => server.shutdown(),
  };
}
