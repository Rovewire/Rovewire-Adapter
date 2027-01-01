# CLI host setup

Claude Code and Antigravity each build a private Host Session R3 connector.
Use an installation per native profile. By default the connector lists its local
journal. Set `ROVEWIRE_IMPORT_HISTORY=1` for the connector process to discover
native sessions at startup within the installation's granted workspace roots.
Claude Code reads native JSONL transcripts in the isolated profile's
`.claude/projects` directory. Antigravity uses ACP session listing and loading.
A discovered conversation keeps its native ID. The connector saves the
cursor and validation metadata and reads existing messages from the source on
demand. It checks requested data before display. External appends remain
visible on an imported transcript and after a settled local turn. A detected
rewrite invalidates the old checkpoint. Once a local turn depends on the
original prefix, a conflicting prefix prevents continuation. Keep native
discovery enabled for these conversations.

A pending prompt remains in the recovery journal during execution. If the
native program persists an exact prompt and reply after the indexed prefix,
the connector replaces the pending prompt with a reference and records the
reply by reference. The binding, block IDs and receipts remain stable.
Unverified or interrupted turns use the recovery journal. This change leaves
previously imported journal events intact. A withdrawn grant hides its entries.

## Large Claude Code histories

### Opening a conversation

Discovery checks the header in 16 KiB reads, up to 256 KiB, to obtain
the first visible message and workspace. If metadata hides the title, it
can look for a visible message within the last 2 MiB. A session without a
usable title and workspace in either probe is skipped. Discovery does
not build a message index.

For a newly bound file of at least 256 KiB, the connector checks file
identity and both edges, then walks backwards in 64 KiB steps to locate
the newest visible row. The default R4 page requests 50 rows and allows
one lookahead row to determine whether another page exists. The reader
reuses parsed rows within that request and releases them afterwards.
The opening page is an ordinary view. Reading earlier pages, submitting
where authorized and caching recent messages do not wait for a background
scan. An individual line is limited to 16 MiB. A reverse lookup stops
after 18 MiB of input. A single jump requiring over 1,024 missing positions
requires a fresh view. Sequential pages can continue to the beginning.

The first visible tail position starts at 2^48. Cursors in [2^47, 2^49)
are positions. Never use them to infer a message count. Contiguous pages
decrease towards the beginning and increase with appends. The final page
can end above one. R4 readers must follow `has_more` and `next`. Update
the connector, gateway and clients together for this behavior. A stale
view requires a new opening page. A legacy forward import still starts
at the beginning and resumes with a private byte offset.

### Restoring and checking a window

The existing local SQLite recovery journal keeps a versioned checkpoint
per session. It includes the source scope, file identity, change stamps,
end offset, hashes of the first and last 4 KiB, cursor namespace, known
oldest position and up to 192 message positions, lengths and SHA-256
digests. It contains no transcript text. The host retains up to 128 recent
indexes within a soft metadata budget of 256 MiB. This estimate covers
neither native runtime memory nor the size of the journal on disk.

1. After restart or eviction, validate the checkpoint and reread the two
   edges. An unchanged open index needs no periodic file reads.
2. On growth, verify the old end and record separator, then parse the new
   range. If more than 4 MiB arrived on a view without local receipts,
   start a fresh window at the tail. An admitted turn fixes the original
   event numbering. Its settled suffix must be reconciled in order.
   A large unjournaled suffix can require a second pass over the new range.
3. Before submission check up to eight recently read records, with at most
   32 KiB of raw data and delimiters. Validate workspace and session when
   parsing a page. A retained marker can detect a changed row on access.
   For an unread or evicted row there is no previous digest to compare.
   An append may conceal an earlier edit. A prompt can be admitted before
   a later page detects a conflict.
4. On detected replacement, truncation, failed checks or conflicting
   bytes, invalidate the view. An incompatible source under an admitted
   turn prevents continuation. A partial write may need a retry.

Smaller files use the numbered index. A live numbered reader can continue
incrementally across the size threshold. Old numbered receipts without a
saved position require one initial verification of their original prefix
and tail. This migration can read the whole file once. Subsequent opens
use the saved positions. A failed migration never renumbers a receipt.

Antigravity uses its protocol's listing and load operations and retains a
16 MiB limit on the total response stream for one query. A headless
session can be absent from the list. The connector can verify an exact
turn by loading the identifier returned by its own writer in the same
workspace. After restart this fallback requires a previously verified
local turn. A missing or conflicting replay cannot supply the page.

To measure 1 GiB temporary transcripts, run the following command from
a built `claude-code` package with sufficient scratch space. The minute
test drives six submissions through a simulated local writer. It advances
the timer and counts synchronous reads during each turn, background
interval and empty pull. The large page test also exercises an explicit
legacy page. Counters measure synchronous file reads in the connector,
including bytes served by the operating system cache. SQLite internals
and model context loading are outside this measurement. Neither test
uses a model service.

```sh
ROVEWIRE_HISTORY_STRESS_MIB=1024 node --max-old-space-size=192 --test --test-name-pattern 'minute-spaced|large native JSONL' ../cli-host/tests/host.test.mjs
```

To exercise 100 bindings in a single host, use the following command.
Each round appends an external message to every file, reads the deltas,
runs local turns within the four-writer limit and measures one simulated
minute plus an unchanged pull. The test also measures discovery, the first
one-row read and reuse of all checkpoints after a host restart.

```sh
ROVEWIRE_HISTORY_SESSIONS=100 ROVEWIRE_HISTORY_ROUNDS=6 node --max-old-space-size=192 --test --test-name-pattern 'many native conversations' ../cli-host/tests/host.test.mjs
```

## Start a connector

From either connector directory, run `node ../../scripts/build-common.mjs`,
`npm ci --ignore-scripts` and `npm run build`
with Node 22.19 or newer. Use an official native executable on the same system.
The connector reads the release identifier for diagnostics and checks
the required streaming and continuation flags in the executable's help.
Select the `claude` or `agy` executable directly (`.exe` on Windows).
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
