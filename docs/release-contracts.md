# Windows x64 release contracts for 0.0.1

## Rebuild and verify

Use Node 24.9 or newer in the Node 24 line and npm. The independent builder
installs locked tools for common and the selected package with lifecycle
scripts disabled during installation. Run builds sequentially in a checkout
because they share common's build directory.

```sh
node scripts/validate-contracts.mjs
node --test scripts/validate-contracts.test.mjs
for id in codex claude-code antigravity dsh pi; do
  node scripts/build-adapter.mjs --adapter "$id" --platform windows --arch x64 --out dist
done
node scripts/build-catalog.mjs --out dist
node scripts/validate-contracts.mjs --catalog dist/catalog.json
diff -u catalog.json dist/catalog.json
```

Review any release change, including the digest and size of each artifact.
Update the root `catalog.json` from the reviewed output and commit it with
the changes. From a clean checkout run `node scripts/build-integration.mjs`.
It embeds the frozen catalog and discovery rules, so consumers can obtain
common without rebuilding five adapters. CI compares the frozen artifacts
with a fresh build. Publishing the assets under `adapters-v0.0.1` is a
separate release step.

The catalog builder checks each ZIP against its adjacent `.sha256`, package
manifest and required files. The build accepts only its deterministic ZIP
profile. It rejects alternate paths, link attributes and changed data before
extracting to a fresh directory. The builder exercises each entry with file
reads limited to the extracted tree. CLI argument checks and module loading
do not establish connection or chat qualification.

Pass `--qualifications matrix.json` to the catalog builder to set reviewed
qualification records keyed by adapter ID. Omitted IDs default to
`discoverable` with no qualified installations. For example,

```json
{
  "pi": {
    "status": "discoverable",
    "supported_installations": [],
    "reason": "Pending host acceptance"
  }
}
```

## Read-only discovery

Only execute the Windows x64 native rule set. The schemas reserve other
platforms and WSL. Treat every source as a candidate location. Never invoke
a candidate, shim, package manager or script during discovery.

* Bind `~`, `${USERPROFILE}` and `${LOCALAPPDATA}` to the target user's
  known folders. Enumerate only direct version files for Claude Code.
  WinGet entries are relative to the identified installed package.
  Check AppX publisher, publisher ID and architecture.
* For Codex bind `${target}` to `x86_64-pc-windows-msvc`. Resolve the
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
* Deduplicate by resolved file identity. An invalid candidate must not
  prevent checking other installations.

## Local host control

Import `validLaunchContract`, `validHostUpdateGrantsRequest` and
`validHostUpdateGrantsReply` from `@rovewire-labs/common/launch-contract`.
These validators check message shape and path syntax. Hosts must separately
verify local file identity, ownership, package containment and channel access.
The four CLI entries and the DSH Cordis plugin entry still use their existing
startup interfaces. The declared version identifies the target contract.

* Require native absolute paths and a loopback listener. Port 0 requests an
  ephemeral port. Report the assigned port before registration. Use the
  token file, never an inline credential. The optional control channel is a
  local Windows named pipe or an absolute Unix socket path.
* `workspaces` is a complete snapshot. Each grant has `workspace_id`,
  `path` and explicit peer ID lists `read`, `write`, `create`. An empty
  snapshot allows the handshake with no project enumeration or submission.
* Start at grants revision 0. Authenticate the control channel, match
  `host_ref` and `generation`, and compare `expected_grants_revision`
  with live state. Atomically replace all grants at the next revision.
  Acknowledge success with `op`, `host_ref`, `generation` and the applied
  `grants_revision`. Reject stale requests without mutation. Empty replacement
  revokes every grant. Check replies against the pending request before
  updating routing. This local operation leaves the R3 exchange unchanged.
