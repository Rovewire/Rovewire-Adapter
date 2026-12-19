# Rovewire Adapter Authoring Guide (Host Session R3)

This guide explains how to design, implement, and qualify a Host Session revision 3 (`host_session_v1_r3`) adapter for a local coding agent or harness in `Rovewire-Adapter`.

The canonical protocol design and compiled JSON Schemas live in the public [`Rovewire`](https://github.com/Rovewire/Rovewire) repository (`docs/design/host-session-r3.md` and `docs/schemas/host-session-r3/`). Shared TypeScript helpers in this repository (`packages/session-exchange.ts`, `packages/live-window.ts`, `packages/manifest.ts`) implement the common wire, windowing, and manifest validation layers.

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
2. **Closed Capability Manifest:** Advertise every operation in `packages/operations.json` explicitly via `Manifest.operations` (using `packages/manifest.ts`).
   - Only set `enabled: true` when the native host version and active runtime services actually support that operation.
   - Declare exact `directions`, `modes`, `kinds`, `scopes`, `preconditions`, `receipts`, `placements`, and hard `limits`.
   - Use first-class R3 operations for permissions (`permission.list`/`permission.select`), turn file changes (`changes.summary`/`changes.diff`), model/reasoning selection (`model.list`/`model.select`/`reasoning.select`), interactions (`interaction.claim`/`interaction.read`/`interaction.respond`), and writer release (`session.release`). Do **not** smuggle core session features into `extension.invoke`.
3. **Provider identity:** Treat `provider_id` as a first-class native identifier. Never inject temporary custom provider aliases into real user sessions that would break continuation in the host's native desktop client.

---

## 3. Process lifecycle patterns: choosing Reader / Writer vs. host-native model

Match your adapter's process model to how the native host manages locks and memory:

### Pattern A: Resident Read-Only Reader + Ephemeral Per-Session Writer (Recommended for lock-scoped or CLI-backed hosts such as Codex, Pi, and Claude Code)

- **Resident Reader:** A single lightweight read-only process (or direct safe read-only parser where the host's file format is public and stable) handling `catalog.list`, `history.page`, `model.list`, and `permission.list`. It must **never** acquire native writer locks or resume writable sessions.
- **Ephemeral Per-Session Writer:** Spawned strictly on explicit write intent (`session.create`, `message.submit`, interaction response, control mutation) and scoped to **one** native session.
  - **Failure isolation:** One stalled or crashed turn cannot disrupt sibling sessions.
  - **Interaction & queue protection:** Never start an idle recycle timer while a turn is active, an approval/user-input interaction is open, or a pending queue exists. Never evict an active or waiting writer to satisfy concurrency caps.
  - **Clean handback:** After a short idle cooling period (for example, 9 seconds in Codex) or immediately upon `session.release`, drain and wait for **actual process exit** before reporting lock release. Never treat a protocol-level `unsubscribe` as lock release unless verified on the target host.

### Pattern B: Shared Controller Attachment (For native daemon/controller hosts such as DSH)

- When the host natively multiplexes sessions inside one controller runtime, do not artificially fork redundant OS processes per session. Instead, preserve the same **read/write discipline**: catalog and history reads must not wake an idle live agent, and write/live controls activate only on explicit user action.

---

## 4. Five-state occupancy model (`Occupancy`)

Report session ownership honestly instead of collapsing everything into `busy | idle`:

| `occupancy` | Derived `state` | Meaning | Required adapter behavior |
| --- | --- | --- | --- |
| `managed_active` | `busy` | This adapter instance owns an active turn, pending interaction, or active queue | Maintain live baseline/frames; expose only supported live controls |
| `managed_cooling` | `idle` | This adapter recently finished a turn and still holds an exclusive writer lock during the short cooling window | Allow instant follow-up or explicit `session.release` |
| `external_locked` | `unknown` | Verified external process (such as a native desktop app) holds the writer lock | Keep read-only; suppress misleading cold-read `interrupted` states; forbid fake cancel/approval actions |
| `detached_idle` | `idle` | Verified quiescent and free to continue | Permit authorized write intents |
| `external_unknown` | `unknown` | External occupancy cannot be proven (for example, uncoordinated terminal process or unverified OS lock probe) | Never silently report `idle` on probe failure; allow explicit user recheck or safe continuation attempt |

---

## 5. Turn-scoped bounded live windows and memory discipline

Every adapter uses `packages/live-window.ts` to support seamless mid-turn joining (switching tabs, refreshing the workbench, or opening a second view) without memory leaks:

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

- `package.json` (`prebuild`/`pretypecheck`/`precompile:tests` calling `node ../prepare.mjs`, independent `package-lock.json`, `typecheck`, `build`, `test`, `test:real`)
- `src/{discovery,compatibility,rpc,reader,writer-pool,occupancy,host,catalog,history,projection,live,interactions,controls,models,permissions,changes,server,cli,index}.ts`
- `tests/` covering:
  - Discovery and incompatible binary/store fail-closed rejection;
  - Reader write-method allowlist enforcement (zero writer spawns during read flows);
  - Writer pool concurrency, idle cooling release, interaction protection, and `session.release` exit proof;
  - Mid-turn live baseline join, hard byte/frame budget boundary checks, and post-settlement zero retention;
  - Interaction decision validation, race/withdrawal handling, and cancel/unknown recovery;
  - Isolated real-host tests (`test:real`) against a temporary home and loopback mock model without secrets or fixed `sleep` waits.
- `.github/workflows/<host>.yml` running `npm ci`, `typecheck`, `build`, and `test`.

Before claiming support, complete the paired Gateway qualification in [docs/acceptance.md](acceptance.md).
