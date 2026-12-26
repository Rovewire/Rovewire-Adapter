import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { getEventListeners } from 'node:events'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runTurn } from '../index.mjs'

const id = 'f68f34ed-d37a-42e5-810b-1010225fa98d'
const fixture = fileURLToPath(new URL('fixture.mjs', import.meta.url))
const spawn = childProcess.spawn
const turn = {
  executable: process.execPath, cwd: process.cwd(), prompt: 'secret prompt 🧭\n--arg',
}

function intercept(t, scenario) {
  const launch = {}
  t.mock.method(childProcess, 'spawn', (executable, args, options) => {
    const child = spawn(process.execPath, [fixture, scenario], options)
    Object.assign(launch, { executable, args, options, child })
    return child
  })
  return launch
}

test('one native writer streams text once and reconciles a missing suffix', async t => {
  const launch = intercept(t, 'normal')
  const events = []
  const result = await runTurn({
    ...turn, env: process.env, onText: text => events.push(text), onConversation: value => events.push(value),
  })
  assert.deepEqual(events, [id, 'a', 'a', '🧭'])
  assert.deepEqual(result, {
    text: 'aa🧭', conversationId: id, model: 'test-model', usage: { input_tokens: 3, output_tokens: 8 },
  })
  assert.equal(launch.child.exitCode, 0)
  assert.equal(launch.executable, turn.executable)
  assert.equal(launch.options.cwd, turn.cwd)
  assert.equal(launch.options.env, process.env)
  assert.equal(launch.options.shell, false)
  assert.equal(launch.options.windowsHide, true)
  assert.deepEqual(launch.args, [
    '--print', '--verbose', '--input-format', 'stream-json',
    '--output-format', 'stream-json', '--include-partial-messages',
    '--strict-mcp-config', '--disable-slash-commands', '--setting-sources', ...(process.env.ANTHROPIC_API_KEY ? [''] : ['user','--settings','{"disableAllHooks":true}']),
  ])
})

test('resumes only the exact native session and preserves structured stdin', async t => {
  const launch = intercept(t, 'echo')
  const deltas = []
  const result = await runTurn({ ...turn, conversationId: id, onText: text => deltas.push(text) })
  assert.equal(result.text, turn.prompt)
  assert.deepEqual(deltas, [turn.prompt])
  assert.deepEqual(launch.args.slice(-2), ['--resume', id])
  assert.ok(!launch.args.includes(turn.prompt))
})

test('no writer starts for invalid requests or pre-cancelled turns', async t => {
  const launch = intercept(t, 'normal')
  for (const invalid of [
    { executable: '--help' }, { cwd: '.' }, { prompt: '' }, { prompt: '🧭'.repeat(16_385) },
    { conversationId: null }, { conversationId: '--continue' }, { onText: 'url' }, { signal: {} },
  ]) {
    await assert.rejects(runTurn({ ...turn, ...invalid }), { code: 'invalid_request' })
  }
  await assert.rejects(runTurn({ ...turn, signal: AbortSignal.abort() }), { code: 'cancelled' })
  assert.equal(launch.child, undefined)
})

test('a broken executable fails without fallback', async () => {
  await assert.rejects(runTurn({ ...turn, executable: join(process.cwd(), 'missing-claude-test-executable') }),
    { code: 'execution_failed' })
})

for (const [code, scenarios] of Object.entries({
  authentication: ['authentication', 'retry'],
  execution_failed: ['error'],
  outcome_unknown: [
    'tools', 'permissions', 'mcp', 'wrong-init', 'wrong-result', 'missing', 'bad-line', 'mismatch',
    'duplicate', 'failed-exit', 'oversize', 'huge-line', 'huge-stderr', 'bad-utf8',
  ],
})) {
  for (const scenario of scenarios) {
    test(scenario + ' fails closed without exposing private diagnostics', async t => {
      const launch = intercept(t, scenario)
      const events = []
      await assert.rejects(runTurn({
        ...turn, conversationId: id, onText: text => events.push(text), onConversation: value => events.push(value),
      }), error => {
        assert.equal(error.code, code)
        assert.doesNotMatch([error.message, error.cause, ...events].join(' '), /private-provider|secret prompt/)
        return true
      })
      if (['wrong-init', 'tools', 'permissions', 'mcp'].includes(scenario)) assert.deepEqual(events, [])
      assert.ok(launch.child.exitCode !== null || launch.child.signalCode !== null)
    })
  }
}

