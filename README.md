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
- **Production release:** Run the same workflow manually with `dry_run=false`. Production runs push the release branch and publish GitHub Releases, and require the `ADAPTER_INDEX_SIGNING_KEY` secret whose public SPKI SHA-256 fingerprint matches `8547649765aaac7b4a39cd2117e1b557e99297179acd4f3115cc2f38947c4917` (`keys/adapter-index-public.pem`).
- **Config push dry run:** Pushing a change to `release.config.json` on `main` runs the workflow automatically, and the push trigger is always forced to `dry_run=true`.
- **Approval gate:** In repository **Settings > Environments**, create an environment named `release` and add **Required reviewers** (and restrict deployment branches to `main` if desired). Every run uses `environment: release`, so reviewers must approve the job before signing or publishing steps can use environment secrets.

### Versions and tags

`release.config.json` holds `{"base_version": "0.0.1", "notes": ""}`. Edit `base_version` manually only when positions 1–3 should change. The workflow computes the remaining three segments from the current date in `Asia/Shanghai` and existing remote tags, and records `last_release_version` in `release.config.json` on the release branch.

- `release_version` = `<base_version>.<YY>.<MMDD>.<N>`, for example `0.0.1.26.1224.1` on 2026-12-24.
- `adapter_version` is the same complete six-part `release_version`, for example `0.0.1.26.1224.1`; no trailing segment is truncated. Each numeric component has 1–6 digits and the launcher accepts 1–6 numeric components, with leading zeroes preserved in `MMDD`. Changing `base_version` to `1.2.3` makes both fields `1.2.3.26.1224.1`.
- The second release on the same Shanghai day uses `0.0.1.26.1224.2` for both fields; the next day resets `N` to 1 and both fields become `0.0.1.26.1225.1`. `N` is `max(existing N for that YY.MMDD) + 1` over remote tags (counting maximum suffix numbers, never tag counts), matching both current six-part tags and legacy tags ending in `YY.MMDD.N`.

Release tags:

| Tag | Purpose |
| --- | --- |
| `v<release_version>` | Aggregate initial-install release (5 fresh adapter ZIPs named `<id>-windows-x64-v<release_version>.zip`, `rovewire-integration-v<release_version>.zip`, `catalog.json`, `release-manifest.json`, `SHA256SUMS.txt`, bilingual changelogs). The release title is the bare `<release_version>`. Immutable once public. |
| `adapter-<id>-v<adapter_version>` | Per-adapter online update release holding `<id>-windows-x64-v<adapter_version>.zip`. The release title is `<id>-<release_version>`; both the tag and file name use the complete six-part version. |
| `adapter-index-v1` | Fixed, public (non-draft) pointer release holding signed `index.json`. Updated **last**, after all versioned assets are public, and never used as the previous-release tag for release notes. |

### Why version bumps use a release branch and a PR back to main

`scripts/build-integration.mjs` refuses a dirty git tree and embeds the current `HEAD` commit SHA into `integration.json`, and `scripts/build-updates.mjs` requires ZIP-embedded `adapter.json` to match the checked-in manifest. The workflow therefore bumps the five `package.json` / `adapter.json` pairs, regenerates `catalog.json` (whose `catalog_version`, `v<release_version>` artifact URLs, and digests match the new version), and commits those files on `release/v<release_version>`. It never pushes to `main` directly (respecting branch protection) and never force-pushes or pushes tags. When `dry_run=false` it pushes `release/v<release_version>` and opens a pull request titled `chore(release): sync adapter versions for <release_version>` back to `main`; merge that PR so `main` carries the latest `release_version`/`adapter_version` and `catalog.json` (or enable auto-merge on the PR if repository rules allow).

### Bilingual notes, manifest, and verification rules

- Release notes are grouped from Conventional Commits (`feat`, `fix`, `perf`, `docs`, and others). The Chinese summary calls **GitHub Models** (`POST https://models.github.ai/inference/chat/completions`, default model `openai/gpt-4o-mini`, overridable with `RELEASE_NOTES_MODEL`; the endpoint can be overridden with `RELEASE_NOTES_MODEL_URL`) using the built-in `GITHUB_TOKEN` and workflow permission `models: read`, with `Accept: application/json`. The response is read as text and then parsed as JSON; an `OK`/non-JSON or empty response is reported as a clear model error. If no token is available, the model errors, times out (60 s), or returns unusable content, generation logs a warning and falls back to rule-based Chinese H3 sections (`### 新功能`, `### 问题修复`, `### 其他改动`) without failing the release.
- The release page body (`release-notes.md`) starts with `**Languages / 语言：** [English](#release-notes-en) · [简体中文](#release-notes-zh)`. English notes anchored at `<a id="release-notes-en"></a>` come first and Simplified Chinese notes anchored at `<a id="release-notes-zh"></a>` come second; an ordered sections array makes adding another language straightforward. `CHANGELOG.md` (English) and `CHANGELOG.zh-CN.md` (Chinese) are attached as flat release assets and are **never auto-committed to main** (avoiding recursive workflow triggers and branch-protection conflicts).
- `release-manifest.json` (`schema_version: 1`) has top-level `repository`, `release_version`, `adapter_version`, `commit`, and `created_at`; the two version fields are the same complete six-part value. Its `packages` array lists **all release assets across their target `release_tag` values** (aggregate assets on `v<release_version>`, per-adapter update ZIPs on `adapter-<id>-v<adapter_version>`, and `index.json` on `adapter-index-v1`) with `name`, `kind`, `agent_id`, `os`, `arch`, `version`, `size_bytes`, `sha256`, `release_tag`, and `url`. Verification groups entries by `release_tag` and downloads each tag's assets to check `size_bytes` and `sha256`. The manifest never contains its own hash.
- `SHA256SUMS.txt` follows a non-circular rule: it lists the SHA-256 and file name of every staged payload file (5 fresh adapter ZIPs, integration ZIP, `catalog.json`, and both changelogs) **except `SHA256SUMS.txt` itself and `release-manifest.json`**. After writing `SHA256SUMS.txt`, the manifest records its checksum entry under `kind: 'checksums'`.
- Production publishing builds the 5 per-adapter releases and 1 aggregate release as **drafts**, downloads their assets back via `gh release download`, verifies every `sha256` and `size_bytes` against `release-manifest.json`, and only then marks all six non-draft. Finally it backs up any previous `adapter-index-v1` `index.json`, uploads the new `index.json` with `--clobber` to that public non-draft release, verifies the uploaded index, and opens the sync PR back to `main`.
