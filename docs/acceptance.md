# Migration acceptance

Start from one clean commit of this repository. Record its SHA, Node/npm
versions, host versions, OS, architecture, matching Gateway revision and
artifact hashes. Use isolated test profiles, temporary state directories and
local model fixtures. Do not reuse a person's credentials, session database
or provider. Report skipped steps separately from passes.

## Automated smoke checks

Run the [two package builds](../README.md#build-from-a-fresh-checkout) first.
On Linux or WSL, from the repository root:

```sh
bash scripts/verify-import.sh
npm --prefix packages/pi run test:real
bash scripts/check-pack.sh pi
bash scripts/check-pack.sh dsh-desktop
```

The Pi tests use the installed Pi 1.8.0 CLI with a loopback provider.
The pack checks use fresh consumer directories, not imports from the source
checkout. Desktop must be checked **before** building the Android probe in
that checkout. For the optional Android target, follow the
[NDK instructions](../packages/dsh/RELEASING.md#android-development-probe),
then run `bash scripts/check-pack.sh dsh-android` from the root. A package
check is not a device run.

The explicit Pi command enables its real CLI tests on both Linux and Windows. Run `npm run pack:desktop` inside a clean `packages/dsh`.
Do not reuse Windows-installed node_modules from a Linux or WSL checkout.

## Paired stack (Linux or WSL)

For a manual DSH workflow run, enter a full reviewed runtime commit SHA in
`gateway_revision`. This requires anonymous read access to that runtime commit.
Leaving it empty skips the paired job. The installed DSH controller remains
a separate host check.

Use an independent checkout on a native Linux filesystem. Build both adapters
with the same Node version. From `packages/dsh`, set
`ROVEWIRE_OWNED_REVISION` to the exact reviewed [runtime](https://github.com/Rovewire/Rovewire)
commit to test. Use a Rust toolchain supporting that runtime. Run:

```sh
: "${ROVEWIRE_OWNED_REVISION:?set the Gateway Git SHA first}"
export ROVEWIRE_OWNED_REVISION
bash native/owned-gateway/build.sh
ROVEWIRE_RUN_OWNED_E2E=1 node --test .test-dist/tests/owned-gateway-e2e.test.js
ROVEWIRE_RUN_PI_HOST_E2E=1 ROVEWIRE_PI_HOST_STRICT_ARTIFACT=1 \
  node --test .test-dist/tests/pi-host-e2e.test.js
```

This uses the built sibling Pi package by default, not the old checkout.
All runs stage fresh binaries and unmodified adapter code. The strict flag remains a supported alias for enabling the Pi stack. For **separate**
experimental coverage, explicitly set `ROVEWIRE_R2_E2E=1` and point
`ROVEWIRE_TEST_DSH_CONTROLLER` at the installed session controller's
`lib/types` directory. Follow the [paired R2 and controller checks](../packages/dsh/README.md#experimental-session-revision-2).
Install the host's platform-specific native dependencies too: for example,
DSH 0.3.0-rc.2 on Linux x64 needs its system add-on for JSONL file locks.
An install with optional dependencies omitted can fail persistence tests
before the adapter is exercised. Do not report a filtered or skipped case
as a passed host test.

## Host and device gate

| Area | What to verify |
| --- | --- |
| Pi CLI and history | Start the packaged bin under the Gateway supervisor with a temporary token file. Discover and reopen the **same** isolated native session, page history, submit once and check live then committed output. A read-only grant must not submit. |
| Pi recovery | Exercise busy refusal, cancel with actual abort evidence, lose a receipt, reconnect and restart. Lookup must not execute twice. Stop the Gateway, then reauthenticate before resuming. Verify disabled Pi causes no provider call. |
| DSH installation | Install the desktop archive into a disposable DSH profile. Check the bundle patch, the client and the executor entry. Attach to an authenticated shared Gateway. Disable and re-enable the plugin: close its listener and leases, retain user state and leave the shared Gateway running. |
| DSH legacy | With R2 off, test the negotiated legacy requester and native session routes separately. Verify workspace/profile limits, history, retrying a lost receipt with the same ID, native cancel, and grant withdrawal after reconnect. The remote operation must stop working after revocation. |
| Optional revision 2 | Enable only on a matching Gateway and host. Verify open, live output, recovery and cancellation; remove grants or replace the endpoint and confirm stale bindings cannot act. Disable the option and recheck the legacy path. |
| Platform | A Windows browser lab, a Windows-native paired stack and an Android device run are distinct results. On Android, test only a supported ABI. Record any host-specific compatibility overlay and preserve the previous install for rollback. |

See [DSH host takeover](../packages/dsh/docs/p2-dsh-session-takeover.md),
[Pi host semantics](../packages/pi/README.md#what-works-locally) and the
[historical real-chain evidence](../packages/dsh/docs/dsh2pi-real-chain-acceptance.md).
Do not include private paths, session contents, prompts, tokens or credentials
in shared logs.
