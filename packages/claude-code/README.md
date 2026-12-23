# Claude Code connector

For Gateway installations, follow the [R3 CLI host setup](../cli-host/README.md). The connector serves text sessions through the local Gateway. The lower-level API below can also be used independently.

## Turn driver

The standalone driver runs one text turn in an explicitly selected native Claude Code CLI. It exposes no network listener. The caller qualifies the executable, authorizes the workspace and native session, serializes writers, and owns the Host Session R3 manifest and receipts.

Use Node 22.19 or newer. Supply absolute native paths for the executable and working directory. The optional trusted child environment replaces the inherited environment. Configure a provider for Claude Code bare mode, such as an Anthropic API key in the child environment. Bare mode does not use a claude.ai interactive login. Keep the same authorized profile and working directory for continuation.

~~~js
import { runTurn } from './index.mjs'

const options = { executable, cwd, env, signal, onConversation, onText }
const first = await runTurn({ ...options, prompt: 'Explain this design.' })
const next = await runTurn({
  ...options, prompt: 'Summarize the tradeoffs.', conversationId: first.conversationId,
})
~~~

The prompt travels as a user content block on stdin. The CLI persists native history. Only an explicit native UUID enables resume. The optional synchronous callbacks receive the confirmed native ID once and newly streamed text only. Successful results contain the ID, text, and available model and token counts. Completion requires a matching terminal result and a clean process exit.

The driver disables tools, MCP servers, slash commands and settings discovery. It rejects unexpected effective tool access. Each turn allows 64 KiB of prompt and 64 KiB of answer in UTF-8, 1 MiB per JSON line, 8 MiB of combined child output and five minutes of execution. This text driver does not implement native tool approvals or file attachments.

Handle errors by code. Invalid parameters yield `invalid_request`, provider authentication errors yield `authentication`, and explicit failures yield `execution_failed`. An abort yields `cancelled` after the local writer exits. Local cancellation alone cannot establish remote rollback. A missing or inconsistent result yields `outcome_unknown`. Check the native session before retrying ambiguous writes.

Run `node ../../scripts/build-common.mjs` from this directory before installing the adapter. Run `npm ci --ignore-scripts` and `npm test` for offline checks. Set `ROVEWIRE_CLAUDE_EXE` to the installed native executable and run `npm run test:real` for isolated first-turn, resume, missing-session, authentication, and cancellation checks. The test creates a temporary profile and a loopback Messages fixture with synthetic responses. It requires no paid account.
