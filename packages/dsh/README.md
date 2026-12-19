# DSH connector and requester

Build from this repository with Node.js 24. From `packages/dsh`, run `npm run typecheck`, `npm run build` and `npm test` with the locked development dependencies installed. Both packages copy the shared `packages/session-exchange.ts` before compiling. Edit that file directly. Generated copies are ignored.

The Cordis entry keeps the original DSH home page. Without a Gateway endpoint the panel displays setup information. Configure a local Gateway command or supply an authenticated attachment. The Gateway checks `host_session_v1_r2` and the connector handshake. Each session request uses `host_exchange` and numeric revision 2. The authenticated local envelope carries a peer, a token, revision 2 and a command. Never log the token.

Use `host.describe` and the bound profile to discover available operations. Workspace grants and `ROVEWIRE_R2_CONTROL_GRANTS` remain separate. DSH prompt admission uses a request journal. Reconnect with `request.lookup` before retrying an uncertain send. The native question and approval listeners retain priority over the default handler.

The requester delivers files through `file_transfer`. After full digest verification, a continuing session may obtain a grant for the fixed resource ID. Only the reference enters the message. A received file can outlive a refused prompt. Inline media limits remain separate from file delivery.

See [paired checks](../../docs/acceptance.md) and the [Gateway contract](https://github.com/Rovewire/Rovewire/blob/main/docs/design/host-session-r2.md). This is a local build. Distribution and publishing tasks are outside this workflow.