test('cancellation waits for writer exit and releases signal listeners', { timeout: 10_000 }, async t => {
  const launch = intercept(t, 'hang')
  const controller = new AbortController()
  const { signal } = controller
  await assert.rejects(runTurn({
    ...turn, signal, onText: () => controller.abort(),
  }), { code: 'cancelled' })
  assert.ok(launch.child.exitCode !== null || launch.child.signalCode !== null)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('a failed projection stops the writer without propagating callback details', async t => {
  const launch = intercept(t, 'normal')
  await assert.rejects(runTurn({
    ...turn, onText: () => { throw new Error('private-callback') },
  }), error => error.code === 'outcome_unknown' && !error.message.includes('private-callback'))
  assert.ok(launch.child.exitCode !== null || launch.child.signalCode !== null)
})

for (const scenario of ['normal', 'failed-exit', 'stalled-exit']) {
  test('late cancellation preserves terminal evidence: ' + scenario, { timeout: 12_000 }, async t => {
    const launch = intercept(t, scenario)
    const controller = new AbortController()
    const pending = runTurn({ ...turn, signal: controller.signal })
    // Observe the same pipe after the driver has parsed the complete result line.
    let output = ''
    launch.child.stdout.on('data', chunk => {
      output += chunk
      if (output.includes('"type":"result"') && output.endsWith('\n')) controller.abort()
    })
    if (scenario === 'normal') assert.equal((await pending).text, 'aa🧭')
    else await assert.rejects(pending, { code: 'outcome_unknown' })
    assert.equal(controller.signal.aborted, true)
    assert.ok(launch.child.exitCode !== null || launch.child.signalCode !== null)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })
}

test('pre-init UI invalidation cannot establish identity or emit text', async t => {
  intercept(t, 'invalidate')
  const ids = []
  const result = await runTurn({ ...turn, onConversation: value => ids.push(value) })
  assert.deepEqual(ids, [id])
  assert.equal(result.text, 'aa🧭')
})

test('pre-init text is still rejected', async t => {
  intercept(t, 'early-text')
  await assert.rejects(runTurn(turn), { code: 'outcome_unknown' })
})

test('native mode selection preserves pre-tool text when result covers only the last message', async t => {
  const launch = intercept(t, 'multi')
  const modes = []
  const result = await runTurn({ ...turn, permissionMode:'manual', onPermissionMode:m => modes.push(m) })
  assert.deepEqual(launch.args.slice(-2), ['--permission-mode', 'manual'])
  assert.deepEqual(modes, ['manual'])
  assert.equal(result.text, 'before done!')
})

for (const [scenario, expected] of [
  ['multi-overlap', 'OK\nOK\nOK'],
  ['multi-cumulative', 'OK\nOK'],
  ['multi-unconfirmed', 'OK\nOK'],
  ['multi-missing-ids', 'OK\nOK'],
]) {
  test('repeated prefix after a tool: ' + scenario, async t => {
    intercept(t, scenario)
    const deltas = []
    const result = await runTurn({ ...turn, onText: delta => deltas.push(delta) })
    assert.equal(deltas.join(''), expected)
    assert.equal(result.text, expected)
  })
}

test('a different native permission mode cannot silently satisfy selection', async t => {
  intercept(t, 'normal')
  await assert.rejects(runTurn({ ...turn, permissionMode:'plan' }), { code:'outcome_unknown' })
})
