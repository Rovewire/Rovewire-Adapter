# Rovewire Adapter

First-party host connectors for [Rovewire](https://github.com/Rovewire/Rovewire).
The [build registry](scripts/adapter-ids.mjs) lists **15 candidate adapters** for
Host Session revision 3 (`host_session_v1_r3`). Follow the setup guide for your
installed agent. Check the catalog for installation qualification and the live
manifest for available features. A registry entry alone establishes neither
release availability nor a working provider account.

| Setup guide | Agent ID | Native interface |
| --- | --- | --- |
| [Codex](packages/codex/README.md) | `codex` | Codex app-server |
| [Claude Code](packages/claude-code/README.md) | `claude-code` | Claude Code CLI |
| [Antigravity](packages/antigravity/README.md) | `antigravity` | Antigravity CLI |
| [DeepSeek Harness](packages/dsh/README.md) | `dsh` | DSH controller and Cordis |
| [Pi](packages/pi/README.md) | `pi` | Pi RPC |
| [ZCode](packages/zcode/README.md) | `zcode` | ZCode app-server |
| [Kimi Code](packages/kimi-code/README.md) | `kimi-code` | ACP |
| [OpenCode](packages/opencode/README.md) | `opencode` | ACP |
| [GitHub Copilot](packages/copilot/README.md) | `copilot` | ACP |
| [Hermes Agent](packages/hermes/README.md) | `hermes` | ACP |
| [MiniMax Code](packages/minimax-code/README.md) | `minimax-code` | ACP |
| [Cline](packages/cline/README.md) | `cline` | ACP |
| [Kilo](packages/kilo/README.md) | `kilo` | ACP |
| [Qoder](packages/qoder/README.md) | `qoder` | ACP |
| [Cursor Agent](packages/cursor/README.md) | `cursor` | ACP |

The ten candidates from ZCode through Cursor Agent share the
[session host](packages/session-host/). ZCode uses its own stdio
protocol and the other nine use the Agent Client Protocol (ACP). All adapters
use [common](packages/common/) for R3. Install the native host
separately. Adapter ZIPs exclude the host application, Gateway and Core.

## Documentation index

- [CLI connector setup](packages/cli-host/README.md) — installation, local grants and session recovery for Claude Code and Antigravity.
- [Managed host control](docs/managed-host-control.md) — registration, inventory, workspace access and shutdown.
- [Contributing guide](CONTRIBUTING.md) — repository layout, per-package build/test workflow, coding rules, and PR checklist.
- [Release contracts](docs/release-contracts.md) — discovery, launch, grant updates and independent Windows packages.
- [Native history windows](docs/native-history-windows.md) — source limits, cursor verification and qualification tests for every adapter.
- [Adapter authoring guide](docs/adapter-authoring-guide.md) — technical guide for implementing new Host Session R3 adapters (capability manifests, occupancy model, Reader/Writer process lifecycle, bounded live windows, interactions, and verification gates).
- [Local R3 acceptance](docs/acceptance.md) — paired real-Gateway and real-host acceptance procedures.
- [Migration notes](docs/migration.md) — import provenance and R3 cutover rules.
- Public protocol specification and compiled R3 schemas live in the main [`Rovewire`](https://github.com/Rovewire/Rovewire) repository under `docs/design/host-session-r3.md` and `docs/schemas/host-session-r3/`.

## Build from a fresh checkout

Use Node 24.17.0 or later in the Node 24 line and npm. From the repository
root, build common before installing any package that links to it.

```sh
node scripts/build-common.mjs
npm --prefix packages/session-host ci --ignore-scripts
npm --prefix packages/session-host test
```

These commands exercise the shared runtime and session host. See
[package checks](CONTRIBUTING.md#local-development-and-verification) for
the five compiled adapters and [archive builds](docs/release-contracts.md)
for individual adapter ZIPs and the standalone integration ZIP.

## Integration and verification

The Gateway authenticates each installation and enforces workspace grants
and read-only bindings. R3 requires 52 manifest entries, including disabled
operations. The two optional operations `mode.list` and `mode.select` expose
native session modes where available.

The agent supplies its permission presets and decides which tools run.
Rovewire relays native questions and the user's answers without applying
an extra tool policy or changing global defaults.

See [local acceptance](docs/acceptance.md) for isolated real-host runs. This repository and all first-party packages are licensed under [Apache-2.0](LICENSE).

## Automated releases (.github/workflows/release.yml)

The workflow assembles both targets on `ubuntu-24.04`. Windows x64 and ARM64
runners verify the staged archives with native Node 24.24.0 and run connector
fixtures. Both jobs must pass before publishing a single release.
Keep version bumps on the dedicated release branch. When runtime changes affect
archive bytes, follow the [catalog review steps](docs/release-contracts.md#rebuild-and-verify).

### How to trigger a release

- **Manual dry run (default):** In GitHub go to **Actions > Release adapters > Run workflow**, leave `dry_run` set to `true`, and optionally set `adapter_version_override` to a complete six-part release version (for example `0.0.1.26.1224.99`). The override is accepted **only** for dry runs. A dry run builds, tests, signs (with an in-memory ephemeral Ed25519 key), verifies hashes, and uploads a workflow artifact named `release-dry-run-<release_version>`. It **never** creates GitHub Releases, pushes branches or tags, or runs `gh release` write commands.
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

The workflow stages 15 ZIPs per architecture and the corresponding integration
ZIP, catalog and signed update index. Windows x64 keeps the original asset names.
Windows ARM64 uses `-windows-arm64-` ZIPs, `rovewire-integration-arm64-v<version>.zip`,
`catalog-arm64.json` and `index-arm64.json`. Both sets share `CHANGELOG.md`,
`SHA256SUMS.txt` and `release-manifest.json`.
The bilingual changelog is generated from Conventional Commits and published as the release body.
`SHA256SUMS.txt` covers the adapter ZIPs, integration ZIP, catalog, index and changelog.
The manifest also records the checksum file.
The workflow downloads the draft, compares every byte, verifies the signature and
checks the catalog, index and manifest before marking the release latest.
See [Adapter updates](ADAPTER-UPDATES.md) for the client contract.
