# Publishing Windows x64 adapter updates

Automated releases normally run through [release.yml](.github/workflows/release.yml)
(`Release adapters` in GitHub Actions). It computes the complete six-part release
version and uses the same value for `adapter_version`, bumps manifests on a
release branch, rebuilds fresh initial-install ZIPs and `catalog.json`, runs the test gates, signs the
update index via stdin, builds and verifies draft releases, publishes them, and
updates the fixed `adapter-index-v1` index **last** (see README.md under
"Automated releases").

The baseline `0.0.1` manifests and `catalog.json` remain untouched on ordinary
pull requests. The manual procedure below is retained only for exceptional,
reviewed manual signing outside the release workflow. Use a trusted checkout,
reviewed build inputs and the normal adapter build and smoke checks. Keep
signing credentials outside the checkout and pass the private key on stdin.

1. Bump package and manifest versions to the complete release version
   (for example with `node scripts/bump-version.mjs --adapter-version 0.0.1.26.1224.1`)
   and regenerate `catalog.json`, committing on a release branch so the git tree
   is clean. For local unsigned test fixtures only, build the source ZIPs into a
   fresh source directory using scripts/build-adapter.mjs (it also writes the
   adjacent `.zip.sha256` sidecars).
2. Prepare a release plan as JSON. Each key is an adapter ID. Each value contains
   a `version` string and plain-text `notes` (1 to 1000 characters). Include every
   current offer. Use the complete six-part numeric version, with one to six
   digits in each component and leading zeroes preserved (for example
   `0.0.1.26.0105.1`); `adapter_version` equals that full version.
3. For real signing, use the stdin wrapper so the private PEM never appears in
   shell arguments, process listings, or files:
   `ADAPTER_INDEX_SIGNING_KEY=... node scripts/sign-updates.mjs SOURCE_DIR PLAN_JSON NEW_OUTPUT_DIR`
   (or run `node scripts/build-updates.mjs SOURCE_DIR PLAN_JSON NEW_OUTPUT_DIR`
   under Node 24 with the Ed25519 private PEM supplied on standard input).
   `NEW_OUTPUT_DIR` must be a path that does not exist yet inside an existing
   parent directory. The tool verifies input digests, archive profile and
   manifest, stamps runtime manifests, and signs the exact UTF-8 payload of
   `index.json`. For dry-run tests without the secret, add `--ephemeral-key
   --public-key-out <public.pem>` to generate a one-off keypair in memory and
   verify with `scripts/verify-index.mjs INDEX_JSON PUBLIC_PEM ZIP_DIR [FRESH_DIR]`.
4. Verify and smoke-test each final ZIP. Upload each new
   `<id>-windows-x64-v<version>.zip` (where `<version>` is the complete six-part
   version) to its own immutable GitHub release tagged
   `adapter-<id>-v<version>` and titled `<id>-<version>`. Never reuse a published
   version for changed bytes.
5. Create draft releases, download assets back and verify SHA-256 digests, then
   make those releases public. **Last**, publish `index.json` under the stable
   `adapter-index-v1` release in Rovewire/Rovewire-Adapter as a public non-draft
   release (`gh release upload adapter-index-v1 <dir>/index.json --clobber`).
   Keeping `index.json` last guarantees every URL it points to is already
   downloadable. The signing key must match a public key already distributed in
   the desktop build (`keys/adapter-index-public.pem`). Roll out overlapping
   public keys before changing signing keys.

The index envelope contains `payload` and `signature` (base64). The payload is JSON
with format `rovewire-windows-x64-r3-v1` and adapters keyed by ID. An entry binds
version, notes, size_bytes and sha256. The protocol permits no download URL,
entry point or command from the index. Packages use canonical stored ZIPs up to
64 MiB. Clients ignore unknown agents and never install updates automatically.
