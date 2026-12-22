import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validLaunchContract, validHostUpdateGrantsRequest, validHostUpdateGrantsReply,
  type LaunchContractV1 } from '@rovewire-labs/common/launch-contract';
import * as common from '@rovewire-labs/common';

const host = { host_ref: 'local:codex', generation: 1 };
const launch: LaunchContractV1 = {
  ...host, schema_version: 1, agent_id: 'codex', installation_id: 'install-1', runtime_env: 'native',
  installation: { kind: 'native', entry_path: 'C:\\Program Files\\Codex\\codex.exe' },
  state_dir: 'C:/data/state', token_file: 'C:/data/token',
  listen: { host: '127.0.0.1', port: 0 }, workspaces: [],
};
const grant = { workspace_id: 'one', path: '/work/tree', read: ['peer'], write: [], create: [] };
const reply = { ...host, op: 'host.update_grants', grants_revision: 1 };
const request = { ...reply, expected_grants_revision: 0, workspaces: [grant] };

test('zero workspaces, ephemeral port, local control channels and explicit grants', () => {
  assert.equal(common.validLaunchContract, validLaunchContract);
  assert.ok(validLaunchContract(launch));
  for (const control_pipe of ['\\\\.\\pipe\\Rovewire.Host.abc', '/run/user/control.sock']) {
    assert.ok(validLaunchContract({ ...launch, control_pipe, workspaces: [grant] }));
  }
});

test('closed envelopes reject missing and unknown fields', () => {
  for (const [message, valid] of [[launch, validLaunchContract], [request, validHostUpdateGrantsRequest],
    [reply, validHostUpdateGrantsReply]] as const) {
    assert.ok(valid(message));
    assert.ok(!valid({ ...message, unknown: 1 }));
    for (const key of Object.keys(message)) {
      const copy: Record<string, unknown> = { ...message };
      delete copy[key];
      assert.ok(!valid(copy), key);
    }
  }
});

test('reject unsafe paths, listeners, identities and grants', () => {
  const paths = ['../bin', 'C:relative', 'C:\\x\\..\\bin', '/a/../b', '//server/x',
    '\\\\server\\share', 'C:/path:stream', 'C:/NUL.txt', '/a\0b', 'file:///cli'];
  for (const path of paths) {
    for (const patch of [{ state_dir: path }, { token_file: path }, { control_pipe: path },
      { installation: { ...launch.installation, entry_path: path } },
      { installation: { ...launch.installation, package_root: path } }, { workspaces: [{ ...grant, path }] }]) {
      assert.ok(!validLaunchContract({ ...launch, ...patch }), JSON.stringify(patch));
    }
  }
  for (const patch of [{ generation: -1 }, { installation_id: '' }, { agent_id: 'other' },
    { runtime_env: 'wsl' }, { installation: { ...launch.installation, command: 'run' } },
    { workspaces: [grant, grant] }, { workspaces: [{ ...grant, read: [42] }] },
    { workspaces: [{ ...grant, unsafe: true }] }, { workspaces: null }]) {
    assert.ok(!validLaunchContract({ ...launch, ...patch }));
  }
  for (const patch of [{ host: '0.0.0.0' }, { host: 'localhost' }, { extra: true },
    { port: 65536 }, { port: -1 }, { port: 1.5 }]) {
    assert.ok(!validLaunchContract({ ...launch, listen: { ...launch.listen, ...patch } }));
  }
});

test('full replacement and revocation require the next safe revision', () => {
  assert.ok(validHostUpdateGrantsRequest({ ...request, workspaces: [] }));
  for (const patch of [{ op: 'other' }, { expected_grants_revision: 1 }, { grants_revision: 3 },
    { generation: NaN }, { host_ref: '' }, { workspaces: [{}] }]) {
    assert.ok(!validHostUpdateGrantsRequest({ ...request, ...patch }));
  }
  assert.ok(!validHostUpdateGrantsReply({ ...reply, grants_revision: 2 ** 53 }));
  assert.ok(!validHostUpdateGrantsReply(request));
});

test('WSL share is workspace-only, other UNC and traversal stay denied',()=>{
  const path='\\\\wsl.localhost\\Ubuntu\\home\\developer\\project';
  assert.ok(validLaunchContract({...launch,workspaces:[{...grant,path}]}));
  assert.ok(!validLaunchContract({...launch,state_dir:path}));
  for(const bad of [path.replace('localhost','invalid'),path+'\\..',path+'\\NUL',path+'\\a:b'])
    assert.ok(!validHostUpdateGrantsRequest({...request,workspaces:[{...grant,path:bad}]}));
});
