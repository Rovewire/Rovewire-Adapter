# Antigravity connector

For Gateway installations, follow the [R3 CLI host setup](../cli-host/README.md). The connector serves text sessions through the local Gateway. The lower-level API below can also be used independently.

## Permission modes and verification

The session starts with the host default. Request review follows Antigravity's
review rules. Always proceed skips permission prompts and is suitable only for
trusted environments. Switching back to Host default clears the override.
The next turn starts without a permission flag and reports the effective mode.
Only an idle, writable session can change the selection.

**Windows native CLI acceptance — NOT RUN.** The verification machine did
not have an installed Windows `agy` CLI. The desktop application and the
offline fixture tests do not establish native Windows CLI compatibility.
A standalone Linux CLI with a loopback provider exercises a separate environment.

## Turn driver

This module runs one text turn with the official Google Antigravity CLI
(`agy`) with streaming JSON input and output and conversation resume. Use Node 22.19+ on the same system as the CLI.
The IDE launcher is a separate program. The caller supplies a qualified
executable, an authorized working directory and an environment for the
intended native profile. Sign in locally before sending a turn.

```js
import { runTurn } from './index.mjs';

const options = {
  executable: process.env.AGY_EXECUTABLE,
  cwd: process.cwd(),
  env: process.env,
  onText: delta => process.stdout.write(delta),
};
const first = await runTurn({ ...options, prompt: 'Summarize this workspace.' });
await runTurn({ ...options, conversationId: first.conversationId, prompt: 'Which tests cover it?' });
```

Only run the example against a trusted workspace and environment. It sends
two model requests. Pass a restricted environment when embedding the driver.
Omitting `env` inherits the parent environment. Keep executable, profile and
workspace selection under local control.

The caller owns authorization, writer exclusion, durable request tracking and
R3 publication. This driver launches a private CLI process per turn. It sends
one user event on stdin, disables slash command expansion and inherits the native
approval policy unless explicitly selected for the session. Native permission policies still apply.
A tool that requires interactive approval can be denied in headless mode.

Omit `conversationId` to start a conversation. For continuation, supply the
exact native ID from the prior turn. The synchronous `onConversation(id)`
callback receives the verified ID at initialization. `onText(delta)` receives
response fragments only. Successful results contain `conversationId`, `text`
and optional `model` and `usage`. Native usage counts can cover earlier turns.
The final text already includes streamed fragments.

The driver limits input to 64 KiB, each NDJSON event to 1 MiB, stdout to 8 MiB
and diagnostics to 64 KiB. It requests a 15-minute CLI timeout with a 16-minute
process deadline. Pass an `AbortSignal` as `signal` to stop the local writer.
Cancellation implies no rollback of earlier native effects. Errors expose a
bounded `code` of `invalid_request`, `authentication`, `provider_ineligible`,
`execution_failed`, `cancelled` or `outcome_unknown`. Only a structured error
that explicitly rejects the current account's eligibility yields
`provider_ineligible`. The driver discards the provider's diagnostic text.
Investigate uncertain turns in the native conversation before sending
another request. There is no automatic replay.

Run `node ../../scripts/build-common.mjs` from this directory before installing the adapter. Run `npm ci --ignore-scripts` and `npm test` from this directory. The deterministic
suite uses a local child process and requires no login or model requests.

## Native signed-out check

Run `npm run test:real` as an isolated OS user or inside a container with
no saved sign-in and no access to the desktop user's keyring. Set
`ROVEWIRE_AGY_EXE` to the absolute path of the installed CLI. An empty
`HOME` or `USERPROFILE` isolates files only. The CLI can
[sign in silently through the OS keyring](https://antigravity.google/docs/install/?tab=cli).

The test checks `agy login --status` in the same environment and working
directory as the authentication check. It requires the explicit signed-out
response from agy 1.6.1 and exit code 1. An active session, proxy error or
unrecognized response stops the test before it sends a prompt.

## Native messaging with a loopback provider

Run this acceptance test in an isolated Linux environment with only the
loopback interface enabled, an empty profile and no access to a desktop
keyring. It starts the official CLI and the Rust Gateway. The model service
is a local Gemini API fixture. No Google account or paid key is required.

1. Build the Antigravity and DSH packages from the same revision and prepare
   the [Gateway bridge and fixture](../../docs/acceptance.md).
2. Set `ROVEWIRE_AGY_EXE` to the absolute path of the native binary and
   `ROVEWIRE_PI_HOST_GATEWAY_TARGET` to the absolute directory containing
   `rovewire-gateway-bridge` and `rovewire-gateway-fixture`.
3. In this package run `node --test tests/gateway.real.mjs`.

The test checks the signed-out state before enabling the CLI's
[Gemini API key mode](https://antigravity.google/docs/install/?tab=cli).
It writes `modelProvider` only in a temporary profile and injects a dummy
key and a loopback `GOOGLE_GEMINI_BASE_URL` into the qualified test instance.
The production launcher's environment policy remains unchanged.

The test requires a stable native conversation ID across a connector
restart, both prior messages in the second model request, correct streamed
text, two durable user and assistant pairs and exactly two provider requests
despite replaying both submissions. It also checks ACP replay by the ID
reported by the CLI. Starting with [agy 1.6.4](https://antigravity.google/docs/changelog/),
ACP listings omit headless sessions until interactive resume. The existing
Rovewire journal keeps its entries across restarts.

The test does not qualify Google sign-in,
account eligibility, production endpoint selection or model quality.
