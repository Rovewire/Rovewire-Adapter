# Codex local connector

Run `node ../../scripts/build-common.mjs` from this directory before installing the adapter. Use Node.js 24 and run `npm ci`, `npm run typecheck`, `npm run build` and `npm test`.

Run `node dist/cli.js /absolute/path/to/installation.json` on the same operating system as the native executable. Keep this private file and its random 64-hex token file outside the repository and outside CODEX_HOME. The installation object needs host, port, token_file, state (private directory), home (explicit existing directory), and workspaces. Each workspace key maps to root, read, write and create. The three grants are arrays of authenticated Gateway peer identities. The Gateway must use the identical host reference and workspace keys. The optional exe override must identify the native executable. A broken override stops discovery.

Use an isolated test home for qualification. The reported release identifies the binary for diagnostics. Each executable must expose the required stable and experimental app-server methods, initialize in an isolated directory and report the expected profile. Replacing the executable during a session requires a new check.

For existing profiles the connector verifies native file identities and checks the schema and migrations using a temporary database copy. After an upgrade the original profile and database identities must still match. A different source or an unknown store format stops startup. Omit `verified_writer` from the configuration. Only the native service maintains its indexes. Supply visible thread IDs in `known` to detect an inconsistent catalog.

## Windows and Windows Subsystem for Linux

A Windows workspace can use an existing Windows Codex profile. A project
folder in a WSL distribution can also use the Windows profile. Select the
project through the local workspace picker and keep the adapter state on
a local Windows drive.

For a native Linux profile, select its existing directory as the home.
For example, set `CODEX_HOME` in the workbench process to
`\\wsl.localhost\Ubuntu\home\user\.codex`. Set `ROVEWIRE_WSL_CODEX` to
the absolute Linux path of the native executable in that distribution,
for example `/opt/codex/bin/codex`. Use the actual executable file named
`codex`. A package launcher, a symlink or a Windows-mounted binary cannot
serve as this executable. Keep the Windows installation selected and keep
the connector state on Windows. The workbench installs nothing in WSL.

The connector uses the selected distribution for qualification, stdio
and writer-lock observation. A missing executable setting reports
`wsl_codex_required`. A workspace in a different distribution is rejected.
The local Linux process needs its own provider access. Sharing an existing
Windows desktop stdio server with a Linux profile is unsupported. Windows
and Linux profiles remain separate unless their native source is identical.

## Sending during a turn

A Reader lists and reads threads without resuming them. An explicit send obtains a Writer. A standalone installation launches its own stdio app-server. Another process may hold an exclusive writer. Preserve the draft if resume is refused. Never change the thread ID, interrupt the other process or retry an ambiguous send automatically.

In a shared installation the desktop client and the connector use separate connections to one app-server. The connector reads the native active turn even when the desktop started it. The workbench sends text in two ways.

- **Steer** calls `turn/steer` with the observed turn ID. Native Codex incorporates the input at its next opportunity in this turn.
- **Queue** checks the turn, attempt and queue revision, then calls `thread/queue/add`. Native Codex owns dispatch after the active turn. Both clients can see the same native queue. The adapter supports text edits and removal. There is no atomic promotion to steering. Native queue mutations lack an atomic compare-and-swap across clients, so concurrent modifications can still race the final check.

A progressing transcript does not invalidate either operation by itself. A new turn requires the matching history head. Neither a busy thread nor a shared connection grants permission to cancel a desktop turn or answer its approvals. Releasing a shared writer closes only the connector relay. The owning desktop client controls server lifetime. A fork uses the last completed turn and a separate writer. It leaves the source and any active turn untouched. Revert remains unavailable.

## Session settings and recovery

Select a model before choosing its reasoning effort. Both settings and a native permission profile can be applied to the next turn together. Changing the model clears an earlier effort. Read the state again after starting the turn to see which settings Codex applied. Codex supplies the selectable profiles and enforces them.

A state wait returns immediately when the revision has changed, the writer is idle, or a blocking prompt needs attention. A cold submit may need to read the full native history. The local transport gives it the same startup window as a session bind. If that window expires before submission, the connector records a timeout without starting a turn. If the native submission was sent and the reply was lost, look up the original request before deciding how to proceed. Never send a second copy on an uncertain outcome.

## Isolated shared-server lab

The test harness launches `node dist/desktop-bridge.js serve <absolute-descriptor-path> <absolute-codex-binary>` as the desktop protocol client's stdio endpoint. Supply an isolated CODEX_HOME and a private descriptor directory. The bridge starts a token-authenticated loopback server on a dynamic port. Keep the descriptor private, including via directory ACLs on Windows. Set the connector installation's `shared_endpoint` to that absolute descriptor path and use the same native binary and home. An unavailable endpoint must fail closed. An already running private stdio process cannot be attached this way.

`register_projects: true` enables project lookup and creation when creating a new thread. Existing threads retain their original project. Discovery uses current-account, non-archived threads and native project roots.

For isolated testing set ROVEWIRE_CODEX_TEST_ROOT to a private native scratch directory and run npm run test:real. The test creates new empty subdirectories and uses a loopback Responses fixture without credentials. A Windows integration run can additionally set ROVEWIRE_GATEWAY_TEST_BASE to the WSL scratch path containing owned/debug binaries. Set ROVEWIRE_GATEWAY_TEST_PACKAGE to the absolute WSL path of this checkout’s packages/codex directory. tests/gateway.mjs relays test frames over child stdio. Native state stays on Windows. No unattended test opens the desktop user's home.

Set ROVEWIRE_TEST_WORKBENCH to the absolute WSL path of the matching Rovewire checkout to exercise the desktop session service. The standalone test selects a different native model, its effort and a permission profile together. It checks the pending choices and reads the effective values after submission. The shared test includes the workbench's send-mode selection. The test uses a protocol client in place of a graphical desktop. It checks both directions, turn identity, model request ordering, queue visibility, withdrawal, stale submissions and client disconnect. It does not qualify the graphical app, desktop startup, approval dialogs or latency.

### Shared desktop acceptance

Use a fresh desktop profile and a private app-server instance for manual tests. The desktop connection and the workbench connection must address the same server. No login or production data is needed for the loopback provider. The test provider returns distinct Chinese text for current-turn and next-turn input. Verify actual turn IDs and provider requests as well as the reply text.

1. Keep the provider's first request open. Verify the other client observes an active turn without claiming cancellation or approval rights.
2. In the workbench, press Ctrl+Enter to queue a message. Confirm one entry is visible through native queue listing before releasing the first request. Press Enter with another message to steer.
3. Release the first request. Check that steering arrived in the original turn, followed by the queued message in a separate turn. Check the queue is empty and both replies survive a reload.
4. Reverse the clients, then repeat with the submission order reversed. Check idle Ctrl+Enter preserves the draft. A shared relay can retire during a state wait without requiring a handoff.

A visible queue preview and an immediately visible steering message are separate observations. Native Codex can persist steering input only after a model step advances. Do not treat an early receipt as evidence of display in the other client.
