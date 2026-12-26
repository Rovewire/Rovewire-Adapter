# @rovewire-labs/common

This Node.js ESM package provides the Gateway wire protocol, transport and Host
Session revision 3 helpers. It uses only Node built-ins at runtime. Node 22.14
or newer is required.

From the repository root, run `node scripts/build-common.mjs` to install the
locked development tools and run type checking, build and tests. To run each
step separately from this package directory use the following commands.

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
```

Only the registry, request and response schemas, and test fixtures in the
parent directory are needed alongside this package. The build generates
`src/contract-data.ts`. Edit the JSON inputs to change the contract.

```js
import { GatewayTransport } from '@rovewire-labs/common/gateway-transport';
import { validRequest } from '@rovewire-labs/common/manifest';
```

The root exports the same API as the nine subpaths `gateway-transport`,
`gateway-wire`, `json`, `manifest`, `session-exchange`, `live-window`, `launch-contract`,
`workspace` and `contract-data`. Hosts can import `journal` and `server` separately.
The journal uses the built-in SQLite module.

## Request timeouts

The default R3 client timeout is 115 seconds for operations that can open
or restore a session, including a queue edit or settings change. Other R3
calls allow 35 seconds, including long polls of up to 25 seconds.
`requestTimeoutMs` sets a connection-wide override. A call's `timeoutMs`
takes precedence. After a write times out, check the original request ID
before submitting another write.

## Integration archive

From a clean repository checkout, run `node scripts/build-integration.mjs`.
The build uses Git, Node and npm. It verifies the frozen catalog, all 15
discovery rules and all entry points from a fresh extraction with
filesystem reads restricted to that extraction. The ZIP and its SHA-256 sidecar
are written to `dist/` at the repository root.

```sh
cd dist
sha256sum -c rovewire-integration-v*.zip.sha256
unzip rovewire-integration-v*.zip -d integration
```

Keep the extracted common directory intact. Load `common/dist/index.js` by file
URL or install the directory as a local package. No adapter or npm install is
needed to load the file directly. The Apache license is under `licenses/`.

`integration.json` identifies the source commit, package version and host
session revision. To reproduce `r3_contract_sha256`, parse operations.json,
host-session-r3-request.schema.json and host-session-r3-response.schema.json
in that order. Hash the UTF-8 bytes of `JSON.stringify([registry, requests, responses])`
with SHA-256, preserving object key order and omitting the trailing newline.
