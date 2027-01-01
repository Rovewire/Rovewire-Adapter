# Rovewire Adapter Authoring Guide (Host Session R3)

This guide explains how to design, implement, and qualify a Host Session revision 3 (`host_session_v1_r3`) adapter for a local coding agent or harness in `Rovewire-Adapter`.

The public [Rovewire](https://github.com/Rovewire/Rovewire) repository defines the protocol in `docs/design/host-session-r3.md` and `docs/schemas/host-session-r3/`. Use the [local registry](../packages/operations.json) and the [common package exports](../packages/common/package.json) to implement it.

---

## 1. Responsibility boundary

Apply the [native history window standard](native-history-windows.md) to discovery, read bindings, cold opens, restarts, pulls and earlier pages. Register each source and its measurement boundary before qualifying the adapter.

- The **native host** owns its sessions, execution, tool runs, approvals, native files and durable history.
- The **adapter** supplies discovery rules, validates the selected installation, translates between R3 and native protocols, manages its own processes and reports bounded live events and receipts.
- **Core and Gateway** handle peer authentication, capability intersection, grants, durable request ledgers, idempotency, view cursors and resource transfer.
- The **client** presents capabilities and state from `Manifest` and `State` without branching on host names.

Keep transport authentication, workspace grants and binding checks independent
of native tool permissions. A writable binding lets an authorized peer submit
a request. The agent decides whether a tool runs. Adapters must never add a
tool filter, fabricate a capability or edit a host's private stores or global
configuration.

---

## 2. Protocol handshake and Capability Manifest

1. Negotiate `capability: "host_session_v1_r3"`, `method: "host_exchange"` and integer `revision: 3` over authenticated local transport. Reject wrong revisions, unknown fields and retired operations before dispatch.
2. Use `manifest()` from `@rovewire-labs/common/manifest` to build `Manifest.operations`. The registry contains **52 mandatory entries and two optional operations**. Every manifest must include each mandatory entry, with `enabled: false` where unsupported.
   - Advertise `mode.list` and `mode.select` only when the corresponding native operation is available. The helper omits disabled optional entries so existing manifests keep their shape and profile epoch. Consumers must handle absent keys.
   - Declare exact `directions`, `modes`, `kinds`, `scopes`, `preconditions`, `receipts`, `placements`, and hard `limits`.
   - Use the registered operations for session controls, changes, models, interactions and writer release. Reserve `extension.invoke` for declared extensions.
3. Preserve native `provider_id` values so sessions remain usable in the original host. Keep temporary provider aliases out of real user sessions.

### Native permissions and session modes

Map each selector by its native meaning. Kimi Code can expose permission
presets through the Agent Client Protocol (ACP) mode field. OpenCode uses
that field for agent choices such as Build and Plan. Preserve the complete
set of native IDs, labels and choices.
Never split one selector into two, infer tool rights from a workflow label
or supply a fallback preset.

| Native control | Read | Session selection | State |
| --- | --- | --- | --- |
| Permission preset | `permission.list` | `permission.select` with `selection.preset_id` | `session.permissions` → `permissions` |
| Independent session mode | `mode.list` | `mode.select` with `mode_id` | `session.mode` → `mode` |

Both list operations are reads. The Gateway's managed control path still
requires a registered managed installation and workspace write access.
Never infer that access from the agent ID or a native permission preset.

For the shared session host, page through `items` and use the matching
`current.revision` as `if_match.entity_revision` alongside
`if_match.profile_epoch`. Submit `scope: "session"` on a writable, idle binding.
Refresh after a stale revision. A completed mode change returns
`scope_effect: "session"`, the confirmed `current` value and its new
`revision`. Distinguish cached or unknown state from an effective native
value. Leave global defaults untouched.

---

## 3. Reader and Writer lifecycle

A Reader observes a session. A Writer owns the authority to change one session. These
roles can run inside the same controller, in separate processes or as a journal
reader and a single-turn CLI. Choose the implementation that preserves the
native host's ownership rules.

### 3.1 Dispatch rules

1. Classify the operation with the R3 registry in [session-exchange.ts](../packages/common/src/session-exchange.ts).
   A binding operation of kind `R` or `K` may read or acknowledge a cursor.
   All other binding operations require a trusted `continue` route. A missing
   mode or a read route must fail with `grant_denied` and `effect: none`
   before entering the host handler. Create and bind use workspace grants.
2. A continue route alone grants no authority. Verify the peer, binding,
   workspace, native session, expected revision and applicable attempt or
   interaction. Recheck after asynchronous acquisition. The Gateway supplies
   the internal route. Never accept that route from an unauthenticated client.
3. Opening the catalog, paging history, reading state or looking up a request
   must never start a writable native process. A read may borrow an existing
   runtime under its existing grants. It must leave ownership unchanged.
   Report unavailable metadata when a safe read source is absent.
4. Serialize competing starts per native session and storage domain. Preserve
   native ownership across aliases. Reject excess work before dispatch.
   Do not evict active writers or signal another process. Claim an external
   lock only from a real native ownership probe. A process name or residual
   lock file does not prove occupancy.
5. A tab disconnect detaches its view. It does not cancel work or hand back
   a session. A connector shutdown must stop only its own processes.

### 3.2 Host implementations

| Host | Reader | Writer and return to idle |
| --- | --- | --- |
| [Codex](../packages/codex/src/host.ts) | One lazy, allowlisted app-server Reader per resolved home in the connector process. It cannot resume a thread. | Separate stdio process or relay to a shared app-server per thread. Reuse an idle writer for nine seconds or release explicitly. Three slots per pool and four per process. A slot is reclaimed on process exit. |
| [Pi](../packages/pi/src/host.ts) | Session discovery and JSONL projection. An existing RPC can answer live questions. | A continue open may acquire an adapter lease. Creation, explicit resume and authorized mutations can open a per-session RPC. After nine idle seconds, verify the durable leaf, close the child and release the lease. |
| [DSH](../packages/dsh/src/dsh-host.ts) | Observe through the native query service and controller. | Keep the shared controller. Route mutations to the addressed session. Pending input or queued work keeps the session occupied even between turns. Never terminate the controller to release one session. |
| [Claude Code and Antigravity](../packages/cli-host/host.ts) | Read the installation journal. Optional discovery indexes native transcripts or ACP sessions within granted roots. | Reserve the turn durably before starting a fresh CLI. Resume with the exact recorded conversation ID. Require matching output and clean exit. Allow one active writer per session and four per installation. |
| [Shared session host](../packages/session-host/host.mjs) | Use the installation journal for passive reads. Import only from a matching workspace. A read binding requires safe replay for a new import. | Reserve a slot before startup. Each native child serves one session. Reuse an idle child or reload the exact native ID. Retire only recoverable idle children and wait for exit before reusing a slot. |

The [session pool](../packages/session-host/pool.mjs) holds up to two
children per installation, including cooling writers and history discovery.
Keep at most one idle recoverable writer warm for up to 60 seconds. An
explicit release or a new session needing the slot can retire it sooner.
An unanswered background form prevents automatic retirement.
A child without a recovery
path stays resident. Report backpressure when no slot can be reclaimed.
Keep an interrupted journal turn with an uncertain outcome read-only.

Pi's command completion returns no live commands when the RPC is absent.
A cold `model.list` reads Pi's effective model directory from the installed
package without opening a session RPC, acquiring a write lease, or writing
session or state files. An authorized explicit `session.resume` can reopen
the RPC. Host provider/model configuration seeds new sessions without
narrowing the models selectable in an existing session; an explicit profile
model pins that session's choices. `model.select` and `reasoning.select`
still require the write lease and a quiet session; a selection applies to
subsequent turns of that session without rewriting earlier messages. Pi's
idle cleanup is internal and does not advertise R3 `session.release`. Its
lease protects cooperating processes using the same state directory. An
unrelated terminal may still own the file. Keep unmanaged sessions read-only
until exclusive continuation is established.

### Workspace identity and active turns

- Report native directories and stable conversation handles under the selected installation. Match canonical directories in the workbench core. Grouping two installations by directory must never copy a session handle or a grant between them.
- A first-use import may enumerate all eligible directories or restrict results to existing workbench roots. Discovery must not start a model turn. Register a missing native project only in the selected profile and retain existing native IDs.
- Evaluate each operation from the host capabilities, binding and current controls. A running turn can support steering, a subsequent queued turn, or both. Cancellation and approvals have separate controls. Never emulate steering by cancelling, starting another turn or appending a second copy of the prompt.
- Bind steering to the observed turn and attempt. Bind native queue additions to the advertised preconditions, including the queue revision. A changed turn requires a refreshed view and an explicit resubmission. Receipt loss requires lookup before retry. Validate provider input order in both directions with a held-open turn.

### 3.3 Safe retirement and handoff

- Automatic retirement requires dispatch to finish with no active turn,
  pending interaction, queued input or unresolved write. A nonblocking Kimi
  background form can remain open during a follow-up turn. Its owner can
  explicitly release the idle session, closing the form. For Pi, also
  verify that compaction has stopped and the native leaf matches the durable
  file for the expected session and workspace. A fresh Pi session can lack
  a file until its first turn. Keep that runtime available.
- Recheck the runtime identity and timer after asynchronous observations.
  A new write invalidates an older retirement check. Once draining starts,
  exclude new writes until exit. A failed close must retain the lease.
- Only advertise explicit release with native evidence. For Codex and the
  shared session host, `completed` requires `process_exit`. A timeout with an `accepted` receipt
  still needs confirmation. A completed release proves that our writer exited.
  Another application may have acquired the thread immediately.
- Resume the original thread under the same home, workspace and provider.
  Refresh its head before sending. A rejected resume with a verified active
  writer can report `external_locked` with no effect. Preserve the draft on
  refusal or revision conflict. If a dispatched turn loses its receipt, keep
  the outcome unknown and use request lookup. Never retry automatically.

### 3.4 Required lifecycle tests

Use [local acceptance](acceptance.md) to exercise each supported implementation.
Check the call count or process identity before and after passive reads, reject
mutations on downgraded routes, race a new write against retirement and verify
recovery after exit. Distinguish native processes with loopback responses,
fixture-only tests, real Gateway runs and desktop UI acceptance in every report.

---

## 4. Five-state occupancy model (`Occupancy`)

Report session ownership honestly instead of collapsing everything into `busy | idle`:

| `occupancy` | Derived `state` | Meaning | Required adapter behavior |
| --- | --- | --- | --- |
| `managed_active` | `busy` | This adapter instance owns an active turn, a blocking interaction or an active queue | Maintain live baseline/frames; expose only supported live controls |
| `managed_cooling` | `idle` | This adapter retains an idle writer, possibly with a nonblocking background form | Allow follow-up or explicit `session.release` when advertised and safe |
| `external_locked` | `unknown` | A real ownership probe finds a live external writer (for example, a native desktop app) holding the native writer lock | Keep read-only; reject writes without queueing or waiting; suppress misleading cold-read `interrupted` states; forbid fake cancel/approval actions; permit retry after release or a fork that leaves the source untouched |
| `detached_idle` | `idle` | No adapter writer owns the session. Check `external_probe` separately. Codex also confirms that its writer lock is absent or unheld. Managed ACP sessions can report only local ownership | Permit authorized write intents |
| `external_unknown` | `unknown` | External occupancy cannot be proven (for example, an uncoordinated terminal process, an absent ownership mechanism, or a failed or unavailable OS lock probe) | Never silently report `idle` on probe failure; allow explicit user recheck or safe continuation attempt |

For Codex, writer ownership is per thread. The native host records it as an
operating-system lock on `thread-writer-locks/<threadId>.lock` under the
selected Codex home. The file is zero bytes and can remain after its owner
exits, so probe the lock itself: attempt a non-blocking exclusive lock,
observe whether a live owner holds it, release it and close. The probe never
creates, truncates, deletes or replaces the lock file. Use the same probe for
catalog, state and continuation decisions, and do not report a stale cached
result as current occupancy.

- A missing lock file or a successful probe reports `detached_idle`.
- An occupied lock reports `external_locked`. Reject continuation with
  `external_locked` and no effect, without queueing or waiting for the owner.
  The user can stop the external turn and retry. A later state read after the
  release reports `detached_idle`.
- A failed or unavailable probe reports `external_unknown`, never `idle`.

A running Codex desktop or CLI does not block registration, catalog reads or
session reads; process discovery is not an ownership probe. Never send
signals to or terminate another Codex process. If the native host rejects a
resume because another writer became active, report the same `external_locked`
result without effect.

`session.fork_latest` creates an ordinary new thread from the source thread's
last completed turn. It uses native `thread/fork` without acquiring or
resuming the source writer lock, so it remains available while the source is
`external_locked` and it never interrupts an in-progress turn. The source
record is unchanged. The new thread is Rovewire-owned and continues normally;
its Entry and state carry `forked_from: {title, native_id?}` naming the source.
Do not request an attached or auxiliary thread, and refuse without changing
the source when no completed turn exists.

---

## 5. Turn-scoped bounded live windows and memory discipline

Every adapter uses `packages/common/src/live-window.ts` to support seamless mid-turn joining (switching tabs, refreshing the workbench, or opening a second view) without memory leaks:

1. **Allocate before turn start:** Create the turn's live window and attach native stream listeners **before** dispatching the native turn start, even if zero UI subscribers are currently connected.
2. **Capture full authorized execution:** Include text, authorized reasoning, tool calls (name, call ID, phase, status, bounded arguments), tool execution updates, and pending interaction summaries in `live.baseline`.
3. **Enforce hard UTF-8 byte and count budgets before serialization:**
   - Per text/reasoning block: `64 KiB`
   - Tool arguments and tool results: `32 KiB` each (strip secrets, binary payloads, and unbounded stdout)
   - Per-turn baseline: `512 KiB` / `256` blocks
   - Shared per-turn frame ring: `1 MiB` / `1024` frames (shared across readers, never duplicated per subscriber)
   - Per-adapter cap: `8` in-flight turn slots (`18 MiB` total retained turn budget)
4. **Zero retention after settlement:** Release all live blocks, frame rings, and transient listeners immediately when the turn settles and commits (or aborts/exits). Never carry live buffers into a writer's cooling window.

---

## 6. Interactions, idempotency, and recovery

- In `state.read` and `catalog.list`, expose only the pending summary for interactions. These reads never claim a question. Use `interaction.claim` when `claim_mode: "explicit"`, then `interaction.read` for the pending details.
- Relay the native question and every offered choice, preserving IDs, labels, scope and meaning. For a shared session-host approval with distinct native choices, return the selected option ID in `answer.value`. Never collapse a persistent option into a session choice or treat cancellation as a decline.
- Match `interaction.respond` to the authorized peer, binding, live request, interaction ID, revision and claim where required. Forward the user's answer once. Do not infer an answer from a preset, a timeout, a disconnect or a previous response. Surface unsupported encodings or withdrawn requests without inventing an approval or denial.
- **Receipt honesty (`accepted` vs `completed`):** Return `completed` / `applied` only after verifying matched native terminal evidence (for example, matched `turn/completed` with `status: "interrupted"` for cancellation). If a write's outcome is ambiguous after disconnect or crash, report `outcome_unknown` (`effect: "unknown"`) and resolve via read-only `request.lookup` evidence—never auto-replay ambiguous writes.
- **Non-monotonic history recovery:** When external writes, reverts, or branch changes invalidate a view cursor, return structured `{ resync_required: true, reason, view_id, head, restart: "history.page" }` so clients resynchronize cleanly without error banners.

---

## 7. Binary discovery and compatibility gates

1. Use the candidate's `discovery.json` for read-only discovery. Resolve shims and package metadata without running them. Qualify only the selected entry. An invalid explicit choice must fail without falling back to another installation.
2. **Identity and version verification:** Verify actual package name/publisher and native version before touching any user home directory (for example, verify `@earendil-works/pi-coding-agent` for Pi; reject incompatible legacy Codex CLIs such as `0.141.0` against newer stores with a clear `incompatible_kernel` / `incompatible_store` error and remedy instead of returning an empty session list).
3. **Cross-platform safety:** Spawn native executables directly with argument arrays (`shell: false`), normalize paths per OS, and never mix WSL and Windows home directories or lock domains.

---

## 8. Package skeleton and qualification checklist

Each `packages/<agent-id>/` owns its `adapter.json`, `discovery.json` and
setup guide. Keep the [build registry](../scripts/adapter-ids.mjs), launch
contract, discovery and catalog schemas, launcher and Gateway registration
in sync. Choose the implementation that fits the native interface.

- **Shared session host** — put runtime ES modules directly in
  [packages/session-host](../packages/session-host/) and tests in its
  `tests/` directory. Reuse the ACP driver where applicable. The launcher
  loads `startSessionHost` from `./session-host/index.mjs`. All sibling
  `.mjs` files travel together. Use only Node 24 built-ins and common.
- **Compiled package** — keep the package manifest, lockfile, TypeScript
  configuration, sources and tests with the adapter. Link common through
  `file:../common`. Claude Code and Antigravity also share
  [cli-host](../packages/cli-host/README.md) through `prepare.mjs --cli`.

Import common through its public exports. The root includes transport, wire,
JSON, manifest, session exchange, live window, contract data, workspace and
launch helpers. Use the dedicated subpaths for the authenticated loopback
server and the installation journal.

```js
import { manifest, validRequest, validReply } from '@rovewire-labs/common';
import { serve } from '@rovewire-labs/common/server';
import { Journal } from '@rovewire-labs/common/journal';
```

Cover these cases in deterministic tests and the relevant CI workflow.

- Reject incompatible binaries and stores. Prove passive reads leave writer ownership unchanged.
- Exercise startup races, cooling, pending work, process exit and uncertain recovery. Where available, test occupied, free, residual and unavailable locks and forks that leave the source untouched.
- Join mid-turn, reach the live byte and frame limits and confirm settlement frees the window.
- Validate both a manifest without modes and one with native controls. Check preset fidelity, stale revisions, concurrent or withdrawn questions and exact native answers.
- Follow [local acceptance](acceptance.md) with isolated profiles and a paired Gateway. Report each installation and provider separately before claiming support.
