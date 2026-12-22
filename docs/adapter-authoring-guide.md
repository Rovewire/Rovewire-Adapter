# Rovewire Adapter Authoring Guide (Host Session R3)

This guide explains how to design, implement, and qualify a Host Session revision 3 (`host_session_v1_r3`) adapter for a local coding agent or harness in `Rovewire-Adapter`.

The canonical protocol design and compiled JSON Schemas live in the public [`Rovewire`](https://github.com/Rovewire/Rovewire) repository (`docs/design/host-session-r3.md` and `docs/schemas/host-session-r3/`). Shared TypeScript helpers in this repository (`packages/common/src/session-exchange.ts`, `packages/common/src/live-window.ts`, `packages/common/src/manifest.ts`) implement the common wire, windowing, and manifest validation layers.

---

## 1. Responsibility boundary

Rovewire separates responsibilities strictly across four layers:

- **Native host (DSH, Pi, Codex, Claude Code, etc.):** Authoritative owner of native sessions, execution, tool runs, approvals, native files, and durable history.
- **Adapter (this repository):** Discovers and qualifies native binaries, translates between R3 `host_exchange` (revision 3) and native host protocols, manages host processes and writer locks, enforces bounded in-flight live windows, and supplies read-only admission/completion evidence.
- **Core & Gateway (`Rovewire`):** Owns peer authentication, capability intersection, workspace/operation grants, durable request ledgers, idempotency, view cursors, and resource transfer.
- **Workbench / Client UI:** Projects state and capabilities dynamically from `Manifest` and `State`, never branching on host names.

Adapters must **never** bypass Core authorization, fabricate capabilities the host does not natively provide, or directly edit a host's private SQLite databases, UI state stores, or user `config.toml` files.

---

## 2. Protocol handshake and Capability Manifest

1. **Single wire contract:** Negotiate `capability: "host_session_v1_r3"`, `method: "host_exchange"`, and integer `revision: 3` over authenticated local transport. Reject wrong revisions, unknown fields, and retired operations before dispatch with `unsupported_capability` or `invalid_request`.
2. **Closed Capability Manifest:** Advertise every operation in `packages/operations.json` explicitly via `Manifest.operations` (using `packages/common/src/manifest.ts`).
   - Only set `enabled: true` when the native host version and active runtime services actually support that operation.
   - Declare exact `directions`, `modes`, `kinds`, `scopes`, `preconditions`, `receipts`, `placements`, and hard `limits`.
   - Use first-class R3 operations for permissions (`permission.list`/`permission.select`), turn file changes (`changes.summary`/`changes.diff`), model/reasoning selection (`model.list`/`model.select`/`reasoning.select`), interactions (`interaction.claim`/`interaction.read`/`interaction.respond`), and writer release (`session.release`). Do **not** smuggle core session features into `extension.invoke`.
3. **Provider identity:** Treat `provider_id` as a first-class native identifier. Never inject temporary custom provider aliases into real user sessions that would break continuation in the host's native desktop client.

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
   lock only from a real native ownership probe, never from a file name or
   process presence; a residual lock file does not prove occupancy.
5. A tab disconnect detaches its view. It does not cancel work or hand back
   a session. A connector shutdown must stop only its own processes.

### 3.2 Host implementations

| Host | Reader | Writer and return to idle |
| --- | --- | --- |
| [Codex](../packages/codex/src/host.ts) | One lazy, allowlisted app-server Reader per resolved home in the connector process. It cannot resume a thread. | Separate stdio process or relay to a shared app-server per thread. Reuse an idle writer for nine seconds or release explicitly. Three slots per pool and four per process. A slot is reclaimed on process exit. |
| [Pi](../packages/pi/src/host.ts) | Session discovery and JSONL projection. An existing RPC can answer live questions. | A continue open may acquire an adapter lease. Creation, explicit resume and authorized mutations can open a per-session RPC. After nine idle seconds, verify the durable leaf, close the child and release the lease. |
| [DSH](../packages/dsh/src/dsh-host.ts) | Observe through the native query service and controller. | Keep the shared controller. Route mutations to the addressed session. Pending input or queued work keeps the session occupied even between turns. Never terminate the controller to release one session. |
| [Claude Code and Antigravity](../packages/cli-host/host.ts) | Read the installation journal. Optional discovery indexes native transcripts or ACP sessions within granted roots. | Reserve the turn durably before starting a fresh CLI. Resume with the exact recorded conversation ID. Require matching output and clean exit. Allow one active writer per session and four per installation. |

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

- A writer is eligible only after dispatch has finished and there is no active
  turn, pending interaction, queued input or unresolved write. For Pi, also
  verify that compaction has stopped and the native leaf matches the durable
  file for the expected session and workspace. A fresh Pi session can lack
  a file until its first turn. Keep that runtime available.
- Recheck the runtime identity and timer after asynchronous observations.
  A new write invalidates an older retirement check. Once draining starts,
  exclude new writes until exit. A failed close must retain the lease.
- Only advertise explicit release with native evidence. For Codex,
  `completed` requires `process_exit`. A timeout with an `accepted` receipt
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
| `managed_active` | `busy` | This adapter instance owns an active turn, pending interaction, or active queue | Maintain live baseline/frames; expose only supported live controls |
| `managed_cooling` | `idle` | This adapter recently finished a turn and still holds an exclusive writer lock during the short cooling window | Allow instant follow-up or explicit `session.release` |
| `external_locked` | `unknown` | A real ownership probe finds a live external writer (for example, a native desktop app) holding the native writer lock | Keep read-only; reject writes without queueing or waiting; suppress misleading cold-read `interrupted` states; forbid fake cancel/approval actions; permit retry after release or a fork that leaves the source untouched |
| `detached_idle` | `idle` | No adapter writer owns the session and a real ownership probe confirms that no external writer holds it; for Codex, an absent or unheld lock file, including a residual file | Permit authorized write intents |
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

- **Separate read-only summary from exclusive claim:** `state.read` and `catalog.list` must return only `pending_interactions_summary` and must **never** claim exclusive response ownership (for example, DSH's 60-second claim). Require explicit `interaction.claim` when `claim_mode: "explicit"`.
- **Exact decision sets and semantics:** Intersect runtime-offered decisions (such as Codex `availableDecisions`) with authorized, losslessly encodable choices. Keep `decline` (reject action, turn continues) distinct from `cancel` (reject and request turn interrupt).
- **Receipt honesty (`accepted` vs `completed`):** Return `completed` / `applied` only after verifying matched native terminal evidence (for example, matched `turn/completed` with `status: "interrupted"` for cancellation). If a write's outcome is ambiguous after disconnect or crash, report `outcome_unknown` (`effect: "unknown"`) and resolve via read-only `request.lookup` evidence—never auto-replay ambiguous writes.
- **Non-monotonic history recovery:** When external writes, reverts, or branch changes invalidate a view cursor, return structured `{ resync_required: true, reason, view_id, head, restart: "history.page" }` so clients resynchronize cleanly without error banners.

---

## 7. Binary discovery and compatibility gates

1. **Deterministic discovery order:** `explicit user override -> native desktop-bundled binary -> official PATH CLI`. If an explicit override is invalid, fail immediately instead of silently falling back.
2. **Identity and version verification:** Verify actual package name/publisher and native version before touching any user home directory (for example, verify `@earendil-works/pi-coding-agent` for Pi; reject incompatible legacy Codex CLIs such as `0.141.0` against newer stores with a clear `incompatible_kernel` / `incompatible_store` error and remedy instead of returning an empty session list).
3. **Cross-platform safety:** Spawn native executables directly with argument arrays (`shell: false`), normalize paths per OS, and never mix WSL and Windows home directories or lock domains.

---

## 8. Package skeleton and qualification checklist

Create a new package under `packages/<host>/` mirroring `packages/codex/`:

- `package.json` (`@rovewire-labs/common` dependency set to `file:../common`, independent `package-lock.json`, `typecheck`, `build`, `test`, `test:real`)
- `src/{discovery,compatibility,rpc,reader,writer-pool,occupancy,host,catalog,history,projection,live,interactions,controls,models,permissions,changes,server,cli,index}.ts`
- `tests/` covering:
  - Discovery and incompatible binary/store fail-closed rejection;
  - Reader write-method allowlist enforcement (zero writer spawns during read flows);
  - Writer pool concurrency, idle cooling release, interaction protection, and `session.release` exit proof;
  - Native writer-lock probe tests for occupied, free, residual-lock and probe-failure states where the host exposes a per-thread writer lock, including a fork of the latest completed turn while the source is externally locked;
  - Mid-turn live baseline join, hard byte/frame budget boundary checks, and post-settlement zero retention;
  - Interaction decision validation, race/withdrawal handling, and cancel/unknown recovery;
  - Isolated real-host tests (`test:real`) against a temporary home and loopback mock model without secrets or fixed `sleep` waits.
- `.github/workflows/<host>.yml` running `node ../../scripts/build-common.mjs` from the adapter directory before `npm ci`, `typecheck`, `build`, and `test`.

Before claiming support, complete the paired Gateway qualification in [docs/acceptance.md](acceptance.md).
