# Publishing independent Windows x64 adapter updates

Keep the initial 0.0.1 release and its integration archive unchanged. The
following process applies to subsequent adapter updates compatible with R3.
Use a trusted checkout, reviewed build inputs and the normal adapter build
and smoke checks. Keep signing credentials outside the checkout.

1. Build the base ZIPs and their SHA-256 sidecars using scripts/build-adapter.mjs.
2. Prepare a release plan as JSON. Each key is an adapter ID. Each value contains
   a version string and plain-text notes (1 to 1000 characters). Include every
   current offer. Use three decimal version components of at most six digits
   with no leading zeroes. Only increase a version for a new artifact.
3. Run `node scripts/build-updates.mjs SOURCE_DIR PLAN_JSON NEW_OUTPUT_DIR`
   under Node 24 with the Ed25519 private PEM supplied on standard input by
   the signing environment. Never put credentials in arguments or logs.
   The tool verifies the input digests, archive profile and manifest, stamps
   both runtime manifests and signs the exact UTF-8 payload of index.json.
4. Verify and smoke-test each final ZIP. Upload each new
   `<id>-windows-x64-v<version>.zip` to its own immutable GitHub release
   tagged `adapter-<id>-v<version>`. For unchanged offers, verify the existing
   asset matches the signed size and digest. Never reuse a version for changed bytes.
5. After all assets are available, publish index.json under the stable
   `adapter-index-v1` release in Rovewire/Rovewire-Adapter. During replacement
   clients fall back to their built-in catalog. The signing key must match a
   public key already distributed in the desktop build. Roll out overlapping
   public keys before changing signing keys.

The index envelope contains payload and signature (base64). The payload is JSON
with format rovewire-windows-x64-r3-v1 and adapters keyed by ID. An entry binds
version, notes, size_bytes and sha256. The protocol permits no download URL,
entry point or command from the index. Packages use canonical stored ZIPs up to
64 MiB. Clients ignore unknown agents and never install updates automatically.
