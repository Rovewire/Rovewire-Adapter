import { MessageChannel } from 'node:worker_threads'

const [scenario] = process.argv.slice(2)
const id = 'f68f34ed-d37a-42e5-810b-1010225fa98d'
const other = '0baf4acf-6545-4a78-8417-cbf58c0925ba'
const diagnostic = 'private-provider-diagnostic'
const out = row => process.stdout.write(JSON.stringify({ session_id: id, ...row }) + '\r\n')
const delta = text => ({
  type: 'stream_event',
  event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
})
const finish = (result, fields) => out({
  type: 'result', subtype: 'success', is_error: false, result, ...fields,
})

process.stdin.setEncoding('utf8')
let input = ''
for await (const chunk of process.stdin) input += chunk
const { message } = JSON.parse(input)
const prompt = message.content[0].text
if (scenario === 'hang') {
  process.on('SIGTERM', () => {})
  new MessageChannel().port1.on('message', () => {})
}
if (scenario === 'invalidate') out({ type: 'system', subtype: 'ui_invalidate' })
if (scenario === 'early-text') out(delta('early'))
out({
  type: 'system', subtype: 'init', model: 'test-model',
  session_id: scenario === 'wrong-init' ? other : id,
  tools: scenario === 'tools' ? [null] : ['Bash','Write'],
  permissionMode: scenario === 'permissions' ? '' : 'default',
  mcp_servers: scenario === 'mcp' ? [{}] : [],
})
switch (scenario) {
  case 'multi':
    out(delta('before '))
    out({ type:'stream_event', event:{type:'message_start'} })
    out(delta('done'))
    finish('done!')
    break
  case 'multi-overlap':
  case 'multi-cumulative':
  case 'multi-missing-ids':
  case 'multi-unconfirmed': {
    const snapshot = (id, text) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } })
    out(delta('OK\n'))
    out({ type: 'stream_event', event: { type: 'message_start', message: scenario === 'multi-missing-ids' ? {} : { id: 'last' } } })
    out(delta('OK'))
    if (scenario === 'multi-overlap') out(snapshot('last', 'OK\nOK'))
    if (scenario === 'multi-missing-ids') out(snapshot(undefined, 'OK\nOK'))
    if (scenario === 'multi-cumulative') out(snapshot('last', 'OK'))
    if (scenario === 'multi-unconfirmed') out(snapshot('earlier', 'OK\nOK'))
    out({ ...snapshot('child', 'OK\nOK'), parent_tool_use_id: 'tool' })
    finish('OK\nOK')
    break
  }
  case 'invalidate':
  case 'normal':
    out({ ...delta('hidden'), parent_tool_use_id: 'child' })
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hidden' } } })
    out(delta('a'))
    out(delta('a'))
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'aa🧭' }] } })
    finish('aa🧭', { usage: { input_tokens: 3, output_tokens: 8, cache_read_input_tokens: -1, metadata: diagnostic } })
    break
  case 'echo':
    process.stdout.write(JSON.stringify({ type: 'result', session_id: id, subtype: 'success', is_error: false, result: prompt }))
    break
  case 'authentication':
    out({ type: 'assistant', error: 'authentication_failed', message: { content: [{ type: 'text', text: diagnostic }] } })
    break
  case 'retry':
    out({ type: 'system', subtype: 'api_retry', error: 'authentication_failed' })
    break
  case 'error':
    process.stderr.write(diagnostic)
    finish(diagnostic, { is_error: true })
    process.exitCode = 1
    break
  case 'missing': out(delta('partial')); break
  case 'bad-line': process.stdout.write(diagnostic); break
  case 'bad-utf8': {
    const row = JSON.stringify({ session_id: id, type: 'result', subtype: 'success', is_error: false, result: '!' })
    process.stdout.write(Buffer.from(row.replace('!', '\xc3'), 'latin1'))
    break
  }
  case 'mismatch': out(delta('first')); finish('second'); break
  case 'wrong-result': finish(diagnostic, { session_id: other }); break
  case 'duplicate': finish('answer'); finish('answer'); break
  case 'failed-exit': finish('answer'); process.exitCode = 1; break
  case 'stalled-exit':
    finish('answer')
    new MessageChannel().port1.on('message', () => {})
    break
  case 'oversize': out(delta('🧭'.repeat(16_385))); break
  case 'huge-line': process.stdout.write('a'.repeat(1_048_577)); break
  case 'huge-stderr': process.stderr.write('a'.repeat(8_388_609)); break
  case 'hang': out(delta('active')); break
  default: finish('answer')
}
