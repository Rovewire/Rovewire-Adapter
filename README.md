# Rovewire Adapter

First-party connectors for [Rovewire](https://github.com/Rovewire/Rovewire).
This repository contains **two independently built packages**. The Gateway,
Core and host applications are not bundled into either adapter.

| Package | Role | Entry points |
| --- | --- | --- |
| [Pi](packages/pi) | Exposes native Pi sessions to the local Gateway | `@rovewire-labs/pi-rovewire`, `./protocol`, `pi-rovewire serve` |
| [DSH](packages/dsh) | DSH requester, native host and Cordis integration | `@rovewire-labs/dsh-rovewire`, `./client`, `./dsh-host`, `./package.json`, `cordis.patch.yml` |

## Build from a fresh checkout

Use Node 24 for both packages. Pi also tests Node 22.19.0; DSH tests 22.14.0.
Run these commands from the repository root. There is no shared install or
hoisting: each package owns its versions, TypeScript toolchain and lockfile.

```sh
npm --prefix packages/pi ci
npm --prefix packages/pi run typecheck
npm --prefix packages/pi run build
npm --prefix packages/pi test

npm --prefix packages/dsh ci
npm --prefix packages/dsh run typecheck
npm --prefix packages/dsh run license:check
npm --prefix packages/dsh test
npm --prefix packages/dsh run build
```

Run commands in each package's own guide from that package directory.
For a local Pi archive, run `npm pack` inside `packages/pi` after building.
Inside `packages/dsh`, use `npm run pack:desktop` for a clean desktop build.
Plain DSH `npm pack` requires a compiled Android **x86_64** development
probe and Linux npm, not a Windows or ARM64 substitute.
See [DSH packaging](packages/dsh/RELEASING.md).

## Integration and verification

Host sessions, permissions and data remain with their respective hosts.
The Pi process exposes a local connector, not a second Gateway. DSH can
attach to an authenticated Gateway supplied by its host. The experimental
revision 2 route is still opt-in, not a new default.
[Migration notes](docs/migration.md) record the original histories, paths
and application-distribution handoff. [Acceptance checks](docs/acceptance.md)
separate package smoke tests from a real paired stack and device testing.

The workflows validate builds and archives; none publishes to npm or
creates a release. The repository and both packages use [Apache-2.0](LICENSE).
