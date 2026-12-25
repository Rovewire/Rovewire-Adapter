import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { GatewayTransport } from '@rovewire-labs/common/gateway-transport';
import { encodeGatewayFrame, FrameDecoder } from '@rovewire-labs/common/gateway-wire';
import { adapterFiles, inspectAdapter } from '../../../scripts/adapter-archive.mjs';
import { extract, pack, sha256 } from '../../../scripts/archive.mjs';
import { readAdapter } from '../../../scripts/validate-contracts.mjs';

const limit = 1024 * 1024;

export function requiredPath(name) {
  const path = process.env[name];
  assert.ok(path && isAbsolute(path), 'Set ' + name + ' to an absolute path');
  return path;
}

function unpack(t, root, metadata) {
  // Exercise exactly the ZIP layout, even when testing locally before publication.
  const key = process.env.ROVEWIRE_AGENT_ZIP ? 'ROVEWIRE_AGENT_ZIP' : 'ROVEWIRE_KIMI_ZIP';
  const zip = process.env[key];
  const bytes = zip ? readFileSync(requiredPath(key)) : pack(adapterFiles(metadata));
  const directory = join(root, 'adapter');
  extract(inspectAdapter(bytes, metadata), directory);
  t.diagnostic((zip ? 'Supplied' : 'Locally packed') + ' adapter ZIP SHA-256 ' + sha256(bytes));
  return join(directory, metadata.entry);
}

async function* ownerFrames(stdout) {
  const decoder = new FrameDecoder(limit);
  for await (const chunk of stdout) {
    for (const frame of decoder.push(chunk)) yield JSON.parse(frame);
  }
  decoder.finish();
}

