import assert from 'node:assert/strict';

const args = process.argv.slice(2);
const id = 'e51f1303-b22d-4a22-9757-ffae6eb1e675';
const mode = process.env.SCENARIO;
const options = ['--no-server', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--disable-slash-commands', '--print-timeout', '15m'];
if (mode === 'proceed' || mode === 'ignored') options.push('--dangerously-skip-permissions');
if (mode === 'resume') options.push('--conversation', id);
if (mode === 'mismatch') options.push('--conversation', 'different');
assert.deepEqual(args, options);

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const prompt = mode === 'exact' ? 'x'.repeat(64 * 1024) : '/continue\n--option "example" 🌕';
assert.equal(input, JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n');
const write = data => process.stdout.write(JSON.stringify(data) + '\n');
const result = fields => write({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', ...fields } });
const step = fields => write({ event: 'step_update', step_update: {
  conversation_id: id, step_type: 'agent_response', state: 'ACTIVE', ...fields,
} });

const rejections = {
  missing: 'private failure',
  ineligible: 'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
  eligibilityUnavailable: 'Eligibility check failed: service is not currently available in your location.',
  resultLogin: 'Eligibility check failed: authentication required.',
};
if (mode === 'login') {
  process.stderr.write('Authentication required. private login diagnostic');
  setInterval(() => {}, 60_000);
} else if (Object.hasOwn(rejections, mode)) {
  result({ status: 'ERROR', error: rejections[mode] });
  process.exitCode = 1;
} else {
  const init = { event: 'init', conversation_id: id, init: { model: 'fixture', permission_mode: 'request-review' } };
  if (mode === 'proceed') init.init.permission_mode = 'always-proceed';
  if (mode === 'unsafe') init.init.permission_mode = '';
  write(init);
  switch (mode) {
    case 'proceed':
    case 'ignored':
    case 'resume':
    case 'stream': {
      process.stderr.write('private warning');
      step({ step_type: 'tool', tool_info: { output: 'private output' }, text_delta: 'private' });
      step({ text_delta: 'go' });
      step({ text_delta: 'go' });
      const end = Buffer.from(JSON.stringify({ event: 'step_update', step_update: {
        conversation_id: id, step_type: 'agent_response', state: 'DONE', text_delta: ' 🌕',
      } }) + '\r\n');
      const split = end.indexOf('🌕') + 1;
      await new Promise(resolve => process.stdout.write(end.subarray(0, split), resolve));
      process.stdout.write(end.subarray(split));
      result({ response: 'gogo 🌕', usage: { total_tokens: 12, output_tokens: -1, extra: 'private' } });
      break;
    }
    case 'hang':
      setInterval(() => {}, 60_000);
      break;
    case 'tail':
      step({ text_delta: 'go' });
      result({ response: 'gone' });
      break;
    case 'invalid': process.stdout.write('private syntax error\n'); break;
    case 'utf8': process.stdout.write(Buffer.from([0xff])); break;
    case 'long': process.stdout.write('a'.repeat(1024 * 1024 + 1)); break;
    case 'limit': for (let i = 0; i < 9; i++) step({ step_type: 'tool', text_delta: 'x'.repeat(1000000) }); break;
    case 'stderr': process.stderr.write('x'.repeat(65537)); break;
    case 'wrongStep': step({ conversation_id: 'unexpected', text_delta: 'private' }); break;
    case 'wrongResult': result({ conversation_id: 'unexpected', response: 'private' }); break;
    case 'repeat': result({ response: 'ok' }); result({ response: 'ok' }); break;
    case 'partial': result({ response: 'ok', finished_reason: 'print_timeout' }); break;
    case 'unsafe': result({ response: 'ok' }); break;
    case 'lost': process.exitCode = 1; break;
    case 'conflict': result({ response: 'ok' }); process.exitCode = 1; break;
    case 'stalled-exit':
      result({ response: 'ok' });
      setInterval(() => {}, 60_000);
      break;
    case 'cancel': result({ status: 'CANCELED' }); break;
    default: process.stdout.write(JSON.stringify({ event: 'result',
      result: { conversation_id: id, status: 'SUCCESS', response: 'complete' } }));
  }
}
