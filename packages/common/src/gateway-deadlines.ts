// Match the Gateway's loads_session classification. A cooled session can
// need a new CLI and a full native history replay before applying a change.
const loading = new Set([
  'session.create', 'session.bind', 'session.resume', 'session.fork_latest', 'session.rename',
  'model.select', 'reasoning.select', 'permission.select', 'mode.select',
  'message.submit', 'queue.update', 'command.invoke', 'context.compact',
  'sync.snapshot', 'sync.pull', 'state.read', 'history.page',
]);

// The framed adapter must stop dispatching before the Gateway gives up
// (105 s for session loads, 30 s otherwise). A long poll can wait 25 s.
export function hostRpcBudgetMs(op: string): number {
  if (loading.has(op)) return 100_000;
  if (op === 'state.wait' || op === 'live.pull') return 28_000;
  return 25_000;
}

// Leave room for the Gateway's definitive receipt to reach the caller.
export function gatewayRequestBudgetMs(op: string): number {
  return loading.has(op) ? 115_000 : 35_000;
}
