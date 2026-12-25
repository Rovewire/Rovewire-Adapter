# Local R3 acceptance

Use isolated profiles, model endpoints and workspace grants. Record the
adapter and Gateway commits, actual versions, platform, artifact digests
and results for each candidate. Distinguish fixtures, installed agents,
simulated providers, real accounts and paired Gateway runs. Mark untested
paths `NOT RUN` with a reason. See the [authoring guide](adapter-authoring-guide.md)
for the capability and lifecycle requirements.

## Shared session host

Run the [shared suite](../CONTRIBUTING.md#local-development-and-verification)
first. The following [acceptance scripts](../packages/session-host/tests/)
are separate from `npm test`. Run each with `node <absolute-script-path>`
and the arguments below. Use a disposable environment with only loopback
networking, no saved login and one installation per run.

| Script | Evidence to record |
| --- | --- |
| `native.real.mjs <agent-id> <absolute-entry>` | Qualifies the selected installation and exercises the driver directly. Record both versions, actual controls, tool results and any release, resume or fork. This does not check the packaged adapter or Gateway. |
| `gateway-agent.real.mjs` | Gateway registration, packaged adapter and installed agent. Signed-out Qoder and Cursor stop at `authentication_required`. Record authenticated turns for those cases as `NOT RUN`. |
| `gateway-import.real.mjs` | Native discovery, read-only import without a model request, continuation and reconciliation after an external message. |
| `gateway-commands.real.mjs` | Native compaction through both command and context requests, then a follow-up message. Record whether the agent generated a summary. |
| `gateway-goal.real.mjs` | ZCode v4 stored goal and independent verification using the managed package. |
| `gateway.real.mjs` | Kimi Code presets, stale and current approval answers, tool effects, history, receipt lookup, writer exit and downgrade to read-only. |
| `gateway-background.real.mjs` | Kimi Code background questions that remain answerable across turns. |

Use the [per-agent setup](../packages/session-host/README.md#development-checks)
to choose an installation kind, package root and supported scenarios. Run
the Gateway checks in an isolated Linux environment outside any checkout.
Use absolute paths. Set `ROVEWIRE_GATEWAY_BIN` to the paired Gateway and
`ROVEWIRE_AGENT_ZIP` to a specific archive. If both archive variables are
unset, the harness packs the current sources. Record which it used.

- For the general Gateway scripts set `ROVEWIRE_AGENT`, `ROVEWIRE_AGENT_ENTRY`
  and `ROVEWIRE_AGENT_KIND`, plus `ROVEWIRE_AGENT_ROOT` for package entries.
  Set `ROVEWIRE_AGENT_EXTENDED=1` for draft recovery, cancellation and
  supported image and fork checks in `gateway-agent.real.mjs`.
- For `gateway.real.mjs` and `gateway-background.real.mjs` point
  `ROVEWIRE_KIMI_ENTRY` at Kimi Code's `dist/main.mjs`. These tests also
  accept `ROVEWIRE_KIMI_ZIP` when `ROVEWIRE_AGENT_ZIP` is unset.

## Pi, DSH and Codex

Build `pi`, `dsh` and `codex` from one checkout as described in the
[contributing guide](../CONTRIBUTING.md#local-development-and-verification).

1. In `packages/pi` run `PI_ROVEWIRE_REAL=1 npm test`. These tests use the installed CLI and a loopback model.
2. In `packages/dsh` set `ROVEWIRE_OWNED_UPSTREAM` to a local Rovewire checkout and `ROVEWIRE_OWNED_REVISION` to its reviewed full commit. Run `bash native/owned-gateway/build.sh` to build the Gateway and test bridge from that revision.
3. Set `ROVEWIRE_PI_HOST_GATEWAY_TARGET` to the debug binary directory if overriding Cargo's output directory. Set `ROVEWIRE_TEST_DSH_CONTROLLER` to the isolated controller's `lib/types` directory and `PI_ROVEWIRE_DIR` to the sibling Pi package. Run `ROVEWIRE_R3_E2E=1 npm test`. Require a passing line for each paired direction and inspect the path lists.
4. Separately verify streaming, questions, pausing, delivery, replay, refusal, saved bytes and the original DSH entry in a browser. Paired controller tests alone do not establish those results.

Use the Gateway's operation verifier to track missing routes. The historical version matrix is a separate check.

Run each controller with its matching platform modules. The DSH Bash process test requires Linux. The Codex on-disk qualification and the paired Windows test use a new local NTFS directory. A WSL share is unsuitable for the native database. Check test counts separately for every environment. Pairing a host does not prove every registered operation. Run the Gateway schema verifier with paired logs before assigning full coverage.

## Reader and Writer checks

Run the following from the repository root after preparing the packages as
described in the [build guide](../README.md). The implementation rules are in
[Reader and Writer lifecycle](adapter-authoring-guide.md#3-reader-and-writer-lifecycle).

| Command | Required observation |
| --- | --- |
| `PI_ROVEWIRE_REAL=1 npm --prefix packages/pi test` | The real Pi test waits for the idle retirement event. Subsequent passive reads leave zero live writers. The next authorized prompt continues the original session. Queue, compaction and timer races also have isolated tests. |
| `npm --prefix packages/dsh test` | A read-only prompt never reaches the controller. A pending question blocks a fresh start even when the loop is paused. Record any skipped native controller and Gateway tests. |
| `node scripts/build-common.mjs` | All paired R3 fixtures validate. Read routes cannot dispatch binding writes. |
| `npm --prefix packages/codex test` | A conflicting native writer and an ambiguous post-dispatch failure produce different results. |
| `npm --prefix packages/claude-code test` and `npm --prefix packages/antigravity test` | The two drivers run separately. Each also executes the same shared journal, admission, cancellation and restart suite. Count the shared suite once when reporting unique cases. |
| `npm --prefix packages/session-host test` | Check that passive reads preserve writer ownership, native choices round-trip, busy sessions stay resident and release waits for exit. Count the shared suite once across the ten candidates. |

For the native Codex test, point `ROVEWIRE_CODEX_TEST_ROOT` at an isolated
native directory and run `npm --prefix packages/codex run test:real`. It uses
a loopback Responses service. The adapter writes first and releases. A second
app-server resumes the same thread and writes next. While it holds the thread,
the adapter must reject a competing submission without effect. After exit,
the original Reader detects the changed history, a stale send fails and the
adapter can continue. Each user message must occur exactly once.

For the CLI drivers, follow [native verification](../packages/cli-host/README.md#verify).
The Claude Code loopback test uses a simulated provider. Record real account
access separately. An installed CLI test requires an isolated environment. The Antigravity
signed-out check requires a separate OS user or container with no saved login.

### Separate desktop check

Use an isolated desktop profile with a compatible store and a provider available
to both clients. Record the kernel version, provider and original thread identity.
Send a distinct message in the desktop, continue it in the workbench, hand back
the idle session and reply again in the desktop. Check the history in both
directions without restarting either app. Repeat after reopening both clients.
Verify the order and unique occurrence of every message. While the other side
owns the thread, the workbench must report `external_locked`, reject the send
without effect and keep the draft. After that owner releases the thread, a
recheck must report `detached_idle` and the send must succeed. A residual
writer-lock file left by an exited owner must not block continuation, and
Rovewire must never remove or modify the lock file. Forking the latest
completed turn while the source is still externally owned must create a new
ordinary thread with `forked_from`, without interrupting or changing the
source. Confirm that neither client signals or terminates the other. A pair of
app-server processes cannot establish desktop refresh or provider compatibility.
