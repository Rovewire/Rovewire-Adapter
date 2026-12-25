# Adapter updates

Use the release workflow described in [README](README.md). Clients fetch
https://github.com/Rovewire/Rovewire-Adapter/releases/latest/download/index.json
and verify its Ed25519 signature before using any entry. For a known adapter ID
and a six-part numeric version, the only download location is
https://github.com/Rovewire/Rovewire-Adapter/releases/download/v<version>/<id>-windows-x64-v<version>.zip.
The bundled catalog pins the adapters shipped with the desktop build. A
supported adapter missing from that catalog can be installed using its signed
index entry. For its first offline install, put the matching signed
`index.json` beside the ZIP and select the ZIP in the desktop app.

Build one archive per registered adapter after updating the package and
adapter manifests. The [release registry](scripts/adapter-ids.mjs) currently
contains 15 adapter IDs.
Run scripts/sign-updates.mjs with the archive directory, a JSON plan keyed by
adapter ID (version and notes), and a new output directory. Supply the signing
key through ADAPTER_INDEX_SIGNING_KEY. The signing process verifies the archive
and sidecar, rejects version mismatches and signs the original size and SHA-256
without repacking. Verify the staged assets with scripts/verify-index.mjs
using index.json, keys/adapter-index-public.pem and the release directory.
Publish only after checking the draft downloads. Never replace a published ZIP.
Distribute overlapping trusted public keys before rotating the signing key.

The index envelope contains `payload` and `signature` (base64). The payload is JSON
with format `rovewire-windows-x64-r3-v1` and adapters keyed by ID. An entry binds
version, notes, size_bytes and sha256. The protocol permits no download URL,
entry point or command from the index. Packages use canonical stored ZIPs up to
64 MiB. Clients ignore unknown agents and never install updates automatically.
