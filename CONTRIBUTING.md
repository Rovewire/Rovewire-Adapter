# Contributing to Rovewire Adapter

Thank you for contributing to `Rovewire-Adapter`. This repository hosts first-party local host connectors for [Rovewire](https://github.com/Rovewire/Rovewire), all speaking **Host Session revision 3 (`host_session_v1_r3`)**.

## Repository layout

```text
Rovewire-Adapter/
├── packages/
│   ├── session-exchange.ts                  # Shared R3 envelope, validation, pagination, and bounded projection helpers
│   ├── live-window.ts                       # Shared turn-scoped in-flight live window with hard byte/frame budgets
│   ├── manifest.ts                          # Shared Capability Manifest validation and narrowing
│   ├── operations.json                      # Synchronized R3 operation registry
│   ├── host-session-r3-{request,response}.schema.json
│   ├── contract-fixtures.json               # Shared cross-repo contract fixtures
│   ├── prepare.mjs                          # Pre-build/typecheck sync script into each package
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

1. **Single source of truth for shared R3 code:** Always edit shared files under `packages/*.ts` and `packages/*.json`. Never hand-edit generated copies inside `packages/<name>/src/`.
2. **No workspace hoisting:** Each package under `packages/<name>/` keeps its own `package.json`, `package-lock.json`, and `tsconfig*.json`. Do not add a root `package.json` or cross-package runtime dependency.
3. **Pure R3, capability-driven:** Do not add legacy R1/R2 fallback paths, compatibility switches, or host-name conditionals. Declare real capabilities honestly in your adapter's `Manifest` and fail closed on unsupported operations or incompatible host binaries.
4. **Official host interfaces only:** Never directly mutate another host's private SQLite databases, UI state stores, lock files, or user configuration files. Interact strictly through official host protocols, RPCs, or SDKs.
5. **Deterministic tests (no fixed `sleep`):** Synchronize asynchronous test steps with protocol events, barriers, or condition gates rather than fixed timers so results remain deterministic across operating systems and hardware.
6. **Cross-platform compatibility:** Consider Windows, macOS, and Linux path normalization, process termination, file locking, and binary discovery rules. Avoid shell string interpolation when spawning native host executables.
7. **Zero secrets and self-contained public docs:** Never commit credentials, tokens, private host directories, or real private user transcripts. Documentation and comments in this repository must be self-contained or link only to public `Rovewire` documentation (`https://github.com/Rovewire/Rovewire`).

## Local development and verification

Run checks inside each affected package (or all five when changing shared `packages/*` files):

```sh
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
for package in claude-code antigravity; do
  npm --prefix "packages/$package" ci --ignore-scripts
  npm --prefix "packages/$package" run typecheck
  npm --prefix "packages/$package" test
done
```

For real-host and paired Gateway qualification (using isolated temporary homes and loopback mock models), follow [docs/acceptance.md](docs/acceptance.md).

## Pull request checklist

- [ ] Shared `packages/*.ts` or schema edits have been verified across **all five** packages (`pi`, `dsh`, `codex`, `claude-code`, `antigravity`).
- [ ] Any new capability is reflected in the adapter `Manifest`, schema/fixtures, negative authorization/rejection tests, and package `README.md`.
- [ ] No credentials, private paths, or fixed `sleep` synchronization were introduced.
- [ ] `git diff --check` passes cleanly and CI workflows (`.github/workflows/{pi,dsh,codex,cli-hosts,dependency-policy}.yml`) pass.
- [ ] For new adapters, read and satisfy all requirements in [docs/adapter-authoring-guide.md](docs/adapter-authoring-guide.md).
