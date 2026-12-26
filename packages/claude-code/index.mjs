import childProcess from 'node:child_process'
import { isAbsolute } from 'node:path'

const instructions = [
  '--print', '--verbose', '--input-format', 'stream-json',
  '--output-format', 'stream-json', '--include-partial-messages',
  '--strict-mcp-config',
  '--disable-slash-commands', '--setting-sources', '',
]
const sessionId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const KiB = 1024
const maxText = 64 * KiB
const maxLine = 1024 * KiB
const maxOutput = 8 * maxLine
const deadlineMs = 5 * 60_000
const exitGraceMs = 5_000
const messages = {
  invalid_request: 'Invalid Claude Code turn parameters.',
  authentication: 'Claude Code authentication failed.',
  provider_ineligible: 'Provider access denied.',
  execution_failed: 'Claude Code could not execute this turn.',
  cancelled: 'Claude Code invocation cancelled.',
  outcome_unknown: 'Claude Code did not confirm the turn. Check the session before retrying.',
}

class TurnError extends Error {
  constructor(code) {
    super(messages[code])
    this.code = code
  }
}

const failure = code => new TurnError(code)

function validate({ executable, cwd, prompt, conversationId, signal, onText, onConversation, env }) {
  if (typeof executable !== 'string' || !isAbsolute(executable) || executable.includes('\0') ||
      typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0') ||
      typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > maxText ||
      (conversationId !== undefined && (typeof conversationId !== 'string' || !sessionId.test(conversationId))) ||
      (signal !== undefined && !(signal instanceof AbortSignal)) ||
      (env !== undefined && (!env || typeof env !== 'object' || Array.isArray(env))) ||
      [onText, onConversation].some(fn => fn !== undefined && typeof fn !== 'function')) {
    throw failure('invalid_request')
  }
  if (signal?.aborted) throw failure('cancelled')
}

function tokenCounts(usage) {
  if (!usage) return
  const counts = {}
  for (const key of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
    if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) counts[key] = usage[key]
  }
  if (Object.keys(counts).length) return counts
}

// A turn consists of one native session, optional partials, and a matching terminal result.
// Assistant snapshots repeat the partials and can also contain private provider diagnostics.
function transcript({ conversationId: resume, permissionMode, onPermissionMode, onConversation, onText }, onResult) {
  let conversationId, model, result
  let text = ''
  let bytes = 0
  let messageStart = 0
  let messageId, lastSnapshot
  function append(delta) {
    if (typeof delta !== 'string' || (bytes += Buffer.byteLength(delta)) > maxText) {
      throw failure('outcome_unknown')
    }
    text += delta
    if (delta) onText?.(delta)
  }
  return {
    get result() { return result },
    read(message) {
      if (!message || typeof message.type !== 'string' || result) throw failure('outcome_unknown')
      if (conversationId && message.session_id !== conversationId) throw failure('outcome_unknown')
      if (message.status === 403 || message.error === 'permission_error') throw failure('provider_ineligible')
      if (message.status === 401 || message.error === 'authentication_failed') throw failure('authentication')
      if (message.type === 'result' && (message.is_error || message.subtype !== 'success')) {
        throw failure('execution_failed')
      }
      if (message.type === 'system' && message.subtype === 'init') {
        const id = message.session_id
        // Claude Code 2.1.304 calls manual mode "default" in stream-json.
        const mode = message.permissionMode === 'default' ? 'manual' : message.permissionMode
        if (conversationId || typeof id !== 'string' || !sessionId.test(id) || (resume && id !== resume) ||
            !Array.isArray(message.tools) || !message.tools.every(tool => typeof tool === 'string') ||
            typeof mode !== 'string' || !/^[a-zA-Z][a-zA-Z-]*$/.test(mode) ||
            (permissionMode && mode !== permissionMode) ||
            !Array.isArray(message.mcp_servers) || message.mcp_servers.length) {
          throw failure('outcome_unknown')
        }
        conversationId = id
        if (typeof message.model === 'string' && message.model.length <= 128) model = message.model
        onPermissionMode?.(mode)
        onConversation?.(id)
        return
      }
      // A CLI cache invalidation may precede init. It is neither session
      // identity nor an acknowledgement. Only init can authorize output.
      if (!conversationId && message.type === 'system' && ['ui_invalidate','session_title_changed'].includes(message.subtype)) return
      if (!conversationId) throw failure('outcome_unknown')
      if (message.type === 'stream_event' && !message.parent_tool_use_id) {
        const event = message.event
        if (event?.type === 'message_start') {
          messageStart = text.length
          messageId = event.message?.id
          lastSnapshot = undefined
        }
        if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta') append(event.delta.text)
      }
      if (message.type === 'assistant' && !message.parent_tool_use_id && messageStart > 0) {
        const { id, content } = message.message ?? {}
        lastSnapshot = !message.error && typeof id === 'string' && id.length > 0 &&
          id === messageId && Array.isArray(content) &&
          content.length === 1 && content[0]?.type === 'text' ? content[0].text : undefined
      }
      if (message.type === 'result') {
        const final = message.result
        if (message.is_error !== false || typeof final !== 'string') throw failure('outcome_unknown')
        // Both prefixes can match after a tool. Only an exact snapshot breaks the tie.
        const last = text.slice(messageStart)
        const matchesLast = lastSnapshot === final && final.startsWith(last)
        const prefix = !matchesLast && final.startsWith(text) ? text : last
        if (!final.startsWith(prefix)) throw failure('outcome_unknown')
        onResult()
        append(final.slice(prefix.length))
        const usage = tokenCounts(message.usage)
        result = { conversationId, text, ...(model && { model }), ...(usage && { usage }) }
      }
    },
  }
}

