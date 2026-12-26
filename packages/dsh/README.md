# DSH connector and requester

Run `node ../../scripts/build-common.mjs` from this directory before installing the adapter. Use Node.js 24 and run `npm ci`, `npm run typecheck`, `npm run build` and `npm test`.

The Cordis entry keeps the original DSH home page. Without a Gateway endpoint the panel displays setup information. Configure a local Gateway command or supply an authenticated attachment. The Gateway checks `host_session_v1_r3` and the connector handshake. Each session request uses `host_exchange` and numeric revision 3. The authenticated local envelope carries a peer, a token, revision 3 and a command. Never log the token.

Use `host.describe` and the bound profile to discover available operations. Workspace grants and `ROVEWIRE_R3_CONTROL_GRANTS` remain separate. DSH prompt admission uses a request journal. Reconnect with `request.lookup` before retrying an uncertain send. The native question and approval listeners retain priority over the default handler.

The requester delivers files through `file_transfer`. After full digest verification, a continuing session may obtain a grant for the fixed resource ID. Only the reference enters the message. A received file can outlive a refused prompt. Inline media limits remain separate from file delivery.

For an image in `message.submit`, the Gateway resolves the granted `resource_id` and supplies `media_type` and canonical base64 `data` in the local `resources` map keyed by content part `id`. The connector preserves text and image order. Each image needs exactly one matching entry. The connector accepts up to eight PNG, JPEG, WebP or GIF images, up to 8 MiB each and 16 MiB total after decoding. Stricter native attachment limits take precedence. Invalid submissions consume no prompt admission.

Leave `requestTimeoutMs` unset to allow 115 seconds for opening or restoring a session and 35 seconds for other R3 calls. Setting a value overrides both defaults. A settings change or queue edit can also require a cold start.

The loopback receiver accepts a four-byte big-endian JSON length, one JSON envelope and EOF. It reserves up to 24 MiB per frame against a shared 32 MiB budget until dispatch settles. The remote R3 request limit remains 64 KiB.

See [paired checks](../../docs/acceptance.md) and the [Gateway contract](https://github.com/Rovewire/Rovewire/blob/main/docs/design/host-session-r3.md). This is a local build. Distribution and publishing tasks are outside this workflow.
