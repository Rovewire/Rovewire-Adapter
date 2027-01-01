# Native history windows

This is the adapter authoring and qualification standard for large native conversations. It applies to catalog discovery, opening the latest messages, restarting the host, following new events and scrolling back. The native agent owns the conversation. The adapter must be able to explain where each visible event came from.

## Qualification boundary

The target for every adapter is bounded work on first use, after a restart and on each small update. Qualify each path separately. A native process can return 50 rows after reading a whole file. Count those two costs separately. A successful page or a small wire response alone does not establish bounded native reads.

The [capability inventory](../scripts/history-capabilities.mjs) records the strongest evidence currently available for each integration. It is an engineering checklist. Runtime negotiation must still check the installed software and the capabilities of the actual session. Do not require a particular software version for this contract.

| Adapter IDs | Source and measured boundary | Remaining limits |
| --- | --- | --- |
| `claude-code` | Seek within the native transcript. Persist sparse positions, then verify the requested range. Measure file reads. | Older journal formats, explicit legacy reads and recovery can require additional verification. |
| `pi` | Probe a session header and read committed JSON lines backwards on managed window imports. Measure bytes read from the file. | The small-file path reads up to the 256 KiB cutoff. An unresolved branch fails within a budget. The agent runtime and explicit recovery can load more. |
| `codex` | Request descending turn summaries and item pages from the native app server. Measure calls and response bytes. | The app server owns disk access. A provider can include full items in a turn response. Explicit legacy import uses the forward reader. |
| `zcode` | On a new large read-only import use a history-first snapshot and resident row ranges. Measure the requested ranges. | Both native capabilities must be present. Writer activation, earlier journals, short histories and legacy reads can require a full replay. |
| `dsh` | Request an observation without projections and expand a suffix of the event array. Count accesses during projection. | Observation construction, latest environment verification and matching calls within a turn have separate costs. |
| `antigravity` | Coalesce concurrent passive loads of the same thread and hash the array incrementally. Count native loads. | Agent Client Protocol session loading can still deliver every message. Sequential fresh reads can repeat the load. |
| `kimi-code`, `opencode`, `copilot`, `hermes`, `minimax-code`, `cline`, `kilo`, `qoder`, `cursor` | Verify passive replay and represent an imported prefix with a count and a digest. Measure journal rows and repeat reads of resident history. | A cold Agent Client Protocol load can still deliver every message. A new inventory sighting can require verification. The existing replay bounds remain in force. |

## Required behavior

1. **Discovery.** Use list metadata, an existing native index or a bounded header probe. Do not start a writer, send a prompt or import every body for a title, count or sort key. Leave unknown counts absent. Verify the installation, workspace and native session again when opening.
2. **First page.** Obtain the newest committed records first. Return them in chronological order. Preserve native IDs, branch membership, message boundaries, hidden records, tool results, approvals and terminal evidence. A partial line cannot advance the cursor. Output limits must also bound work at the source. A driver that must replay the session must declare that limitation.
3. **Restart.** Persist only scoped, replaceable navigation metadata such as a file identity, epoch, page position, high watermark and a bounded set of digests. A missing or corrupt bookmark must allow a fresh tail read. Refuse an obsolete checkpoint. Never recover access from a saved cursor. A read must not acquire writer authority.
4. **Incremental pull.** Find the previous tail and compare the overlap by stable identity, order and content. Advance only on a verified match. An unchanged poll must not write a bookmark. Preserve the cut of an in-progress older page across an append. Avoid timer-driven prefix sweeps. An empty pull cannot certify unobserved history.
5. **Older pages.** Use the nearest proven continuation, re-read the requested records and check retained evidence. Detect mismatches before returning a page. Changes outside the retained evidence can remain unknown until accessed. If all evidence for a range has expired, present the current native contents after validating their identity. Do not claim detection of a past edit without a baseline.
6. **Failure and recovery.** Reject cycles, ambiguous parents, a changed source during a read, invalid continuations and budget exhaustion. Use the existing resynchronization response for a stale checkpoint. Never silently substitute another branch or replay a submission. Keep write admission, settlement, compaction and receipt recovery independent from preview completeness.
7. **Isolation.** Scope state to the installation, workspace, native conversation, authorized view and disclosure level. Check grants before reading, after asynchronous work and before releasing content. Keep native paths, page tokens, credentials, full events and raw tool payloads out of peer cursors and diagnostics. Store bookmarks in private state using transactional or atomic replacement. Concurrent reads of one view must agree on its epoch.
8. **Retention.** A bookmark is never a transcript. The journal may retain admitted operations, stable event references and recovery evidence. A confirmed native compaction that would destroy referenced content requires explicit transactional preservation or a reported gap. Do not silently copy the entire native store. Keep client-side offline caches under the separate workspace and network policies.

