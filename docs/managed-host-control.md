# Managed host control v1

## Ownership and framing

Start the Gateway with a private configuration file and `--owned` using
`OwnedGatewayProcess::spawn`. The parent retains both anonymous pipes.
The first stdout frame is the endpoint address. Use
`OwnedGatewayProcess::host_command` for subsequent request and response
pairs. This helper sends one request at a time. A pipe client with multiple
requests in flight must correlate replies by a unique `control_id`. The
Gateway echoes this field only on the owner pipe. Each frame consists of a four-byte
unsigned big-endian length and UTF-8 JSON. The owner request limit is
1 MiB. EOF requests shutdown. An oversized or malformed frame ends the
owner loop. Reserve stdout for frames.

The parent must run under the same user and keep the pipe handles private.
Only the process that launched the Gateway should hold these handles.
There is no owner command on the lifecycle listener or R3. Treat the owner
as trusted to choose executables. Verify the installed ZIP against its
catalog, restrict write access to the user's private state and keep the
installation tree read-only. Never expose this interface to a WebView or
forward arbitrary peer input to it.

## Registering an installation

Use an exact [candidate ID](../README.md) and its matching ZIP. The
[launch contract](../packages/common/src/launch-contract.ts) accepts five
compiled adapters and the ten IDs in `sessionAgents`. Registering a host
establishes the local connection. Native authentication, provider access
and available session controls can depend on the selected profile.

The owner sends `op` equal to `host.register`, an `agent_id`, the absolute
path of the selected Node runtime in `node`, the absolute path of the
extracted `launch.mjs` in `adapter`, and a `launch` object. Use these fields
in the launch object.

| Field | Meaning |
| --- | --- |
| schema_version, runtime_env | 1 and `native` |
| agent_id, installation_id | Same agent as the envelope and a stable local selection ID |
| installation | Object with `kind` (native, appx, npm or managed_package), `entry_path` and optional `package_root` |
| state_dir | Precreated private directory for this installation under the user's local Rovewire data root |
| token_file | Absolute path to an owner-only file with a fresh 32-byte random value encoded as 64 hex characters |
| listen | Object with `host` equal to `127.0.0.1` and integer `port` from 0 to 65535. Prefer 0 |
| workspaces | Complete array of grants, initially empty for an unscoped connection |

On Windows the data root is `%LOCALAPPDATA%\Rovewire`. Keep the token
under that root. Use distinct private paths per installation. Credential
roots, state and authorized projects must remain separate. Never grant
the user's home directory or an ancestor. Discovery reads metadata only.
On Windows, a user can select an installed CLI or a project folder below
a UNC share root, including a WSL distribution. The state directory and
token file remain local. Never use a history entry to discover an unknown
SMB share. A disconnected project can be dropped from the grant snapshot
without reopening that directory.

Qualification runs after selection. Revalidate resolved paths at launch
and when changing grants. Use the actual user environment for native history.

| Agent | Selected entry | Qualification boundary |
| --- | --- | --- |
| antigravity | agy.exe | Signed Windows executable for the current architecture, 1.x from 1.6.1 |
| claude-code | claude.exe | 2.x from 2.1.220, normal user configuration. Explicit API key mode requires ROVEWIRE_CLAUDE_API_KEY_MODE=1 and an API key in the inherited environment |
| dsh | @deepseek-ai/dsh/lib/bin.js | Windows x64, 0.2.2-rc.5 with Node 24.17.0 or 24.22.1 and a routable provider |
| pi | @earendil-works/pi-coding-agent/dist/index.js | Verified package identity, matching bundled CLI and session manager |
| codex | codex.exe or a verified portable executable | Verify the kernel and database families. A running desktop is not by itself a blocker for qualification, registration or catalog reads; continuation is decided per thread by its native writer lock |
| zcode | Native CLI or bundled `zcode.cjs` | Verify the selected executable or desktop bundle. Use the ZCode app-server over stdio |
| Other [session-host candidates](../packages/session-host/) | Resolved CLI executable or package entry from the agent's discovery rule | Verify the entry, package identity and platform where applicable. The selected agent must provide the Agent Client Protocol (ACP) over stdio |

For session hosts, use the resolved executable for `native` and supply
`package_root` for `npm` or `managed_package`. A command shim can help
locate an installation but must never be passed as the executable.
Keep each edition and profile tied to its own `installation_id` and state
directory. Requalify when a selected binary or package changes.

The Gateway allocates a fresh instance ID with a random suffix and passes
it to Node as the first argument after the script path. It fills in
`host_ref` and `generation` on the launch object and sends that object as
the first frame over a second pair of private pipes. This is LaunchContract
v1. The optional `control_pipe` field is reserved and unused. The adapter
validates the request and replies with `ready: true`, `instance_id`,
`installation_id`, `host_ref`, `generation`, the actual nonzero `port` and
native `version`. Pi also returns `agent_dir` and `session_dir`. The Gateway
checks identity, probes the listener and verifies the R3 host manifest
before publishing the route. Pi uses a Core executor and a separate outbox
per instance. Its Gateway implements binding, creation, synchronization,
resource transfer and request lookup over the dedicated adapter interface.

