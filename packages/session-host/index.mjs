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
    // A UNC lookup can be expensive. Share the entry observation only
    // within this synchronous check. Each layer keeps its own identity rules.
    let entry;
    const checked = verify(scope, value => { entry = value; });
    native.verify(entry);
    return checked;
  }
  recheck();
  const host = new Host({
    ...native, agent, state, installationId:c.installation_id, host:c.host_ref,
    adapterVersion, workspaces:table(c.workspaces), verify:recheck,
  }, agent === 'zcode' ? zcode : acp);
  const server = serve(host, token, c.listen.port, true);
  try {
    await once(server, 'listening');
  } catch (err) {
    await server.shutdown();
    throw err;
  }
  return {
    version:native.version, port:server.address().port,
    busy:() => host.busy,
    inventory:() => host.inventory(),
    abortInventory:() => host.abortInventory(),
    update:grants => { native.verify(); return host.update(table(grants)); },
    stop:() => server.shutdown(),
  };
}
