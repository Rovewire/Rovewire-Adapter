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

## Automated releases (.github/workflows/release.yml)

Releases are built and verified by `release.yml` on `ubuntu-24.04` with Node 24. Ordinary pull requests keep the checked-in `0.0.1` adapter manifests and `catalog.json` unchanged so `common.yml` frozen-artifact comparisons continue to pass; version bumps happen only inside the release workflow on a dedicated branch.

### How to trigger a release

- **Manual dry run (default):** In GitHub go to **Actions > Release adapters > Run workflow**, leave `dry_run` set to `true`, and optionally set `adapter_version_override` to a complete six-part release version (for example `0.0.1.26.1224.99`). The override is accepted **only** for dry runs. A dry run builds, tests, signs (with an in-memory ephemeral Ed25519 key if `ADAPTER_INDEX_SIGNING_KEY` is unavailable), verifies hashes, and uploads a workflow artifact named `release-dry-run-<release_version>`. It **never** creates GitHub Releases, pushes branches or tags, or runs `gh release` write commands.
- **Production release:** Run the same workflow manually with `dry_run=false`. Production runs push the release branch and publish one GitHub Release, and require the `ADAPTER_INDEX_SIGNING_KEY` secret whose public SPKI SHA-256 fingerprint matches `8547649765aaac7b4a39cd2117e1b557e99297179acd4f3115cc2f38947c4917` (`keys/adapter-index-public.pem`).
- **Config push dry run:** Pushing a change to `release.config.json` on `main` runs the workflow automatically, and the push trigger is always forced to `dry_run=true`.
- **Approval gate:** In repository **Settings > Environments**, create an environment named `release` and add **Required reviewers** (and restrict deployment branches to `main` if desired). Every run uses `environment: release`, so reviewers must approve the job before signing or publishing steps can use environment secrets.

### Versions and tags

`release.config.json` holds `{"base_version": "0.0.1", "notes": ""}`. Edit `base_version` manually only when positions 1–3 should change. The workflow computes the remaining three segments from the current date in `Asia/Shanghai` and existing remote tags, and records `last_release_version` in `release.config.json` on the release branch.

- `release_version` = `<base_version>.<YY>.<MMDD>.<N>`, for example `0.0.1.26.1224.1` on 2026-12-24.
- `adapter_version` is the same complete six-part `release_version`, for example `0.0.1.26.1224.1`; no trailing segment is truncated. Each numeric component has 1–6 digits and the launcher accepts 1–6 numeric components, with leading zeroes preserved in `MMDD`. Changing `base_version` to `1.2.3` makes both fields `1.2.3.26.1224.1`.
- The second release on the same Shanghai day uses `0.0.1.26.1224.2` for both fields; the next day resets `N` to 1 and both fields become `0.0.1.26.1225.1`. `N` is `max(existing N for that YY.MMDD) + 1` over remote tags (counting maximum suffix numbers, never tag counts), matching both current six-part tags and legacy tags ending in `YY.MMDD.N`.

### Release assets and verification

One immutable release named `<release_version>` uses tag `v<release_version>`.
The workflow commits the version bump and rebuilt catalog on release/`v<release_version>`
before building the integration archive, which embeds that commit. After publication,
open a chore PR from that branch to main and merge it after CI passes. Sync merges
do not trigger another release build.

Each release includes the five Windows x64 adapter ZIPs, the integration ZIP,
catalog.json, signed index.json, CHANGELOG.md, SHA256SUMS.txt and release-manifest.json.
The English changelog is generated from Conventional Commits and published as the release body.
SHA256SUMS.txt covers the nine payloads. The manifest also records the checksum file.
The workflow downloads the draft, compares every byte, verifies the signature and
checks the catalog, index and manifest before marking the release latest.
See [Adapter updates](ADAPTER-UPDATES.md) for the client contract.
