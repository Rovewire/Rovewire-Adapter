# Managed session adapters

These adapters connect an installed agent to the Rovewire desktop gateway.
Select the installation and project in the desktop service. The agent must be
configured for the same operating system account. The desktop supplies its
own Node.js runtime. An agent may have additional installation requirements.

| Adapter | Native interface | Connection notes |
| --- | --- | --- |
| [ZCode](../zcode/) | v4 app server over stdio | The desktop bundle includes the CLI. Select the desktop executable or the native CLI. |
| [Kimi Code](../kimi-code/) | ACP | Use the native CLI or its installed JavaScript package. |
| [OpenCode](../opencode/) | ACP | The CLI can come from the desktop install or a standalone package. |
| [GitHub Copilot CLI](../copilot/) | ACP | Select the CLI installation, with its own configured authentication or provider. |
| [Hermes Agent](../hermes/) | ACP | Install the ACP component in the Hermes environment. |
| [MiniMax Code](../minimax-code/) | ACP | Use the active installed version and its provider profile. |
| [Cline CLI](../cline/) | ACP | Choose a CLI release with ACP support. |
| [Kilo](../kilo/) | ACP | Keep the platform package and parser files together. |
| [Qoder](../qoder/) | ACP | Qoder and Qoder CN use the same adapter. Select the signed-in edition. |
| [Cursor Agent](../cursor/) | ACP | Select Cursor Agent CLI. Authentication takes place in the CLI. |

## Connection lifecycle

Each adapter ZIP includes the launch script, the shared session modules and
the compiled common package. The desktop service selects the installation
and release. The gateway starts a private adapter process, checks the
handshake and owns the connection for that generation. The adapter
revalidates the selected paths and runs native executables directly.
For supported JavaScript entries it uses the same runtime that launched
the adapter. No package installation occurs at connection time.

Registration may run an isolated version or SQLite check, with up to
20 seconds per check. A timed-out probe reports `timeout`. A missing or
mismatched installation, malformed output or a failed check reports
`invalid_host_binary`. Check the selected CLI before reinstalling it.
When Windows temporarily locks a probe or history scan directory, the
adapter keeps the result and retries cleanup in the background. It stops
after five retries or when the directory no longer matches the one it created.

For a cold ACP session, initialization, opening and replay share the original
session deadline and leave five seconds for shutdown and a reply. A login challenge is
reported separately as `authentication_required`. After a message is
accepted, a cold reconnect gets its own startup budget. This budget
does not limit the model response or time spent waiting for user input.

A native process starts when a session needs it or the user requests history
discovery. Each adapter allows up to two native processes, including an
in-flight listing. It keeps at most one idle resumable session warm for a
minute. A native process with an unanswered background question keeps its
slot until the question closes or the session is released. An explicit
release waits up to seven seconds for confirmation of process exit.
A foreground Hermes launch stops a competing inventory. If it needs the
last slot, it waits up to four seconds for a slot to become available
within the remaining request budget. A scan cannot interrupt a cold replay.
If the adapter reports `release_pending`, the slot stays reserved until
the process exits. Reopening reads the native state again. A connection
loss with an uncertain outcome never causes an automatic prompt or
selection retry.

A Windows installation or project can be selected on a reachable network
share. Select a folder below the share root. The state database and connection
token stay on a local disk. Historical path strings alone cannot authorize
new shares. If a folder moves, select it again to establish its identity.
Catalog reads check only the requested projects available to that peer.
A missing or replaced folder contributes no sessions. If every selected
folder is unavailable, the request returns `workspace_unavailable`.

For a Windows project on a WSL share, Kimi Code 2.11.0 can lose the leading
backslash when it resolves relative tool paths. Use a full UNC file path for
Read or Write. Rovewire passes the agent's tool arguments and permission
decisions through unchanged. If Windows cannot monitor the selected share
or Linux has exhausted its inotify quota, Kimi starts with file watching
disabled for that process unless you set `KIMI_CODE_WATCH`. Reopen the
session to load changed project settings.

## Native controls and history

- Read the capabilities returned on open and refresh them from `state.read`.
  Some agents announce their first choices only after opening a session.
  Read effort choices from the current model in `model.list`. A delayed
  catalog can change the model revision even when the model ID stays the
  same. Use the latest observed revision before submitting a selection.
  ZCode allows one second for the optional picker during a normal open.
  An explicit first-page list can wait up to three more seconds on the
  original native request. Opening with a requested model still waits for
  the choice within the session deadline.