## Commands and state transitions

Every owner command carries `agent_id`. For a live slot include the last
returned `host_ref` and `generation` on every command except `host.status`,
including inventory and replacement.
Never synthesize them from an installation ID. Read status again after a
lost response. Only one slot per agent can be current.

| Operation | Behavior |
| --- | --- |
| host.status | Returns stopped for a vacant slot. A live reply contains state, host_ref, generation, installation_id, port, version, grants_revision, chat_ready and blockers |
| host.register | Validates the descriptor, drains and releases any prior slot, starts and qualifies the replacement, then publishes the route. A failed start after release leaves the slot vacant |
| host.inventory | On a connected slot, returns candidate workspace `roots` with `path` and `count` over the private owner pipe. It grants no access |
| host.drain | Removes the route before checking outstanding work. A quiet slot reports draining |
| host.resume | Republishes an intact drained slot after validation. Cannot undo a failed revocation or a completed release |
| host.update_grants | Replaces the complete workspace snapshot using the revision and routing rules below |
| host.unregister | Drains, sends a private stop request, requires process exit, disposes the supervisor and reports stopped |

For the shared session host, reading requires `read`. Continuation requires
both `read` and `write`. Creating or forking a session also requires
`create`. A native preset cannot expand these grants.

An empty grant set allows host description and empty catalog reads.
The connected status has `chat_ready: false` and blocker
`workspace_required`. Chat readiness means at least one peer holds read
and write access to the same workspace with no reported provider blocker.
Provider billing, quota and model availability are checked independently
at execution time.

Each grant has a stable `workspace_id`, an absolute `path`, and three arrays
of 64-character lowercase endpoint IDs named `read`, `write` and `create`.
Do not reuse an ID for another directory during the lifetime of the slot.
Send `expected_grants_revision` (initially 0), `grants_revision` (exactly one
greater) and `workspaces`. An empty array revokes all access.

- A connected slot can keep its current route during a purely additive update.
  In-flight requests retain their original grants. If the adapter returns
  `wait_confirmation`, the prior snapshot remains in force.
- For a revocation or recovery, the Gateway withdraws routing first and
  unmounts Pi when applicable. A failed revocation stays closed. Inspect
  `host.status` before retrying or replacing the instance.
- The adapter receives the update without `agent_id`. Its acknowledgement
  must match `op`, `host_ref`, `generation` and `grants_revision` exactly.
  The Gateway records the acknowledged revision before probing the host
  again. A failed probe can therefore leave a newer revision in
  `recovery_required`.

The private stop frame is an object with `op` equal to `stop`. The adapter
responds with `stopped: true` after shutdown. A stop acknowledgement alone
does not release the slot. A delayed child stays in releasing until reaped.
An unexpected exit observed by an owner command requires recovery.
Switching one agent leaves the other slots in place.

## Shared session host

The launcher loads `./session-host/index.mjs` and starts an authenticated
loopback listener. The installation journal survives Gateway generations.
After replacement, obtain a fresh manifest and binding for the current
`host_ref`. Keep the journal private because it holds conversation data.

1. Use `host.inventory` to discover candidate roots. Where supported, the
   adapter starts a temporary native client to list sessions without
   opening a conversation or starting a turn. Only matching granted roots
   contribute native entries to the journal. Peers see only their authorized
   catalog entries.
2. Create or bind through R3. A title alone does not guarantee replay.
   Import user and assistant text only when the native host can supply it.
   A read binding cannot activate a writer to obtain missing history.
3. Refresh capabilities after opening a session. The agent supplies the
   full permission preset list and any independent workflow modes. Send
   user selections only to the addressed session. Preserve every native
   approval option and relay the user's exact answer. Never auto-approve,
   silently deny or rewrite host defaults.
4. Use `session.release` when advertised and the session is quiet and
   recoverable. Wait for `process_exit` evidence. The installation stays
   connected. Use `host.unregister` to stop the whole adapter. If a turn
   ends ambiguously, inspect the original request and native history before
   proceeding. Never replay it automatically.

## Errors

The `error` field carries a stable code. Never include provider
diagnostics, user paths, native messages or credentials in the reply.