## Implementing a source

The public exchange remains Host Session revision 3. The Gateway supplies the private `route.import` flag, `native_window: 4` and the view. See [window range and proof validation](../packages/common/src/session-exchange.ts) and [the shared recent reader](../packages/common/src/recent-history.ts). The private checkpoint must never be passed through to a network peer.

- Implement `read(cursor)` as a newest-first sequence of native batches. Each batch contains projected records in chronological order and an optional continuation to the next older batch. Mark continuations that move when the tail changes as `transient`. Each record needs a stable key. Equal prompt text can occur twice.
- Bind `scope` to the disclosure and source identities. Implement `load`, `save` and `check` on trusted local state. The reader serializes access to a view within one process. Use a single owner or storage-level concurrency control across processes.
- The shared implementation retains up to 192 row proofs including the newest eight and up to 24 continuations. It assigns a private position near 2 to the power of 48 when the beginning is unknown. This position is never an exact message count. At the oldest confirmed row the private checkpoint exposes a floor. An old absolute cursor cannot be reused across a new epoch.
- Keep explicit limits for projected bytes, native batches, individual messages and branch traversal. A single large item or a long run of invisible events may exceed these limits. Return a typed failure. Never replace a rejected bounded request with an implicit complete scan.
- A native replay integration must preserve its size limits, avoid a second permanent body store, and document what forces another load. A driver without passive replay must refuse read-only import. Capability declarations for replay, projection and file access are separate.

## Acceptance tests

Run `node --test scripts/history-capabilities.test.mjs` at the repository root. Add an explicit inventory entry, a row in this document and an executable test for every new adapter. The registry test checks coverage. The behavioral tests below establish the measurement boundaries.

| Scenario | Evidence required |
| --- | --- |
| New import without an index and restart without a warm process | Instrument discovery, binding and first page separately. Compare returned event identities and order. Count native files and bytes, RPC calls and response bytes, projected events, persistent bytes and rows as applicable. |
| Quiet poll, one append, repeated small appends and simultaneous subscribers | Ensure no periodic prefix reads, no duplicate admission, stable checkpoints and no marker write on a quiet poll. Repeat under multiple independent views. |
| Pinned pagination and edits | Walk more than one native batch. Append between requests. Edit a retained older page while appending. Check the latest pull, revisit the old page and require resynchronization on mismatch. Exercise a changed tip, invalid marker, truncation and replacement. |
| Permission and lifecycle changes | Revoke while reading. Restart with a different view or installation. Check for leaked bodies, paths and tokens. Ensure that a failed refresh cannot overwrite the accepted history. |
| Native-specific behavior | Cover split UTF-8, torn rows, forks, repeated messages, long turns, tools, terminal records and mixed local and native events as applicable. Qualify the reader independently of writer startup. |

Use generated sources in isolated directories. Run the [common tests](../packages/common/tests/recent-history.test.ts), the test listed for the adapter, and the Gateway integration suite. For the [Pi stress case](../packages/pi/tests/recent.test.ts) set `ROVEWIRE_HISTORY_STRESS_MIB=1024`. For the [Codex fixture](../packages/codex/tests/recent.test.ts) set `ROVEWIRE_HISTORY_TURNS=131072`. After compiling each package's test configuration, run `node --test .test-dist/tests/recent.test.js` in that package. Pi uses a physical file. Codex generates responses on demand. Report skipped tests and distinguish simulated native traffic, installed agents with a loopback provider, and real-account acceptance.
