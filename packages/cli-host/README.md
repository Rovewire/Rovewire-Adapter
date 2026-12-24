# CLI host setup

Claude Code and Antigravity each build a private Host Session R3 connector.
Use an installation per native profile. By default the connector lists its local
journal. Set `ROVEWIRE_IMPORT_HISTORY=1` for the connector process to discover
native sessions at startup within the installation's granted workspace roots.
Claude Code reads bounded JSONL transcripts in the isolated profile's
`.claude/projects` directory. Antigravity uses ACP session listing and loading.
When first opened, a discovered thread imports user and assistant text and
retains its native ID for continuation. A later scan does not merge external
edits into an already imported transcript. Disabling discovery leaves journal
entries intact. Removing a workspace grant hides its entries.

## Start a connector

From either connector directory, run `node ../../scripts/build-common.mjs`,
`npm ci --ignore-scripts` and `npm run build`
with Node 22.19 or newer. Use an official native executable on the same system.
The version check accepts Claude Code 2.x from 2.1.220 and Antigravity 1.x
from 1.6.1. Select the `claude` or `agy` executable directly (`.exe` on Windows).
Shell wrappers, the IDE launcher and foreign-platform binaries are rejected.

The local workbench launcher can provision the listener and grants. For a
standalone deployment, run `node dist/cli.js "$INSTALLATION_FILE"` with the
absolute path of a private JSON file containing these seven fields.

| Field | Value |
| --- | --- |
| `host` | Unique installation reference matching the Gateway route |
| `port` | Dedicated TCP port on IPv4 loopback |
| `exe` | Absolute path to the native binary |
| `home` | Existing dedicated CLI profile directory |
| `state` | Existing connector directory for the SQLite journal |
| `token_file` | Private file containing the Gateway's 64-character hexadecimal adapter token |
| `workspaces` | Object keyed by workspace ID, each with `root`, `read`, `write`, `create` |

Use absolute, native paths. Keep the profile, state and workspace roots
separate. Keep the token outside the profile and workspaces. Each workspace
root must exist. Each grant is a list of lowercase 64-character hexadecimal
peer IDs. Reading requires `read`, continuation and cancellation require
`read` and `write`, and creation requires all three. The Gateway also controls
which operations it routes. Protect the journal like the native profile,
since it stores prompts, answers and session handles.

Configure a provider for Claude Code in the connector environment.
The connector forwards Anthropic provider settings only to Claude Code.
Use a dedicated, signed-in Antigravity profile for `agy`. Keep credentials out
of the installation file, prompts and command-line arguments. A successful
Gateway handshake does not establish provider authentication.

## Behavior

The manifest offers catalog listing and search, create and bind, read-only
state, history and sync, live text, start, cancellation and request lookup.
A start accepts one nonempty text part up to 64 KiB. There is one writer per
conversation and at most four per installation. Attachments, queueing,
steering and remote approval of tools are unavailable. When the native CLI
returns model choices at startup, a writable idle session can select one for
subsequent turns. Claude Code reports aliases during stream initialization.
Antigravity exposes its model directory through the models command. An empty
directory disables selection. Neither connector edits the native default.
Permission selection is persisted per idle session and takes effect on the next turn. The driver verifies the requested mode at native initialization. Headless tools requiring interaction may be denied. Use only trusted workspaces and profiles.

Creation allocates a local session. The first admitted turn starts the CLI.
Continuation uses its exact recorded conversation ID. Acceptance confirms
durable admission. Only a matching terminal result and clean exit commit an
answer. Cancellation targets the current attempt and does not undo native
effects. A lost response can be looked up by the original request ID.
After an ambiguous exit or unclean restart, the affected session stays
read-only with an unknown outcome. Inspect the native conversation before
deciding how to proceed. The connector never retries a turn automatically.

When a provider requires login or rejects account eligibility, the host
records an optional `gap.recorded` event for `/assistant` with disposition
`not_recorded` immediately before the same turn's `failed` status.
The `authentication` gap is recoverable. The `provider_ineligible` gap is
nonrecoverable. Neither event contains provider diagnostics.

## Verify

Run `npm run typecheck` and `npm test` inside each package. The default suites
use isolated local fixtures. For additional native checks, set
`ROVEWIRE_CLAUDE_EXE` or `ROVEWIRE_AGY_EXE` to the corresponding executable
and run `npm run test:real` inside its package. The Claude Code check uses
a loopback Messages service. The [Antigravity signed-out check](../antigravity/README.md#native-signed-out-check)
requires an isolated OS user or container without a saved session. It verifies
the login status before sending a prompt. Neither check exercises a paid model.
