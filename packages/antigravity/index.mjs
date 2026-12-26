import childProcess from 'node:child_process';
import { join } from 'node:path';

const KiB = 1024;
const maxEvent = 1024 * KiB;
const maxOutput = 8 * maxEvent;
const maxDiagnostics = 64 * KiB;
const exitGraceMs = 5_000;
const drainGraceMs = 500;
const needsLogin = /authentication required|not (?:logged|signed) in|unauthenticated|please (?:log|sign) in/i;
const ineligibleAccount = /^Eligibility check failed: Your current account is not eligible for Antigravity(?:[,.]|$)/i;
const counters = ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens'];

function failure(code) {
  return Object.assign(new Error('Antigravity turn: ' + code), { code });
}

function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(value);
}

function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    // Use the system executable, never a command from the submitted workspace.
    const root = process.env.SystemRoot;
    if (!root) return child.kill();
    childProcess.execFile(join(root, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 3000 }, error => { if (error) child.kill(); });
  } else {
    // Each writer has its own process group. agy can wait for login even after SIGTERM.
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

function reader({ conversationId, permissionMode, onPermissionMode, onConversation, onText }, onResult) {
  let id, model, result;
  let text = '';

  function event(line) {
    const frame = JSON.parse(line);
    if (result) throw failure('outcome_unknown');
    if (frame.event === 'init') {
      if (id || !validId(frame.conversation_id) ||
          (conversationId !== undefined && conversationId !== frame.conversation_id) ||
          !validId(frame.init?.permission_mode) ||
          (permissionMode && permissionMode !== frame.init.permission_mode)) throw failure('outcome_unknown');
      id = frame.conversation_id;
      if (typeof frame.init.model === 'string' && frame.init.model.length <= 256) model = frame.init.model;
      onPermissionMode?.(frame.init.permission_mode);
      onConversation?.(id);
    } else if (frame.event === 'step_update') {
      const step = frame.step_update;
      if (!id || step?.conversation_id !== id) throw failure('outcome_unknown');
      if (step.step_type !== 'agent_response' || step.text_delta === undefined) return;
      if (typeof step.text_delta !== 'string') throw failure('outcome_unknown');
      if (step.text_delta) {
        text += step.text_delta;
        onText?.(step.text_delta);
      }
    } else if (frame.event === 'result') {
      // A failed resume can return an error without ever emitting init.
      result = frame.result;
      if (!result || typeof result.status !== 'string' ||
          (id && result.conversation_id !== id)) throw failure('outcome_unknown');
      onResult();
    } else {
      throw failure('outcome_unknown');
    }
  }

  function finish(code) {
    if (result?.status === 'ERROR') {
      if (needsLogin.test(result.error)) throw failure('authentication');
      if (typeof result.error === 'string' && ineligibleAccount.test(result.error)) throw failure('provider_ineligible');
      throw failure('execution_failed');
    }
    if (['CANCELED', 'INTERRUPTED'].includes(result?.status)) throw failure('cancelled');
    if (code !== 0 && code !== null && !id && !result) throw failure('execution_failed');
    // The CLI can label a print timeout SUCCESS while returning a partial answer.
    if (code !== 0 || !id || result?.status !== 'SUCCESS' || result.finished_reason === 'print_timeout' ||
        typeof result.response !== 'string') throw failure('outcome_unknown');

    // result.response can repeat the complete stream or supply its missing tail.
    if (!result.response.startsWith(text)) throw failure('outcome_unknown');
    const tail = result.response.slice(text.length);
    if (tail) {
      // Subscriber errors cannot establish a provider outcome.
      try { onText?.(tail); } catch { throw failure('outcome_unknown'); }
    }
    const turn = { conversationId: id, text: result.response };
    if (model) turn.model = model;
    const usage = {};
    for (const key of counters) {
      const n = result.usage?.[key];
      if (Number.isSafeInteger(n) && n >= 0) usage[key] = n;
    }
    if (Object.keys(usage).length) turn.usage = usage;
    return turn;
  }

  return { event, finish };
}

// One native process per authorized write. Discovery and session ownership belong to the caller.
export async function runTurn(options = {}) {
  const { executable, cwd, env, prompt, conversationId, signal, onText, onConversation } = options ?? {};
  if (typeof executable !== 'string' || !executable.trim() || executable.includes('\0') ||
      typeof cwd !== 'string' || !cwd || cwd.includes('\0') ||
      typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 64 * KiB ||
      (conversationId !== undefined && !validId(conversationId)) ||
      (signal !== undefined && !(signal instanceof AbortSignal)) ||
      (onText !== undefined && typeof onText !== 'function') ||
      (onConversation !== undefined && typeof onConversation !== 'function')) throw failure('invalid_request');
  if (signal?.aborted) throw failure('cancelled');

  const args = ['--no-server', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--disable-slash-commands', '--print-timeout', '15m'];
  // Agent execution modes are distinct from the approval policy reported by init.
  if (options.permissionMode === 'always-proceed') args.push('--dangerously-skip-permissions');
  else if (options.permissionMode === 'request-review') args.push('--settings', '{"agentMode":""}');
  else if (options.permissionMode !== undefined) throw failure('invalid_request');
  if (options.model) args.push('--model', options.model);
  if (conversationId) args.push('--conversation', conversationId);
  let child;
  try {
    child = childProcess.spawn(executable, args, {
      cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe',
    });
  } catch {
    throw failure('execution_failed');
  }

  const decoder = new TextDecoder('utf-8', { fatal: true });
  let outputBytes = 0;
  let line = '';
  let lineBytes = 0;
  let diagnostic = '';
  let diagnosticBytes = 0;
  let error, exitDeadline, drainDeadline, rootCode;
  const { promise: drained, resolve: done } = Promise.withResolvers();
  const terminate = code => {
    if (error) return;
    error = failure(code);
    if (rootCode === undefined) stop(child);
    else done();
  };
  const abort = () => {
    if (rootCode === 0 && line) {
      // Leave the final line intact so the reader still validates it and any trailing data.
      try {
        if (JSON.parse(line)?.event === 'result') return;
      } catch { /* An incomplete frame is still cancellable. */ }
    }
    terminate('cancelled');
  };
  const timeout = setTimeout(() => terminate('outcome_unknown'), 16 * 60_000);
  const stream = reader(options, () => {
    // A late abort cannot undo a terminal result. Still require a clean exit.
    signal?.removeEventListener('abort', abort);
    if (rootCode === undefined) exitDeadline = setTimeout(() => terminate('outcome_unknown'), exitGraceMs);
  });
  signal?.addEventListener('abort', abort, { once: true });
  child.once('exit', (code, exitSignal) => {
    rootCode = exitSignal ? null : code;
    clearTimeout(timeout);
    clearTimeout(exitDeadline);
    // A helper can inherit either pipe. Allow queued output to drain, then
    // release our handles without signalling the helper or waiting for EOF.
    if (error) done();
    else drainDeadline = setTimeout(done, drainGraceMs);
  });
  child.once('close', done);
  child.on('error', () => terminate('execution_failed'));
  // agy may close stdin early and still send a structured rejection on stdout.
  child.stdin.on('error', () => {});
  child.stdout.on('error', () => terminate('outcome_unknown'));
  child.stderr.on('error', () => terminate('outcome_unknown'));
  child.stderr.on('data', chunk => {
    if (error) return;
    diagnosticBytes += chunk.length;
    if (diagnosticBytes > maxDiagnostics) return terminate('outcome_unknown');
    diagnostic += chunk.toString('utf8');
    if (needsLogin.test(diagnostic)) terminate('authentication');
    diagnostic = diagnostic.slice(-64);
  });
  child.stdout.on('data', chunk => {
    if (error) return;
    outputBytes += chunk.length;
    if (outputBytes > maxOutput) return terminate('outcome_unknown');
    try {
      const parts = decoder.decode(chunk, { stream: true }).split('\n');
      for (const [i, part] of parts.entries()) {
        lineBytes += Buffer.byteLength(part);
        if (lineBytes > maxEvent) return terminate('outcome_unknown');
        line += part;
        if (i < parts.length - 1) {
          if (line.trim()) stream.event(line);
          if (error) return;
          line = '';
          lineBytes = 0;
        }
      }
    } catch {
      terminate('outcome_unknown');
    }
  });
  function finishOutput() {
    if (error) return;
    try {
      line += decoder.decode();
      if (line.trim()) stream.event(line);
    } catch {
      terminate('outcome_unknown');
    }
  }
  child.stdout.once('end', finishOutput);
  child.stdin.end(JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');
  await drained;
  clearTimeout(timeout);
  clearTimeout(exitDeadline);
  clearTimeout(drainDeadline);
  child.stdout.off('end', finishOutput);
  if (!child.stdout.readableEnded) finishOutput();
  child.stdin.destroy();
  child.stdout.destroy();
  child.stderr.destroy();
  signal?.removeEventListener('abort', abort);
  if (error) throw error;
  try {
    return stream.finish(rootCode);
  } catch (cause) {
    if (['authentication', 'provider_ineligible', 'cancelled', 'execution_failed'].includes(cause?.code)) {
      throw failure(cause.code);
    }
    throw failure('outcome_unknown');
  }
}
