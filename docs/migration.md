# Pi and DSH import

The new repository started at `3fea4fd280a92c184661ae794633b64c95a077e9`
with its own Apache-2.0 license. The following merges add the source heads
as their second parents without rewriting their commits, authors or dates.

| Original main | Imported path | Source commit | Import merge | Tracked files |
| --- | --- | --- | --- | ---: |
| Rovewire/pi-Rovewire | `packages/pi` | `d0174272b111b7572727864cdf8743fee561ec87` | `ba00b9e0f912f6deae4b0d3665b14416da6a5685` | 62 |
| Rovewire/dsh-Rovewire | `packages/dsh` | `2ee5fdf5f950450609ce265265402a5856336105` | `982c241319636b1804d2f12c988f610d70691e09` | 144 |

Use a merge commit, not a squash or rebase, when landing this import.
From a full checkout run `bash scripts/verify-import.sh`. It checks the
actual parents, reachability and whole-tree identities **at import** so
subsequent changes can evolve independently. For pre-move history, use
`git log d017427 -- src/host.ts` or `git log 2ee5fdf -- src/dsh-host.ts`.
Old evidence files refer to the revisions and repository names at test time.

Only commits reachable from each source main were imported. Unmerged work,
GitHub issues, review threads, branch protections, secrets, release assets,
tags and external consumers are not migrated by a Git merge. Review those
and run [the acceptance checklist](acceptance.md) before retiring a source.
Do not use this import as evidence that any old repository can be deleted.

## What changed after import

- Each adapter keeps its npm identity, independent version and lockfile,
  exports and host-specific metadata. Repository, issue and homepage links
  point here. No workspace hoisting or shared runtime dependency was added.
- DSH's Web lab and paired test default to the adjacent `packages/pi`;
  `PI_ROVEWIRE_DIR` selects an explicit alternate Pi package root. The
  separate [Rovewire runtime](https://github.com/Rovewire/Rovewire)
  remains the source of the optional Gateway build.
- CI now runs from the correct package directory with a package-specific npm
  cache. Pi exercises its installed CLI and local provider; DSH checks
  licenses, advisories, the Rust probe, Cordis and both package targets.
  [Dependency-update settings](dependabot.yml.example) are an example only,
  not enabled automatically on the new repository.
- The former registry workflow is preserved only in Git history. Its OIDC
  permissions, release triggers and npm staging actions are not active here.
  No profile, credential, state or grant copying is part of this move.

## Application distribution handoff

Treat each validated archive as an independent input. A consuming application
can pin its package name, version, Git commit, SHA-256, target and required
host/peer versions. Verify those before unpacking, keep the matching license
and dependency notices, and retain the previous artifact for rollback.
Desktop DSH and Android x86_64 DSH are different archives with the **same**
npm name and version: never use just the filename as a cache key. No client
installer or registry cutover is implemented by this migration.

## Revision 3 cutover

Stop admissions, resolve outstanding request IDs on the original deployment and retain its private ledger. Stage the connectors and the Gateway together. Use new isolated R3 data directories. Confirm host.describe and workspace access before enabling writes. Keep historical data and revert the entire group together if a gate fails. Never replay an uncertain mutation into a different installation.
