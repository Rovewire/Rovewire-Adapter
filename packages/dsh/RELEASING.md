# Packaging `@rovewire-labs/dsh-rovewire`

Run these commands inside `packages/dsh`. Work from a clean checkout for
each target. The repository validates tarballs locally and in CI. It does
not stage, approve or publish packages. A registry login is not required.

## Desktop

```sh
npm ci
npm run typecheck
npm run license:check
npm test
npm run pack:desktop
```

Use `dist/rovewire-labs-dsh-rovewire-<version>.tgz`. The desktop script
builds the entry and selects the explicit desktop prepack target. It
does **not** clean an existing `bin/relay-probe`. Never pack a desktop
artifact from a dirty Android build. In Linux/WSL CI, run
`bash ../../scripts/check-pack.sh dsh-desktop` instead of the final command
to exercise isolated installs with Cordis 4.1.0 and 4.2.0.

## Android development probe

The existing R0 artifact is **x86_64 only**. Use Linux npm (including WSL)
with Rust and Android NDK r27+; set `ANDROID_NDK_HOME` to the NDK root.
The [probe guide](docs/r0-probe-bridge.md) documents its ABI and transport.
Use a separate clean checkout so no desktop tarball remains in `dist/`.

```sh
npm ci
npm run prepublishOnly
cargo test --locked --manifest-path native/relay-probe/Cargo.toml
rustup target add x86_64-linux-android
mkdir -p bin
sh native/relay-probe/build.sh bin/relay-probe
bash ../../scripts/check-pack.sh dsh-android
ROVEWIRE_PACK_TARGET=android npm pack
```

Here `prepublishOnly` is the existing local clean, typecheck, license,
test and build script; it never contacts a publisher. Keep prepack
validation enabled. The executable must be ELF64 x86_64, use
`/system/bin/linker64` and have mode `0755` in the archive. Windows
npm cannot reliably preserve that mode. Inspect the generated archive
before use; do not label it as ARM64 or as an APK.
