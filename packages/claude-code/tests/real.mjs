import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { runTurn } from '../index.mjs'

function environment(home, url) {
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    TMPDIR: home, TEMP: home, TMP: home, CLAUDE_CONFIG_DIR: join(home, '.claude'),
    ANTHROPIC_API_KEY: 'loopback-only', ANTHROPIC_BASE_URL: url,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    DISABLE_ERROR_REPORTING: '1', DISABLE_TELEMETRY: '1',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
  }
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'COMSPEC', 'WINDIR', 'LANG', 'CLAUDE_CODE_GIT_BASH_PATH']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

function respond(res, model, turn) {
  if (turn === 3) {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'private-auth-diagnostic' } }))
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const send = event => res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  send({
    type: 'message_start',
    message: {
      id: 'msg_test_' + turn, type: 'message', role: 'assistant', content: [], model,
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 },
    },
  })
  send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  for (const text of ['answer ', String(turn)]) {
    send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })
  }
  // Hold the stream open until cancellation terminates the native writer.
  if (turn === 4) return
  send({ type: 'content_block_stop', index: 0 })
  send({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } })
  send({ type: 'message_stop' })
  res.end()
}

test('installed Claude Code streams, resumes, handles 401 and closes on cancellation', { timeout: 90_000 }, async t => {
  const executable = process.env.ROVEWIRE_CLAUDE_EXE
  assert.ok(executable && isAbsolute(executable), 'Set ROVEWIRE_CLAUDE_EXE to the native CLI executable.')
  const home = mkdtempSync(join(tmpdir(), 'rovewire-claude-'))
  const requests = []
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url.split('?')[0] !== '/v1/messages') {
      res.writeHead(404).end()
      return
    }
    let data = ''
    req.setEncoding('utf8')
    for await (const chunk of req) data += chunk
    const body = JSON.parse(data)
    requests.push({ tools: body.tools?.length ?? 0, messages: body.messages, stream: body.stream })
    respond(res, body.model, requests.length)
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
    rmSync(home, { recursive: true, force: true, maxRetries: 3 })
  })
  const cwd = join(home, 'workspace')
  mkdirSync(cwd)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const env = environment(home, 'http://127.0.0.1:' + server.address().port)
  const version = execFileSync(executable, ['--version'], {
    env, cwd, windowsHide: true, timeout: 10_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
  assert.match(version, /^\d+\.\d+\.\d+ \(Claude Code\)$/)
  t.diagnostic(version)
  const conversations = []
  const chunks = []
  const options = {
    executable, cwd, env, signal: AbortSignal.timeout(60_000),
    onConversation: id => conversations.push(id), onText: text => chunks.push(text),
  }
  const first = await runTurn({ ...options, prompt: 'first test' })
  const second = await runTurn({ ...options, prompt: 'second test', conversationId: first.conversationId })
  assert.deepEqual(conversations, [first.conversationId, first.conversationId])
  assert.equal(second.conversationId, first.conversationId)
  assert.deepEqual(chunks, ['answer ', '1', 'answer ', '2'])
  assert.equal(first.text, 'answer 1')
  assert.equal(second.text, 'answer 2')
  assert.equal(second.usage.output_tokens, 3)
  assert.equal(requests.length, 2)
  // Native system context may be inserted between resumed messages.
  // Check every conversational role and its position, including duplicates.
  const history = requests[1].messages.filter(message => message.role !== 'system')
  assert.deepEqual(history.map(m => m.role), ['user', 'assistant', 'user'])
  for (const [i, text] of ['first test', first.text, 'second test'].entries()) {
    assert.ok(JSON.stringify(history[i].content).includes(text))
  }
  // Both writers have exited. A new connector must be able to recover
  // the four native messages offline without invoking the turn driver.
  const { Host } = await import('../dist/host.js')
  const { randomUUID } = await import('node:crypto')
  const state = join(home, 'adapter-state')
  mkdirSync(state)
  const peer = 'a'.repeat(64)
  const host_ref = 'claude-code:test'
  const install = { name:'claude-code', exe:executable, home, state, env, host:host_ref,
    version:version.split(' ')[0], workspaces:{ project:{root:cwd,read:[peer],write:[],create:[]} } }
  for (let pass=0; pass<2; pass++) {
    const host = new Host(install, () => assert.fail('reading must not start a writer'))
    const send = async (op, target, body, extra={}) => {
      const reply = await host.exchange(peer,{method:'host_exchange',revision:3,op,
        request_id:randomUUID(),target,body,...extra})
      assert.ok(reply.result,reply.error?.code)
      return reply.result
    }
    try {
      await host.discoverHistory()
      const list = await send('catalog.list',{host_ref},{})
      assert.equal(list.sessions.length,1)
      const mode = 'read'
      const {binding_id,session_id,view_id} = await send('session.bind',{host_ref,workspace_id:'project'},
        {native_handle:list.sessions[0].native_handle,mode},{if_match:{profile_epoch:host.capabilities.profile_epoch}})
      const route = {session:binding_id,workspace_id:'project',mode,view_id,import:true,native_window:4}
      const page = await send('history.page',{session_id,binding_id},{limit:8},{route})
      assert.deepEqual(page.records.map(r=>r.payload.blocks[0].text),
        ['first test',first.text,'second test',second.text])
      assert.equal(requests.length,2)
    } finally { await host.close() }
  }
  await assert.rejects(runTurn({
    ...options, prompt: 'missing session', conversationId: 'ca5b5bba-b282-4975-8928-735acf750a85',
  }), { code: 'execution_failed' })
  assert.equal(requests.length, 2)
  assert.equal(conversations.length, 2)
  await assert.rejects(runTurn({ ...options, prompt: 'authentication test' }), error =>
    error.code === 'authentication' && !error.message.includes('private-auth-diagnostic'))
  assert.equal(chunks.length, 4)
  const controller = new AbortController()
  const signal = AbortSignal.any([options.signal, controller.signal])
  await assert.rejects(runTurn({
    ...options, signal, prompt: 'cancel test', onText: () => controller.abort(),
  }), { code: 'cancelled' })
  assert.ok(controller.signal.aborted)
  assert.equal(requests.length, 4)
  assert.ok(requests.every(r => r.tools > 0 && r.stream))
})
