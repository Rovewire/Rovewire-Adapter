// Qualification evidence, kept separate from runtime feature negotiation.
// A driver's transport boundary says nothing about I/O inside the agent.
const acp = Object.freeze({
  source:'session/load', access:'replay', accounting:'journal',
  test:'session-host/tests/host.test.mjs',
});

export const historyCapabilities = Object.freeze({
  codex: {source:'thread/turns/list + thread/items/list', access:'paged', accounting:'rpc',
    test:'codex/tests/recent.test.ts'},
  'claude-code': {source:'transcript', access:'seek', accounting:'file',
    test:'cli-host/tests/host.test.mjs'},
  antigravity: {source:'session/load', access:'replay', accounting:'in-flight',
    test:'cli-host/tests/host.test.mjs'},
  dsh: {source:'observeSession', access:'observation', accounting:'projection',
    test:'dsh/tests/dsh-window.test.ts'},
  pi: {source:'session JSONL', access:'seek', accounting:'file',
    test:'pi/tests/recent.test.ts'},
  zcode: {source:'historyFirst + rowsRange', access:'passive-range', accounting:'rpc',
    test:'session-host/tests/host.test.mjs'},
  'kimi-code':acp, opencode:acp, copilot:acp, hermes:acp, 'minimax-code':acp,
  cline:acp, kilo:acp, qoder:acp, cursor:acp,
});
