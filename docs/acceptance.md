# Local R3 acceptance

For the paired Gateway suite, build the three packages (`pi`, `dsh`, `codex`) from one checkout as described in the [repository guide](../README.md) and [contributing guide](../CONTRIBUTING.md). For new host implementations, see the [adapter authoring guide](adapter-authoring-guide.md). Use isolated profiles, model endpoints and workspace grants. For each run record both commit IDs, actual versions, checksums and the complete test summaries.

1. In `packages/pi` run `PI_ROVEWIRE_REAL=1 npm test`. These tests use the installed CLI and a loopback model.
2. In `packages/dsh` set `ROVEWIRE_OWNED_UPSTREAM` to a local Rovewire checkout and `ROVEWIRE_OWNED_REVISION` to its reviewed full commit. Run `bash native/owned-gateway/build.sh` to build the Gateway and test bridge from that revision.
3. Set `ROVEWIRE_PI_HOST_GATEWAY_TARGET` to the debug binary directory if overriding Cargo's output directory. Set `ROVEWIRE_TEST_DSH_CONTROLLER` to the isolated controller's `lib/types` directory and `PI_ROVEWIRE_DIR` to the sibling Pi package. Run `ROVEWIRE_R3_E2E=1 npm test`. Require a passing line for each paired direction and inspect the path lists.
4. Separately verify streaming, questions, pausing, delivery, replay, refusal, saved bytes and the original DSH entry in a browser. Paired controller tests alone do not establish those results.

Use the Gateway's unchanged strict operation verifier to track missing routes. The historical version matrix is a separate check.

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

For the native Codex test, point `ROVEWIRE_CODEX_TEST_ROOT` at an isolated
native directory and run `npm --prefix packages/codex run test:real`. It uses
a loopback Responses service. The adapter writes first and releases. A second
app-server resumes the same thread and writes next. While it holds the thread,
the adapter must reject a competing submission without effect. After exit,
the original Reader detects the changed history, a stale send fails and the
adapter can continue. Each user message must occur exactly once.

For the CLI drivers, follow [native verification](../packages/cli-host/README.md#verify).
An installed CLI test requires an isolated environment. The Antigravity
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
