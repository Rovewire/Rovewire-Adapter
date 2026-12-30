# Contributing to Rovewire Adapter

Thank you for contributing to `Rovewire-Adapter`. This repository hosts first-party local host connectors for [Rovewire](https://github.com/Rovewire/Rovewire), all speaking **Host Session revision 3 (`host_session_v1_r3`)**.

## Repository layout

```text
Rovewire-Adapter/
├── packages/
│   ├── common/                              # Gateway transport, R3 contracts, live windows, server and journal
│   ├── operations.json                      # Synchronized R3 operation registry
│   ├── host-session-r3-{request,response}.schema.json
│   ├── contract-fixtures.json               # Shared cross-repo contract fixtures
│   ├── prepare.mjs                          # Copies CLI host sources for Claude Code and Antigravity
│   ├── pi/                                  # Pi coding agent adapter (@rovewire-labs/pi-rovewire)
│   ├── dsh/                                 # DeepSeek Harness adapter (@rovewire-labs/dsh-rovewire)
│   ├── cli-host/                            # Shared TypeScript host for the two CLI connectors
│   ├── claude-code/                         # Claude Code CLI connector
│   ├── antigravity/                         # Antigravity CLI connector
│   ├── codex/                               # OpenAI Codex CLI / Desktop adapter (@rovewire-labs/codex-rovewire)
│   ├── session-host/                        # Shared Node 24 ES modules, native drivers and tests
│   └── <agent-id>/                          # Each session-host candidate owns adapter.json, discovery.json and README.md
├── scripts/                                 # Adapter IDs, managed launcher, packaging and verification
├── docs/
│   ├── adapter-authoring-guide.md           # Full guide to authoring and qualifying an R3 adapter
│   ├── acceptance.md                        # Real-Gateway and real-host local acceptance steps
│   ├── managed-host-control.md              # Private owner commands and host lifecycle
│   ├── release-contracts.md                 # Discovery, archives and catalog
│   └── migration.md                         # Import history and R3 cutover notes
└── .github/workflows/                       # Shared and package CI, dependency policy and release workflow
```

## Key engineering rules

1. Edit shared R3 helpers in `packages/common/src/`. Keep the JSON registry, schemas and fixtures in `packages/` synchronized with [Rovewire](https://github.com/Rovewire/Rovewire). The build generates `contract-data.ts`.
2. Keep installs local to each npm package. Use `file:../common` for the shared runtime. The ten session-host candidates share one test package and use Node built-ins and common at runtime. Keep their driver modules in `packages/session-host/` and avoid dependencies on other adapters.
3. Route R3 capabilities by manifest and live state. Declare the 52 required entries even when disabled. Omit unsupported optional mode controls. Keep host-specific translation in the driver.
4. Use official host protocols, RPCs or SDKs. Preserve native presets, approval choices and user responses. Never add a tool policy, answer for the user, change global defaults or edit private host stores and locks. Keep transport authentication, grant checks and read-only routing intact.
5. Synchronize tests with events, barriers or observed conditions. Avoid fixed sleeps.
6. Account for Windows, macOS and Linux paths, process termination, locks and binary discovery. Spawn executables directly with argument arrays.
7. Keep credentials, tokens, private paths and user transcripts out of the repository. Use self-contained explanations or public documentation.

## Local development and verification

Use Node 24.17.0 or later in the Node 24 line. Start at the repository root.
Rebuild common after editing its sources or contract inputs. Run the affected
suites in sequence. Shared R3 changes require both the session-host suite and
the five compiled adapters.

```sh
node scripts/build-common.mjs

# One shared suite for all ten session-host candidates
npm --prefix packages/session-host ci --ignore-scripts
npm --prefix packages/session-host test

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

Even a one-line runtime fix can change both Windows ZIPs. If you change
packaged code, dependencies, manifests or the launcher, [rebuild both
architectures](docs/release-contracts.md#rebuild-and-verify) before opening
the PR. A source catalog refresh does not require a release.
For native installations and paired Gateway runs, follow
[local acceptance](docs/acceptance.md). Record simulated providers and
real accounts separately.

## Pull request checklist

- [ ] Shared changes cover both runtime paths and the [full candidate registry](scripts/adapter-ids.mjs).
- [ ] New capabilities have manifest, schema, fixture and setup documentation coverage, including tests for unsupported operations, stale revisions and unauthorized writes.
- [ ] Permission and interaction changes preserve native choices and send only the user's selected response.
- [ ] No credentials, private paths, or fixed `sleep` synchronization were introduced.
- [ ] For changed ZIPs, [refresh the source catalogs](docs/release-contracts.md#refresh-the-source-catalogs) in the same PR. Check `catalog.json` (x64) and `catalog-arm64.json` (ARM64) with `--compare-frozen` and preserve reviewed qualifications.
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
- Set `N` to one more than the highest tagged sequence for that Shanghai date. Start at 1 when there are no matching tags.
- Release tags are immutable once published. If a release has a defect, publish a new release with the next sequence number instead of overwriting an existing tag or release.

### Adapter package versions and release tags

All adapter-facing versions use the same complete six-part `release_version`.
This covers `adapter.json`, the runtime `package.json`, the catalog version and
artifact URLs, both signed update indexes, ZIP names and manifest `adapter_version`.
The builder generates the runtime package metadata for session-host candidates
from each adapter descriptor. The shared test package has its own version.
Each component has 1–6 digits and the launcher accepts 1–6 numeric components.

- `release_version` and `adapter_version` are the same complete six-part value (`0.0.1.26.1224.1`), shown on the release page and recorded in `release-manifest.json`.
- Use the tag `v<release_version>`. Installation and updates use the same immutable ZIP for each adapter and architecture. See [Adapter updates](ADAPTER-UPDATES.md).
- Each ZIP places `launch.mjs` and `adapter.json` at its root. The [archive layout](docs/release-contracts.md#archive-layout) depends on the runtime. Keep the manifest and checksums consistent with the exact files staged.

### Release workflow safety

- Release workflow: `.github/workflows/release.yml` (manual `workflow_dispatch` on main for production releases with `dry_run=false`; pushes that change `release.config.json` only run a dry-run build and verification).
- Signing key: the Ed25519 private key for `index.json` and `index-arm64.json` lives only in the GitHub Actions secret `ADAPTER_INDEX_SIGNING_KEY`. Never commit private keys or print them in logs. The public verification key is stored in `keys/adapter-index-public.pem`.
- The release workflow tests the signed packages on Windows x64 and ARM64, creates one draft, downloads the uploaded assets back from GitHub to verify their SHA-256 digests, and only publishes them after verification succeeds.

### Automated release notes

Write Conventional Commit subjects in English. The workflow groups them into CHANGELOG.md with short hashes and available PR links. The same text appears on the release page.