/** Run one native Claude Code turn using an explicitly selected native executable. */
export async function runTurn(options) {
  if (!options || typeof options !== 'object') throw failure('invalid_request')
  validate(options)
  const { executable, cwd, prompt, conversationId, signal, env } = options
  const flags = env?.ANTHROPIC_API_KEY ? instructions : [...instructions.slice(0,-1), 'user', '--settings', '{"disableAllHooks":true}']
  const args = conversationId ? [...flags, '--resume', conversationId] : [...flags]
  if (options.permissionMode) args.push('--permission-mode', options.permissionMode)
  if (options.model) args.push('--model', options.model);
  // Keep the user message as a content block for native history and explicit resume.
  const input = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] } }
  let child
  const grouped = process.platform !== 'win32'
  try {
    child = childProcess.spawn(executable, args, {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true, detached: grouped,
    })
  } catch {
    throw failure('execution_failed')
  }

  return new Promise((resolve, reject) => {
    let error, escalation, exitDeadline
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let outputBytes = 0, pendingBytes = 0
    const fragments = []
    function terminate(name) {
      if (!child.pid) return
      try {
        if (grouped) process.kill(-child.pid, name)
        else if (child.exitCode === null && child.signalCode === null) child.kill(name)
      } catch {
        // The process may have exited between the status check and the signal.
      }
    }
    function stop(code) {
      if (error) return
      error = failure(code)
      terminate('SIGTERM')
      escalation = setTimeout(() => {
        terminate('SIGKILL')
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
      }, 1000)
    }
    const abort = () => stop('cancelled')
    const unknown = () => stop('outcome_unknown')
    const timeout = setTimeout(unknown, deadlineMs)
    const response = transcript(options, () => {
      // A late abort cannot undo a terminal result. Still require a clean exit.
      signal?.removeEventListener('abort', abort)
      exitDeadline = setTimeout(unknown, exitGraceMs)
    })
    signal?.addEventListener('abort', abort, { once: true })
    child.once('error', () => stop(child.pid ? 'outcome_unknown' : 'execution_failed'))
    child.stdin.on('error', unknown)
    child.stderr.on('error', unknown)
    child.stdout.on('error', unknown)

    function readLine() {
      if (error || !pendingBytes) return
      try {
        const line = decoder.decode(Buffer.concat(fragments, pendingBytes))
        fragments.length = pendingBytes = 0
        if (line.trim()) response.read(JSON.parse(line))
      } catch (err) {
        stop(err instanceof TurnError ? err.code : 'outcome_unknown')
      }
    }
    child.stderr.on('data', chunk => {
      if ((outputBytes += chunk.length) > maxOutput) unknown()
    })
    child.stdout.on('data', chunk => {
      if (error) return
      if ((outputBytes += chunk.length) > maxOutput) return unknown()
      let start = 0
      while (!error && start < chunk.length) {
        const end = chunk.indexOf(10, start)
        const part = chunk.subarray(start, end < 0 ? chunk.length : end)
        if ((pendingBytes += part.length) > maxLine) return unknown()
        if (part.length) fragments.push(part)
        if (end < 0) return
        readLine()
        start = end + 1
      }
    })
    child.stdout.once('end', readLine)
    child.once('close', code => {
      clearTimeout(timeout)
      clearTimeout(exitDeadline)
      clearTimeout(escalation)
      signal?.removeEventListener('abort', abort)
      if (error) reject(error)
      else if (code !== 0 || !response.result) reject(failure('outcome_unknown'))
      else resolve(response.result)
    })
    child.stdin.end(JSON.stringify(input) + '\n')
  })
}
