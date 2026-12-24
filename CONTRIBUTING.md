# Contributing to Rovewire Adapter

Thank you for contributing to `Rovewire-Adapter`. This repository hosts first-party local host connectors for [Rovewire](https://github.com/Rovewire/Rovewire), all speaking **Host Session revision 3 (`host_session_v1_r3`)**.

## Repository layout

```text
Rovewire-Adapter/
├── packages/
│   ├── common/                              # Gateway transport, R3 contracts, live windows and shared tests
│   ├── operations.json                      # Synchronized R3 operation registry
│   ├── host-session-r3-{request,response}.schema.json
│   ├── contract-fixtures.json               # Shared cross-repo contract fixtures
│   ├── prepare.mjs                          # Copies CLI host sources for Claude Code and Antigravity
│   ├── pi/                                  # Pi coding agent adapter (@rovewire-labs/pi-rovewire)
│   ├── dsh/                                 # DeepSeek Harness adapter (@rovewire-labs/dsh-rovewire)
│   ├── cli-host/                            # Shared R3 server and journal for text CLI connectors
│   ├── claude-code/                         # Claude Code CLI connector
│   ├── antigravity/                         # Antigravity CLI connector
│   └── codex/                               # OpenAI Codex CLI / Desktop adapter (@rovewire-labs/codex-rovewire)
├── docs/
│   ├── adapter-authoring-guide.md           # Full guide to authoring and qualifying an R3 adapter
│   ├── acceptance.md                        # Real-Gateway and real-host local acceptance steps
│   └── migration.md                         # Import history and R3 cutover notes
└── .github/workflows/                       # Independent CI workflows per package + dependency policy
```

## Key engineering rules

1. **Single source of truth for shared R3 code:** Always edit shared files under `packages/common/src/` and `packages/*.json`. The build generates `contract-data.ts` from the registry and schemas.
2. **No workspace hoisting:** Each package under `packages/<name>/` keeps its own `package.json`, `package-lock.json`, and `tsconfig*.json`. Do not add a root `package.json` or a runtime dependency on another adapter. Use `file:../common` for the shared runtime.
3. **Pure R3, capability-driven:** Do not add legacy R1/R2 fallback paths, compatibility switches, or host-name conditionals. Declare real capabilities honestly in your adapter's `Manifest` and fail closed on unsupported operations or incompatible host binaries.
4. **Official host interfaces only:** Never directly mutate another host's private SQLite databases, UI state stores, lock files, or user configuration files. Interact strictly through official host protocols, RPCs, or SDKs.
5. **Deterministic tests (no fixed `sleep`):** Synchronize asynchronous test steps with protocol events, barriers, or condition gates rather than fixed timers so results remain deterministic across operating systems and hardware.
6. **Cross-platform compatibility:** Consider Windows, macOS, and Linux path normalization, process termination, file locking, and binary discovery rules. Avoid shell string interpolation when spawning native host executables.
7. **Zero secrets and self-contained public docs:** Never commit credentials, tokens, private host directories, or real private user transcripts. Documentation and comments in this repository must be self-contained or link only to public `Rovewire` documentation (`https://github.com/Rovewire/Rovewire`).

## Local development and verification

Run checks inside each affected package (or all five when changing shared `packages/*` files):

```sh
node scripts/build-common.mjs

# Pi
npm --prefix packages/pi ci
npm --prefix packages/pi run typecheck
npm --prefix packages/pi run build
npm --prefix packages/pi test

# DSH
npm --prefix packages/dsh ci
npm --prefix packages/dsh run typecheck
npm --prefix packages/dsh run license:check
npm --prefix packages/dsh test
npm --prefix packages/dsh run build

# Codex
npm --prefix packages/codex ci --ignore-scripts
npm --prefix packages/codex run typecheck
npm --prefix packages/codex run build
npm --prefix packages/codex test

# Text CLI connectors (test runs the build)
npm --prefix packages/cli-host ci --ignore-scripts
npm --prefix packages/cli-host run typecheck
for package in claude-code antigravity; do
  npm --prefix "packages/$package" ci --ignore-scripts
  npm --prefix "packages/$package" run typecheck
  npm --prefix "packages/$package" test
done
```

For real-host and paired Gateway qualification (using isolated temporary homes and loopback mock models), follow [docs/acceptance.md](docs/acceptance.md).

## Pull request checklist

- [ ] Shared `packages/common/src/` or schema edits have been verified across **all five** packages (`pi`, `dsh`, `codex`, `claude-code`, `antigravity`).
- [ ] Any new capability is reflected in the adapter `Manifest`, schema/fixtures, negative authorization/rejection tests, and package `README.md`.
- [ ] No credentials, private paths, or fixed `sleep` synchronization were introduced.
- [ ] `git diff --check` passes cleanly and CI workflows (`.github/workflows/{common,pi,dsh,codex,cli-hosts,dependency-policy}.yml`) pass.
- [ ] For new adapters, read and satisfy all requirements in [docs/adapter-authoring-guide.md](docs/adapter-authoring-guide.md).

## Release versioning and automated releases

All Rovewire product releases use a six-part release version:

```text
<super-major>.<major>.<minor>.<YY>.<MMDD>.<N>
```

| Position | Meaning | How it is set |
| --- | --- | --- |
| 1 | Super-major version (new generation / fundamental changes) | Manually via `base_version` in `release.config.json` |
| 2 | Major version (large feature milestones) | Manually via `base_version` in `release.config.json` |
| 3 | Minor version (small feature or maintenance milestones) | Manually via `base_version` in `release.config.json` |
| 4 | Release year as two digits (`YY`, e.g. `26` for 2026) | Automatic from the release date in `Asia/Shanghai` |
| 5 | Month and day (`MMDD`, e.g. `1224` for December 24) | Automatic from the release date in `Asia/Shanghai` |
| 6 | Sequence number of that day's release (1, 2, ...) | Automatic: highest `N` already tagged for that day + 1 |

Examples with `base_version` set to `0.0.1`:

- First release on 2026-12-24: `0.0.1.26.1224.1`
- Second release on 2026-12-24: `0.0.1.26.1224.2`
- First release on 2026-12-25: `0.0.1.26.1225.1`

Rules:

- Only edit `base_version` in `release.config.json` when you want to advance positions 1–3. Positions 4–6 are computed by the GitHub Actions release workflow; never edit or hardcode dates or daily counters manually.
- Sequence number `N` is counted from existing release tags for the current date, so releases on different days never collide and re-running a release on the same day never reuses a published version.
- Release tags are immutable once published. If a release has a defect, publish a new release with the next sequence number instead of overwriting an existing tag or release.

### Adapter package versions and release tags

All adapter-facing versions use one complete six-part numeric version: `adapter.json` `version`, `package.json` `version`, `catalog.json` `catalog_version` and artifact URLs, the signed update index payload `version`, update ZIP names, and manifest `adapter_version` all equal `release_version`. Each component has 1–6 digits and the launcher accepts 1–6 numeric components; the normal form is `<super-major>.<major>.<minor>.<YY>.<MMDD>.<N>`, for example `0.0.1.26.1224.1`. No trailing version fragment is truncated or reused.

- `release_version` and `adapter_version` are the same complete six-part value (`0.0.1.26.1224.1`), shown on the release page and recorded in `release-manifest.json`.
- Initial installation (`catalog.json`) points at the latest versioned aggregate release tag `v<release_version>`, with artifact URL `https://github.com/Rovewire/Rovewire-Adapter/releases/download/v<release_version>/<id>-windows-x64-v<release_version>.zip`. The checked-in development baseline remains `0.0.1` and its catalog keeps the legacy `adapters-v0.0.1` URLs, so ordinary pull requests still match the frozen catalog without setting release environment variables. Once a release is published, its tag and ZIP assets are never overwritten, keeping the SHA-256 digests pinned in portable builds valid forever.
- Online update packages for each adapter are attached as flat assets to per-adapter tags `adapter-<id>-v<adapter_version>` with asset name `<id>-windows-x64-v<adapter_version>.zip`; both the tag and file name use the same six-part value. The signed update index payload records that same six-part `version`. The index is published to the fixed release tag `adapter-index-v1` **after** the new update ZIP releases are public, so the index never points at a not-yet-downloadable file.
- The aggregate release tag is `v<release_version>` and its release title is the bare `<release_version>`. Each per-adapter release title is `<id>-<release_version>`. Aggregate assets include the five `<id>-windows-x64-v<release_version>.zip` files, `rovewire-integration-v<release_version>.zip`, `catalog.json`, `release-manifest.json`, `SHA256SUMS.txt`, `CHANGELOG.md` (English), and `CHANGELOG.zh-CN.md` (Simplified Chinese).
- Release archives are flat: each adapter ZIP unpacks directly to `launch.mjs`, `adapter.json`, `dist/`, and `node_modules/` without nested ZIP archives. The release asset list also includes `release-manifest.json` (indexing every file name, size, SHA-256, URL, and version) and `SHA256SUMS.txt`.

### Release workflow safety

- Release workflow: `.github/workflows/release.yml` (manual `workflow_dispatch` for production releases with `dry_run=false`; pushes that change `release.config.json` only run a dry-run build and verification).
- Signing key: the Ed25519 private key for `index.json` lives only in the GitHub Actions secret `ADAPTER_INDEX_SIGNING_KEY`. Never commit private keys or print them in logs. The public verification key is stored in `keys/adapter-index-public.pem`.
- The release workflow builds draft releases first, downloads the uploaded assets back from GitHub to verify their SHA-256 digests, and only publishes them after verification succeeds.
### Automated release notes (English commits to Chinese + English notes)

Release notes are generated automatically by GitHub Actions. You do not need to write release notes by hand, but commit messages and PR titles should follow **Conventional Commits** (`feat:`, `fix:`, `perf:`, `refactor:`, `docs:`, `chore:`, etc.) in English so commits can be grouped accurately.

How the automation works:

1. **Collect commits and PRs:** The workflow collects all commits since the previous published release tag and their associated pull request numbers and links.
2. **Build English release notes:** Commits are grouped by Conventional Commits prefix (Features, Bug Fixes, Performance, Documentation, Maintenance) with short commit hashes and PR links preserved.
3. **Produce the Chinese notes automatically:** The workflow calls **GitHub Models** (enabled via the built-in `models: read` workflow permission using `GITHUB_TOKEN`, so no separate paid API key secret is required) to translate and summarize the English notes into clear Simplified Chinese. Trivial maintenance commits (such as formatting or typo-only changes) are merged into one summary bullet, while user-facing features and fixes are highlighted with their PR references.
4. **Release page layout and artifacts:** The published release body starts with the language index `**Languages / 语言：** [English](#release-notes-en) · [简体中文](#release-notes-zh)`, then lists the ordered sections: English notes anchored at `<a id="release-notes-en"></a>` first, Simplified Chinese notes anchored at `<a id="release-notes-zh"></a>` second. Modeling the body as an ordered sections array makes adding another language a single extra section. `CHANGELOG.md` contains the English notes and `CHANGELOG.zh-CN.md` the Chinese notes; both are attached to the release for download. The workflow writes these as release artifacts and does not auto-commit changelogs back to `main` (avoiding recursive workflow triggers and branch-protection issues).
5. **Non-blocking fallback:** Release notes generation never blocks a release. If the GitHub Models endpoint is rate-limited, times out, or is unavailable, the workflow automatically falls back to a rule-based Chinese template with the grouped English commit entries so the release still completes.
