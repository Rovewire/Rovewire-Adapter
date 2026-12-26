// Run this file explicitly with the ZCode managed package and loopback-only networking.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { requiredPath, withManagedGateway } from './gateway-support.mjs';
import { startLoopbackProvider } from './loopback-provider.mjs';
import { createProfile } from './native-profile.mjs';

const agent = 'zcode';
const answer = 'RW_GOAL_HELLO';
const objective = 'Reply with only the greeting ' + answer;
const reason = 'The assistant greeted the user with exactly ' + answer + '.';
const requestLimit = 6; // One continuation, one verifier and room for native title requests.
const verifier = request => request.resumed && request.toolCount === 0;

function reply(request) {
  // Hold excess requests for cancellation. Returning another completion can
  // drive an unbounded continuation loop when the verifier rejects an answer.
  if (request.index >= requestLimit) return {hold:true};
  // V4 appends a verification prompt after the assistant reply without tools.
  // Title generation can run concurrently and has no conversation history.
  if (verifier(request)) return JSON.stringify({passed:true, reason, nextAction:''});
  return request.toolCount || request.stream ? answer : 'Greeting';
}

function verifyNativeGoal(home) {
  // ZCode can mark a goal complete even after malformed verifier output.
  // Check the parsed verdict in this disposable profile after process exit.
  const db = new DatabaseSync(join(home, '.zcode', 'cli', 'db', 'db.sqlite'), {readOnly:true});
  try {
    const goals = db.prepare('SELECT session_id, target_id, status FROM session_target WHERE objective = ?')
      .all(objective);
    assert.equal(goals.length, 1, 'Expected one native target for the submitted objective');
    const [goal] = goals;
    const events = db.prepare(`
      SELECT data FROM session_entry
      WHERE session_id = ? AND type = 'target_completion_verification'
      ORDER BY time_created, rowid
    `).all(goal.session_id).map(row => JSON.parse(row.data).payload)
      .filter(event => event.targetId === goal.target_id);
    assert.deepEqual(events.map(event => event.status), ['started', 'completed'],
      'Expected a single completed native verification');
    assert.ok(events[0].verificationId);
    assert.equal(events[1].verificationId, events[0].verificationId);
    assert.equal(events[1].verification.passed, true);
    assert.ok(events[1].verification.reason === reason, 'ZCode did not accept the loopback verdict');
    assert.equal(goal.status, 'complete');
  } finally { db.close(); }
}

async function release(session) {
  let state = await session('state.read');
  if (state.controls.can_cancel) {
    const {active_attempt_id:attempt_id, turn_id} = state.controls;
    await session('attempt.cancel', {attempt_id}, {attempt_id, turn_id, profile_epoch:state.profile_epoch})
      .catch(error => { if (error.code !== 'stale_revision') throw error; });
    state = await session('state.read');
  }
  const deadline = AbortSignal.timeout(25_000);
  while (state.state === 'busy') {
    deadline.throwIfAborted();
    state = await session('state.wait', {after:state.revision, timeout_ms:5000});
  }
  // An uncertain outcome makes the host discard the process itself. Trying
  // to release it again would hide the original failure with outcome_unknown.
  if (state.occupancy === 'external_unknown' || state.occupancy === 'detached_idle') return;
  const {receipt} = await session('session.release', {}, {profile_epoch:state.profile_epoch});
  assert.equal(receipt.state, 'completed');
  assert.equal(receipt.evidence.kind, 'process_exit');
}

async function exerciseGoal(t, session, provider) {
  const {items} = await session('input.candidates', {kind:'command', query:'goal'});
  const goal = items.find(item => /^\/?goal$/.test(item.id));
  assert.ok(goal, 'ZCode did not publish /goal');
  const {head, profile_epoch} = await session('state.read');
  const {receipt, command_id} = await session('command.invoke',
    {command_id:goal.id, arguments:objective}, {head, profile_epoch});
  assert.equal(receipt.state, 'accepted');
  assert.ok(receipt.turn_id);
  assert.equal(command_id, goal.id);
  const deadline = AbortSignal.timeout(45_000);
  let state = await session('state.read');
  while (state.state === 'busy') {
    deadline.throwIfAborted();
    assert.ok(provider.requests.length <= requestLimit, 'ZCode exceeded the goal request limit');
    assert.equal(state.pending_interactions_summary.count, 0, 'Unexpected native interaction');
    state = await session('state.wait', {after:state.revision, timeout_ms:2000});
  }
  const sawVerifier = provider.requests.some(verifier);
  const {records} = await session('history.page');
  const final = records.at(-1);
  const gaps = records.filter(row => row.kind === 'gap.recorded').map(row => row.payload.code);
  t.diagnostic(JSON.stringify({state:state.state, end:final?.payload.status, gaps, sawVerifier}));
  assert.equal(state.state, 'idle');
  assert.equal(state.pending_interactions_summary.count, 0);
  assert.equal(state.controls.can_submit, true);
  assert.equal(state.controls.can_release, true);
  assert.equal(final.kind, 'turn.changed');
  assert.equal(final.payload.turn_id, receipt.turn_id);
  assert.equal(final.payload.status, 'completed');
  assert.deepEqual(gaps, []);
  const messages = records.filter(row => row.kind === 'message.committed').map(({payload}) => {
    const text = payload.blocks.filter(block => block.kind === 'text').map(block => block.text).join('');
    return [payload.role, text];
  });
  assert.deepEqual(messages, [['user', '/goal ' + objective], ['assistant', answer]]);
  assert.ok(sawVerifier, 'Turn ended before a tool-free verification of the assistant reply');
}

test('ZCode v4 completes and verifies /goal through a paired Gateway', {
  timeout:210_000,
  skip:process.platform !== 'linux' || process.env.ROVEWIRE_AGENT !== agent,
}, async t => {
  const addresses = Object.values(networkInterfaces()).flat();
  assert.ok(addresses.some(a => a.address === '127.0.0.1') && addresses.every(a => a.internal),
    'Require loopback-only networking');
  const entry = requiredPath('ROVEWIRE_AGENT_ENTRY');
  const installation = {kind:'managed_package', entry_path:entry, package_root:requiredPath('ROVEWIRE_AGENT_ROOT')};
  const root = mkdtempSync(join(tmpdir(), 'rw-'));
  t.after(() => rmSync(root, {recursive:true, force:true, maxRetries:3}));
  const provider = await startLoopbackProvider({requireAuth:false, reply});
  try {
    const profile = await createProfile({agent, entry, root, provider});
    await withManagedGateway(t, {agent, root, profile, entry, installation}, async ({call, host_ref, version}) => {
      const {hosts} = await call('host.describe');
      const opened = await call('session.create', {host_ref, workspace_id:'ws'},
        {profile:{}}, {profile_epoch:hosts[0].profile_epoch});
      const target = {session_id:opened.session_id, binding_id:opened.binding_id};
      const session = (op, body, match) => call(op, target, body, match);
      try {
        await exerciseGoal(t, session, provider);
      } finally {
        t.diagnostic(JSON.stringify({version, requests:provider.requests}));
        await release(session);
      }
    });
    assert.ok(provider.requests.length <= requestLimit, 'ZCode exceeded the goal request limit');
    verifyNativeGoal(profile.home);
  } finally { await provider.close(); }
});
