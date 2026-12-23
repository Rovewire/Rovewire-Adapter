# Rovewire Adapter

First-party host connectors for [Rovewire](https://github.com/Rovewire/Rovewire).
This repository contains **five adapters** sharing [a dependency-free runtime](packages/common/README.md) implementing the sole **Host Session revision 3 (`host_session_v1_r3`)** contract. The Gateway, Core, and host applications are not bundled into any adapter.

| Package | Role | Entry points |
| --- | --- | --- |
| [Pi](packages/pi/README.md) | Exposes native Pi sessions to the local Gateway | `@rovewire-labs/pi-rovewire`, `./protocol`, `pi-rovewire serve` |
| [DSH](packages/dsh/README.md) | DSH requester, native host, and Cordis integration | `@rovewire-labs/dsh-rovewire`, `./client`, `./dsh-host`, `./package.json`, `cordis.patch.yml` |
| [Codex](packages/codex/README.md) | Official `codex app-server` connector (Reader + per-session Writer) | `@rovewire-labs/codex-rovewire`, `codex-rovewire` |
| [Claude Code](packages/claude-code/README.md) | Text sessions through the native Claude Code CLI | `claude-code-rovewire`, `runTurn` |
| [Antigravity](packages/antigravity/README.md) | Text sessions through the native Antigravity CLI | `antigravity-rovewire`, `runTurn` |

## Documentation index

- [CLI connector setup](packages/cli-host/README.md) — installation, local grants and session recovery for Claude Code and Antigravity.

- [Contributing guide](CONTRIBUTING.md) — repository layout, per-package build/test workflow, coding rules, and PR checklist.
- [Release contracts](docs/release-contracts.md) — discovery, launch, grant updates and independent Windows packages.
- [Adapter authoring guide](docs/adapter-authoring-guide.md) — technical guide for implementing new Host Session R3 adapters (capability manifests, occupancy model, Reader/Writer process lifecycle, bounded live windows, interactions, and verification gates).
- [Local R3 acceptance](docs/acceptance.md) — paired real-Gateway and real-host acceptance procedures.
- [Migration notes](docs/migration.md) — import provenance and R3 cutover rules.
- Public protocol specification and compiled R3 schemas live in the main [`Rovewire`](https://github.com/Rovewire/Rovewire) repository under `docs/design/host-session-r3.md` and `docs/schemas/host-session-r3/`.

## Build from a fresh checkout

Use Node 24 for all five packages (Pi also tests Node 22.19.0; DSH also tests Node 22.14.0).
Run these commands from the repository root. There is no shared install or workspace hoisting: each package owns its dependencies, TypeScript toolchain, and lockfile.

```sh
node scripts/build-common.mjs

npm --prefix packages/pi ci
npm --prefix packages/pi run typecheck
npm --prefix packages/pi run build
npm --prefix packages/pi test

npm --prefix packages/dsh ci
npm --prefix packages/dsh run typecheck
npm --prefix packages/dsh run license:check
npm --prefix packages/dsh test
npm --prefix packages/dsh run build

npm --prefix packages/codex ci --ignore-scripts
npm --prefix packages/codex run typecheck
npm --prefix packages/codex run build
npm --prefix packages/codex test

for package in claude-code antigravity; do
  npm --prefix "packages/$package" ci --ignore-scripts
  npm --prefix "packages/$package" run typecheck
  npm --prefix "packages/$package" test
done
```

Each adapter resolves the compiled `@rovewire-labs/common` through `file:../common`. Rebuild common after editing its sources or the registry and schemas. Only Claude Code and Antigravity use `packages/prepare.mjs --cli` to include their shared CLI host.

Run `node scripts/build-integration.mjs` from a clean checkout to produce and verify the [standalone integration ZIP](packages/common/README.md#integration-archive).

## Integration and verification

The Gateway authenticates every local connector and negotiates `host_session_v1_r3` (`method: "host_exchange"`, `revision: 3`). Capability routing is driven strictly by each installation's declared `Manifest` rather than host names. Device file transfer and per-session grants remain separate from message admission, and native host permissions remain authoritative.

See [local acceptance](docs/acceptance.md) for isolated real-host runs. This repository and all first-party packages are licensed under [Apache-2.0](LICENSE).
