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
Both private packages use the shared `packages/session-exchange.ts` source. Build them locally from this checkout.

## Integration and verification

The Gateway authenticates both session connectors. Its only session contract is `host_exchange` with revision 2 and `host_session_v1_r3`. Device file transfer and per-session grants are separate from message admission. Keep native DSH and Pi permissions in force.

See [local acceptance](docs/acceptance.md). The repository and both packages use [Apache-2.0](LICENSE).

## Host Session revision 3

The three packages build the same closed requests, replies, live window and capability registry. Build Pi, DSH and [Codex](packages/codex/README.md) alongside the matching Gateway. Pair only after a successful revision 3 handshake. See [acceptance](docs/acceptance.md) for the test environments.
