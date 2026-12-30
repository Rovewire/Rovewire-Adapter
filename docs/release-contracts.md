# Windows x64 and ARM64 release contracts

The [build registry](../scripts/adapter-ids.mjs) defines 15 candidates.
Five use compiled packages and ten share the session host. The
[setup index](../README.md) maps each ID to its native interface. Build inventory,
installation qualification and publication are separate decisions.

## Rebuild and verify

Use Node 24.17.0 or later in the Node 24 line and npm. Run from the repository
root. The builder installs locked tools for common and each selected compiled
package with install scripts disabled. `--all` builds common once and processes
the registry in sequence. For one ZIP, replace `--all` with `--adapter <id>`.
Catalog generation requires the full set in the same output directory.

```sh
node scripts/validate-contracts.mjs
node --test --test-concurrency=1 scripts/*.test.mjs
node scripts/build-adapter.mjs --all --platform windows --arch x64 --out dist
node scripts/build-catalog.mjs --out dist
node scripts/validate-contracts.mjs --catalog dist/catalog.json
node scripts/build-adapter.mjs --all --platform windows --arch arm64 --out dist/arm64
node scripts/build-catalog.mjs --arch arm64 --out dist/arm64
node scripts/validate-contracts.mjs --arch arm64 --catalog dist/arm64/catalog.json
```

The catalog builder checks each ZIP against its adjacent `.sha256`, package
manifest and required files. The build accepts only its deterministic ZIP
profile. It rejects alternate paths, link attributes and changed data before
extracting to a fresh directory. The builder exercises each entry with file
reads limited to the extracted tree. CLI argument checks and module loading
do not establish connection or chat qualification.

Pass `--qualifications matrix.json` to the catalog builder to set reviewed
qualification records keyed by adapter ID. Omitted IDs default to
`discoverable` with no qualified installations. A `release_qualified`
record requires a nonempty `supported_installations` list.

```json
{
  "pi": {
    "status": "discoverable",
    "supported_installations": [],
    "reason": "Pending host acceptance"
  }
}
```

## Refresh the source catalogs

After rebuilding, run both comparisons from the repository root. These are
the checks used by [Common and integration archive](../.github/workflows/common.yml).

```sh
node scripts/validate-contracts.mjs --catalog dist/catalog.json --compare-frozen
node scripts/validate-contracts.mjs --arch arm64 --catalog dist/arm64/catalog.json --compare-frozen
```

If both pass, the source catalogs already match. If CI reports
`Rebuilt artifacts differ from catalog.json for codex`, check the command's
`--arch` flag. The error text says `catalog.json` for both architectures.

| Target | Generated catalog | Tracked snapshot |
| --- | --- | --- |
| Windows x64 | `dist/catalog.json` | `catalog.json` |
| Windows ARM64 | `dist/arm64/catalog.json` | `catalog-arm64.json` |

1. Compare each affected adapter's `artifacts` array with its tracked entry.
   Inspect the changed ZIP contents before accepting a new digest. A Codex
   lock probe fix should affect the Codex ZIPs on both architectures.
   A shared launcher change can affect all adapters.
2. Copy only the reviewed artifact changes into the matching snapshots.
   For a runtime-only fix, update `size_bytes` and `sha256` from each target's
   own build. Preserve `qualification` and `supported_installations`.
   Replacing entire files with default builder output can erase those records.
3. Run both comparisons again and inspect `git diff -- catalog.json catalog-arm64.json`.
   Include the changed snapshots in the code PR and list the adapters and
   architectures you verified.

The snapshots track the current source tree. Leave versions, tags and
published assets unchanged when refreshing them. To verify a published
download, use the catalogs attached to that release. The release workflow
regenerates both catalogs for each new tag.

## Archive layout

Each independent ZIP has `launch.mjs`, `adapter.json`, runtime `package.json`,
the license and compiled `node_modules/@rovewire-labs/common/` at its root.
Extract it as a unit. The [archive builder](../scripts/adapter-archive.mjs)
defines the remaining runtime files.

| Adapter family | Files next to the launcher |
| --- | --- |
| Compiled packages | `dist/` and any package-specific entry points and runtime dependencies |
| Session host | All top-level `packages/session-host/*.mjs` under `./session-host/`, including `index.mjs` and both protocol drivers. The test package, lockfile and test fixtures stay out of the ZIP. |

From a clean checkout, run `node scripts/build-integration.mjs` for x64 and
`node scripts/build-integration.mjs arm64` for ARM64. Each builds a separate
integration ZIP. It contains `integration.json`, the frozen catalog, one
discovery rule per candidate, the license and common's JavaScript exports
and type declarations. This includes the dedicated `/server` and `/journal`
subpaths. The adapter ZIP supplies the launcher and connector code.
Use the catalog and manifest for the version being inspected. Historical
archives may have a smaller adapter set.

## Read-only discovery

Use the Windows native rule set for the selected architecture. The schemas reserve other
platforms and WSL. Treat every source as a candidate location. Never invoke
a candidate, shim, package manager or script during discovery.

* Bind `~`, `${USERPROFILE}` and `${LOCALAPPDATA}` to the target user's
  known folders. Enumerate only direct version files for Claude Code.
  WinGet entries are relative to the identified installed package.
  Check AppX publisher, publisher ID and architecture.
* For Codex bind `${target}` to `x86_64-pc-windows-msvc` or `aarch64-pc-windows-msvc`. Resolve the
  platform package under the CLI's node_modules and the containing
  node_modules (hoisted), and check the CLI package itself. Try both
  vendor layouts at each root. The WinGet portable executable and Claude's
  version files have source-specific names. The identity executable denotes
  the public CLI name.
* Resolve npm globals and PATH shims to package metadata. Check package
  name and bin binding before accepting a shim. Apply exclusions to the
  original and resolved paths, case-insensitively. Reject DSH without its
  declared Node requirement. Pi's legacy namespace identifies a compatibility
  candidate only. Read `${version}` from current-version as a single validated
  version component. Reject separators, dot segments and resolved paths
  outside the release root. Never infer Pi identity from a filename alone.
* For session hosts, follow each rule's package, desktop and platform
  bindings. Resolve the actual CLI entry and retain its package root when
  required. The [installation module](../packages/session-host/installation.mjs)
  rechecks that selection before use.
* Deduplicate by resolved file identity. An invalid candidate must not
  prevent checking other installations.

## Local host control

Import `validLaunchContract`, `validHostUpdateGrantsRequest` and
`validHostUpdateGrantsReply` from `@rovewire-labs/common/launch-contract`.
These validators check message shape and path syntax. Hosts must separately
verify local file identity, ownership, package containment and channel access.
Every candidate uses the [managed host control contract](managed-host-control.md).
The Gateway starts the extracted `launch.mjs` over inherited private pipes.
The builder checks entry loading and invalid-frame rejection. Use native
acceptance tests to qualify an installation and provider separately.