| Code | Owner action |
| --- | --- |
| invalid_request, invalid_host_binary, incompatible_kernel | Recheck the descriptor, identity, architecture and supported versions |
| authentication_required | The agent explicitly reported no login |
| auth_timeout, auth_unavailable | Login status could not be determined. Retry the probe |
| unauthorized, provider_denied, credentials_required | Check provider credentials, access or routing |
| incompatible_store, attachment_unverified | Leave the original data and desktop process untouched. No trusted attachment or storage provenance was established |
| stale_generation, stale_revision, conflict | Refresh status and discard stale mutations |
| inventory_unavailable | Keep existing grants. Retry when the installation is idle. A failed scan gives no evidence about available projects |
| wait_confirmation | An in-flight call, active turn or pending work blocks settlement. Wait for completion or resume an intact drain |
| release_pending | Keep the current selection until actual exit. Retry unregister |
| bad_ready, disconnected, adapter_failed, spawn_failed, timeout | Check installation health and recover through status and re-registration |
| gateway_unavailable, core_required, core_unavailable | Check Gateway features, Core availability and static host conflicts |

## Managed Pi

The managed bridge can request `window_only` on its private open request. Pi verifies the session header and workspace and defers history to the first [native history window](native-history-windows.md). An explicit legacy import retains its original cursor semantics. A zero entry limit alone never opts into deferred loading.

A direct Pi manifest disables Gateway-owned operations. The Gateway sets
`gateway_composed` on the private host exchange envelope to include binding,
creation, resource transfer, durable synchronization, lookup and starting a
turn. Standalone queue submissions target an already running turn.

Pi inherits native provider configuration, environment references and
credential command lookup. The launcher reserves control variables and removes
Node preload overrides. For an explicit ephemeral OpenAI-compatible provider,
set `ROVEWIRE_PI_BASE_URL` to an HTTPS endpoint, `ROVEWIRE_PI_MODEL` to a
model ID and `ROVEWIRE_PI_API_KEY` in the process environment. Keep these
values out of launch frames. Leave them unset to use native configuration.

The bundled extension registers the optional provider and a compatibility
command. Pi controls tool execution. The extension does not intercept tool
calls or add approval prompts. For native questions, use `interaction.read`
and send the user's answer with `interaction.respond` for that revision.

Provider failures produce a provider diagnostic and a failed turn on the
durable stream. The owner can read `provider_error` through `host.status`.
The transport stays connected while chat readiness reflects authentication,
rate limiting, access denial, timeout or provider unavailability. A successful
response in the affected session clears its diagnostic.

## Codex coexistence and writer locks

Rovewire manages its own Codex process and never attaches to a desktop
application's private stdio app-server. A running desktop is not by itself a
blocker for qualification, registration or catalog reads. Rovewire never
signals, stops or terminates another Codex process.

Writer ownership is per thread. Codex represents it as an operating-system
lock on `<codex-home>/thread-writer-locks/<threadId>.lock`. The lock file is
zero bytes and can remain after its owner exits, so its presence alone proves
nothing. Probe it without writing to it: try a non-blocking exclusive lock,
record whether another holder has it, then release and close. The probe never
creates, truncates, deletes or modifies the lock file.

| Probe result | Occupancy | Behavior |
| --- | --- | --- |
| Held by another process | `external_locked` | Keep the session read-only and reject continuation with `external_locked` and no effect; do not queue or wait for the holder |
| Acquired and released, or no lock file | `detached_idle` | The thread is free to continue |
| Probe failed or unavailable | `external_unknown` | Do not report idle; allow an explicit recheck or a continuation attempt, whose native acceptance still decides |

A later state read after the external owner releases its lock reports
`detached_idle` and a retry can continue. A native refusal because another
writer is active maps to the same `external_locked` result.

`session.fork_latest` creates an ordinary fork at the source thread's last
completed turn without acquiring the source writer lock. It can run while the
source is `external_locked`; it does not signal or stop the source owner. An
in-progress turn is not included, no attached or auxiliary thread is created,
and the source session is left unchanged. The new thread is owned by Rovewire
and its Entry and state carry `forked_from`. A source with no completed turn
is refused without changing it.

The launcher checks the executable identity, generated API schemas and
initialize response in a private qualification directory. A pre-existing
store also requires stable file identities, a consistent database and WAL
copy, SQLite checks, and an isolated kernel handshake with unchanged schema.
Only the selected native home serves sessions. The private state directory
must persist across restarts. Its source record binds the home and database identities. Each launch
checks the selected executable's actual capabilities. An upgrade can retain
the same native store after a successful schema check. Changes to a running
executable require a new check. The source record is updated after controlled
initialization or recognized lazy creation. A source record alone cannot authorize a store.
Keep the directory private and protect it from replacement.

Stop on `store_busy` or `store_changed` and check for another writer. On
`store_copy_failed`, check private storage and permissions. Investigate
`store_corrupt`, `store_schema_mismatch` and `source_mismatch` before retrying.
Never edit a database or supply a writer assertion to force admission. Process
discovery is not an ownership check, and a lock probe is a point-in-time
observation; the native host still enforces its writer lock when the thread is
resumed.
