# DSH connector and requester

Build from this repository with Node.js 24. From `packages/dsh`, run `npm run typecheck`, `npm run build` and `npm test` with the locked development dependencies installed. Both packages copy the shared `packages/session-exchange.ts` before compiling. Edit that file directly. Generated copies are ignored.

The Cordis entry keeps the original DSH home page. Without a Gateway endpoint the panel displays setup information. Configure a local Gateway command or supply an authenticated attachment. The Gateway checks `host_session_v1_r2` and the connector handshake. Each session request uses `host_exchange` and numeric revision 2. The authenticated local envelope carries a peer, a token, revision 2 and a command. Never log the token.

Use `host.describe` and the bound profile to discover available operations. Workspace grants and `ROVEWIRE_R2_CONTROL_GRANTS` remain separate. DSH prompt admission uses a request journal. Reconnect with `request.lookup` before retrying an uncertain send. The native question and approval listeners retain priority over the default handler.

The requester delivers files through `file_transfer`. After full digest verification, a continuing session may obtain a grant for the fixed resource ID. Only the reference enters the message. A received file can outlive a refused prompt. Inline media limits remain separate from file delivery.

See [paired checks](../../docs/acceptance.md) and the [Gateway contract](https://github.com/Rovewire/Rovewire/blob/main/docs/design/host-session-r2.md). This is a local build. Distribution and publishing tasks are outside this workflow.

## Local image bridge

On the authenticated loopback socket, send `{"op":"hello","image_transport":"raw_v1"}` to discover `image_transport`, `image_bytes` and `image_count`. A plain hello keeps its two-field response. Only an explicit `raw_v1` reply enables binary delivery. The aggregate budget is at most 8 MiB and eight images per message, subject to the host's image, batch and count limits.

For `message.submit`, put `image_transport: "raw_v1"` beside `op: "host_exchange"` in the local command. The four-byte big-endian length covers only the UTF-8 JSON envelope (up to 80 KiB). Each image part carries its ID, resource ID, media type, optional name, decimal `bytes` string and lowercase `sha256`. Omit `data`. Append the original bytes of each image in content order, then half-close the socket. The receiver verifies every length and digest and requires EOF before calling DSH. Concurrent submissions share a 16 MiB raw byte budget through prompt admission.

Other requests retain the 64 KiB plus 256 byte envelope limit. Peer messages still reference granted resources. Raw bytes stay on the local bridge.