// Only lifecycle messages go over the owner's private pipe. Every operation on
// a session travels through an independently authenticated production bridge.
async function startOwner(binary, config, cwd, env) {
  const child = spawn(binary, [config, '--owned'], {
    cwd, env, windowsHide:true, stdio:['pipe', 'pipe', 'ignore'],
  });
  child.stdin.on('error', error => child.stdout.destroy(error));
  await once(child, 'spawn');
  const exited = once(child, 'close');
  const frames = ownerFrames(child.stdout);
  async function receive(op) {
    const timer = setTimeout(() => child.stdout.destroy(new Error(op + ' timed out')), 45_000);
    try {
      const { value, done } = await frames.next();
      assert.ok(!done, 'Gateway closed the owner pipe during ' + op);
      return value;
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ready:() => receive('startup'),
    async command(request) {
      const control_id = randomUUID();
      child.stdin.write(encodeGatewayFrame(JSON.stringify({ ...request, control_id }), limit));
      const result = await receive(request.op);
      assert.equal(result.control_id, control_id);
      assert.equal(result.error, undefined, request.op + ' failed with ' + result.error);
      return result;
    },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 35_000);
      try {
        assert.deepEqual(await exited, [0, null], 'Gateway did not shut down cleanly');
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function withManagedGateway(t, { root, entry, profile, agent = 'kimi-code', startEmpty = false,
  installation = { kind:'npm', entry_path:entry, package_root:dirname(dirname(entry)) } }, exercise) {
  const binary = requiredPath('ROVEWIRE_GATEWAY_BIN');
  const metadata = readAdapter(agent);
  const adapter = unpack(t, root, metadata);
  const data = join(root, 'gateway');
  mkdirSync(data, { mode:0o700 });
  const config = join(data, 'gateway.json');
  const bridge = ['bridge', '--config', config];
  const env = {
    HOME:profile.home, USERPROFILE:profile.home, ROVEWIRE_GATEWAY_DATA_DIR:data,
    ...(process.platform === 'win32' && {
      SystemRoot:profile.env.SystemRoot, ComSpec:profile.env.ComSpec,
      LOCALAPPDATA:profile.env.LOCALAPPDATA, APPDATA:profile.env.APPDATA,
      PATH:profile.env.PATH, TEMP:profile.env.TEMP, TMP:profile.env.TMP,
    }),
    TOKIO_WORKER_THREADS:'2',
  };
  const peer = execFileSync(binary, [...bridge, '--print-identity'], {
    cwd:data, env, encoding:'utf8', windowsHide:true, timeout:15_000,
  }).trim();
  assert.match(peer, /^[a-f0-9]{64}$/);
  writeFileSync(config, JSON.stringify({
    allowed_peers:[peer], bind_addr:'127.0.0.1:0', relay:false, database:join(data, 'core.db'),
  }), { flag:'wx', mode:0o600 });
  const token_file = join(profile.state, 'access');
  writeFileSync(token_file, randomBytes(32).toString('hex'), { flag:'wx', mode:0o600 });
  const agent_id = metadata.agent_id;
  const grant = { workspace_id:'ws', path:profile.cwd, read:[peer], write:[peer], create:[peer] };
  // GatewayTransport overlays its options on process.env. Explicitly unset
  // inherited entries so even the bridge has no user settings or credentials.
  const unset = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]));
  const transport = new GatewayTransport({
    gatewayCommand:binary, gatewayArgs:[...bridge, '--attach-only'], cwd:data,
    env:{ ...unset, ...env }, identity:peer, requestTimeoutMs:45_000, connectTimeoutMs:20_000,
  });
  const owner = await startOwner(binary, config, data, { ...profile.env, ...env });
  try {
    const address = await owner.ready();
    const link = await transport.connect({ signal:t.signal });
    assert.equal(link.address, address.id);
    let workspaces = startEmpty ? [] : [grant];
    const register = () => owner.command({
      op:'host.register', agent_id, node:process.execPath, adapter,
      launch:{
        schema_version:1, runtime_env:'native', agent_id, installation_id:agent + '-paired', installation,
        state_dir:profile.state, token_file, listen:{ host:'127.0.0.1', port:0 }, workspaces,
      },
    });
    let slot = await register();
    assert.equal(slot.state, 'connected');
    assert.equal(slot.chat_ready, !startEmpty);
    assert.ok(slot.host_ref.startsWith(agent + ':managed-'));
    const control = (op, fields = {}) => owner.command({ op, agent_id,
      host_ref:slot.host_ref, generation:slot.generation, ...fields });
    async function call(op, target = {}, body = {}, if_match, request_id = randomUUID()) {
      try {
        const opening = ['session.create','session.bind','session.resume','session.fork_latest',
          'session.rename','model.select','reasoning.select','permission.select','mode.select',
          'message.submit','command.invoke','context.compact',
          'sync.snapshot','sync.pull','state.read','history.page'].includes(op);
        const reply = await transport.hostExchange({ op, target, body, request_id, if_match },
          {signal:t.signal,...(opening && {timeoutMs:115_000})});
        return reply.result;
      } catch (error) {
        // Keep the R3 code for rejection assertions. Never dump a native payload.
        const code = error.code ?? 'transport_failure';
        throw Object.assign(new Error(op + ' failed with ' + code), { code });
      }
    }
    let revision = slot.grants_revision;
    async function authorize(write, remove = false, other) {
      const next = remove ? [] : [write ? grant : { ...grant, write:[], create:[] },
        ...(other ? [{...grant, workspace_id:'extra', path:other}] : [])];
      const updated = await control('host.update_grants', {
        expected_grants_revision:revision, grants_revision:revision + 1, workspaces:next,
      });
      workspaces = next;
      assert.equal(updated.chat_ready,write);
      assert.equal(updated.grants_revision,++revision);
    }
    async function restart() {
      const previous = slot;
      assert.equal((await control('host.unregister')).state, 'stopped');
      slot = await register();
      assert.equal(slot.state, 'connected');
      assert.notEqual(slot.host_ref, previous.host_ref);
      assert.ok(slot.generation > previous.generation);
      assert.equal(slot.version, previous.version);
      revision = slot.grants_revision;
      return slot.host_ref;
    }
    await exercise({
      call, restart, get host_ref() { return slot.host_ref; }, version:slot.version, adapterVersion:metadata.version,
      inventory:() => control('host.inventory'),
      readOnly:() => authorize(false), writable:other => authorize(true,false,other), revoke:() => authorize(false,true),
    });
    assert.equal((await control('host.unregister')).state, 'stopped');
  } finally {
    try { await transport.close(); }
    finally { await owner.close(); }
  }
}