- `mode.list` and `mode.select` carry execution modes when the agent exposes
  them separately. Permission profiles use `permission.list` and
  `permission.select`. Keep opaque identifiers intact, including slashes.
  With Cline 3.0.77, choose Plan or Act before the first prompt. The
  execution mode becomes read-only when the task starts or reloads.
  Approval settings remain independent.
- Respond to an approval with the original option ID. A preset is interpreted
  by the agent. Rovewire never evaluates the tool against a local policy.
  Expired or changed questions invalidate their previous revision.
- Session rename is available when the ACP agent advertises
  [session titles](https://agentclientprotocol.com/announcements/session-titles-stabilized).
  ZCode uses its native v4 title update and reads back the stored title.
  Copilot CLI 1.0.129 and Hermes 0.22.7+395.g36b29e8 support renaming
  saved sessions through their built-in /rename and /title commands,
  respectively. Rovewire checks the native session in the
  same workspace before and after the change. An unconfirmed change
  returns `outcome_unknown` and is never replayed automatically.
- Read native slash commands with `input.candidates` and `kind: "command"`.
  Invoke a listed command with `command.invoke`. ZCode v4 uses
  typed requests for `/compact`, `/goal <objective>` and `/goal resume`.
  When ZCode allows compaction, `context.compact` uses the same native
  operation. Nonempty instructions return `unsupported_semantics`.
  A cancellation without a scoped execution ID returns `outcome_unknown`
  and leaves unrelated native work alone.
- Kimi Code 2.11.0, MiniMax Code 0.9.2 and Copilot CLI 1.0.129 can also
  publish `context.compact` through their native `/compact` command. Hermes
  0.22.7+395.g36b29e8 uses `/compress`. The agent must advertise the command
  in the active session. A Kimi skill with the same name disables this
  mapping. All four accept focus instructions. The agent decides whether
  the conversation is long enough to summarize.
- Cline, Copilot CLI 1.0.129 and MiniMax Code 0.9.2 may discard an empty
  native session when their process exits. Rovewire can reopen an unsent
  draft. Once a prompt has been dispatched, recovery requires the same
  native session and never resends the prompt.
- History discovery uses native session listings. An authorized project must
  match before a session can be imported. A read-only import uses a separate
  process when replay is supported. Imported history carries user and
  assistant text. Live sessions can also show reasoning, tools, approvals,
  plans, changes and usage when the agent reports them.
- To see messages added by another client, release the session, refresh
  the agent's session list and reopen the conversation. This also covers
  sessions created or forked in Rovewire when the CLI supports listing and
  replay. If a submission uses an old head after discovery, the adapter
  checks the native history first and rejects the stale submission without
  sending it to the model. Reload the conversation before trying again.
  Once the adapter has observed a session in the native list, a pending
  history check survives plugin restarts. Only a successful replay of
  that version clears the check.
  The adapter verifies the previous messages against native history before appending
  new messages. If an earlier message changed or disappeared, it returns
  `history_unavailable` and preserves the existing records. Local command
  output stays visible even if the agent leaves it out of its transcript.
  After a confirmed Kimi compaction, earlier assistant replies can also
  disappear from native replay. The adapter retains the original replies
  and checks every user message, every remaining reply and all later turns.
  Hermes removes leading and trailing whitespace from each message during
  replay. Comparisons follow these boundaries, including text before and
  after a tool call. The journal retains the original spacing. A change to
  the words or the whitespace between them still prevents an append.
  Hermes can replace entire turns with a summary. When compressing a
  session with replay support, the adapter checks the summary marker and the
  reported message count before saving a digest. If replay omits rows,
  including tool rows, the adapter cannot confirm the compression.
  Later imports must match
  that transcript and any messages since, even if a question was repeated.

## How history is stored

See the [native history standard](../../docs/native-history-windows.md) for measurement limits. New passive imports of at least 256 visible messages store a single verified prefix. Each page reconstructs the requested events from the validated native replay. Imported pages keep deterministic identifiers. Local admissions keep their journal identifiers. A confirmed compaction can preserve the referenced records in the same transaction.

For a new read-only ZCode session with at least 512 native rows and both history-first and resident range support, the driver requests only the latest snapshot and any required older ranges. Writer activation and explicit legacy imports can still require replay.

When a driver supports loading and read-only replay, newly imported text
uses references to the native message positions. The journal stores event
identities, roles, original block identifiers, a count and a digest of the
verified prefix. Repeated messages keep separate positions. A later replay
can replace a newly admitted local text payload with a reference only if it
reproduces the complete original blocks. The journal keeps older entries,
unconfirmed turns, local output and content the driver cannot reproduce.
It also retains referenced messages at confirmed compaction if the agent
may discard them. A driver without passive replay retains the recovery
journal and cannot be opened for a read-only import.

A read-only binding can reuse metadata after restart. The first page then
loads the native session passively and verifies its history. A missing
grant prevents this load. The host keeps recently verified replays in
memory with targets of eight sessions and 32 MiB of estimated payload.
Active and reserved sessions may temporarily exceed those targets. A
cold page may need a new agent process. ACP replay retains its existing
limits of 8,192 message groups and 16 MiB of text per load. No prompt is
sent during recovery.

## Development checks

Run `node scripts/build-common.mjs` in the repository root. From this
directory, use `npm ci --ignore-scripts` to link that local package.
Run a single fixture suite with the desktop-compatible Node.js version.

```sh
node --test --test-concurrency=1 tests/host.test.mjs
```

Explicit acceptance uses an installed CLI and a disposable provider on
127.0.0.1. The fixture supplies synthetic model replies and test credentials
only. It creates its own profile and scratch project. Use a short local
temporary path so the native CLI can bind its sockets. Run one CLI at a
time in an isolated environment with loopback networking only.

For Hermes, use a disposable checkout and virtual environment. Its native
launcher can keep a separate gateway alive after the ACP viewer closes.
Use a private process namespace for the whole test. For example, on a Linux
test system that permits network and PID namespaces, run the test command
inside `unshare --net --pid --fork --mount-proc --kill-child` after bringing
up loopback in that namespace. This contains the native background process
without stopping an existing Hermes service.

For a direct test, pass the adapter ID and the absolute path to the CLI
entry. The test verifies the selected installation and reports both the CLI
and adapter versions. Set `ROVEWIRE_AGENT_KIND` to `npm` (default),
`managed_package` or `native`. For `npm` and `managed_package`, set
`ROVEWIRE_AGENT_ROOT` to the absolute package root. If an npm package
wraps a platform binary, supply that binary as the entry and the outer
package as the root. For Kimi Code, the test infers the npm root when
`KIMI_ENTRY` points to the package’s `dist/main.mjs` and no root is set.

```sh
node tests/native.real.mjs kimi-code "$KIMI_ENTRY"
```

For the end-to-end test, set `ROVEWIRE_GATEWAY_BIN` to the native gateway,
`ROVEWIRE_AGENT` to the adapter ID and `ROVEWIRE_AGENT_ENTRY` to the
absolute CLI entry. Set `ROVEWIRE_AGENT_KIND` to `native`, `npm` or
`managed_package`. For the latter two, set `ROVEWIRE_AGENT_ROOT` to the
installation's package root. Set `ROVEWIRE_AGENT_ZIP` to check a built
archive. Without it the test packs the checkout's runtime files in memory.

```sh
node --test --test-concurrency=1 tests/gateway-agent.real.mjs
```

The loopback profiles for OpenCode and Kilo include reasoning variants.
Their effort selectors depend on the current model. The test checks the
choices after a model change and reads back the selected effort.

Set `ROVEWIRE_AGENT_EXTENDED=1` for additional cancellation, recovery,
image and fork checks on supported agents. Cursor and Qoder use the
unauthenticated boundary test. For the Kimi-specific read and write test,
set `ROVEWIRE_KIMI_ENTRY` and optionally `ROVEWIRE_KIMI_ZIP`, then run
`tests/gateway.real.mjs` separately. With the same Kimi variables, `tests/gateway-background.real.mjs`
checks that a native background form remains answerable across turns and
when a different project is removed.

With the general gateway variables above, run each of these tests separately.

- `tests/gateway-commands.real.mjs` checks native compaction and a follow-up
  message for ZCode, Kimi, Copilot, Hermes and MiniMax.
- `tests/gateway-goal.real.mjs` checks ZCode's stored goal and verifier result.
- `tests/gateway-import.real.mjs` checks discovery, replay and continuation
  after another client adds messages in Kimi, ZCode, OpenCode, Kilo,
  Copilot, MiniMax or Hermes. It also refreshes the inventory while a
  second project is offline.
- For the same seven agents, `tests/gateway-created.real.mjs` starts in
  Rovewire, repeats the initial prompt from a separate native client, then
  checks the original binding for stale writes and duplicate messages.
  It also restarts the adapter after discovery and reads the new tail
  through a fresh binding without another inventory request.

These runs validate the simulated provider or signed-out behavior.
They cannot qualify a live account.
