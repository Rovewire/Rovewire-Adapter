// Keep release order stable across catalog generation, signing and staging.
export const compiledIds = Object.freeze(['codex', 'claude-code', 'antigravity', 'dsh', 'pi']);
export const sessionHostIds = Object.freeze([
  'zcode', 'kimi-code', 'opencode', 'copilot', 'hermes',
  'minimax-code', 'cline', 'kilo', 'qoder', 'cursor',
]);
export const ids = Object.freeze([...compiledIds, ...sessionHostIds]);
