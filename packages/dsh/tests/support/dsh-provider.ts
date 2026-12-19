import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setImmediate as nextEvent } from 'node:timers/promises';
import { type DshHost, openHost, temporaryRoot } from './installed-dsh.js';

const model = 'deepseek-flash';

async function mountSessionController(host: DshHost, root: string, baseURL: string, apiKeyEnv: string) {
  const { mount, separateStore } = host;
  await mount(separateStore ? 'deepseek-auth' : 'tool-executor-native');
  await mount('typert-registry');
  await mount('api-remote-access');
  await mount('api-gateway');
  await mount('agent-default-model', { provider: 'deepseek-official', model });
  await mount('attachment-local', { dshHome: root });
  await mount('fs-local', { cwd: root });
  await mount('storage');
  await mount('storage-json', { root: join(root, 'storage') });
  await mount('storage-domain', { backend: 'json' });
  await mount('workspace');
  await mount('session-query-sqlite', { path: ':memory:', openAt: 'never' });
  await mount('credentials-local', { dshHome: root, watch: false });
  for (const name of ['commands', 'client-connection', 'client-file-upload', 'api-session-controller']) {
    await mount(name);
  }
  await mount('llm-deepseek-api-key', { baseURL, apiKeyEnv, models: [{ id: model }], streamIdleTimeoutMs: 10_000 });
}

export async function waitFor(condition: () => boolean, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  while (!condition()) await nextEvent(undefined, { signal: deadline });
}

export function reply(response: ServerResponse, answer: string) {
  assert.ok(!response.destroyed && !response.writableEnded, 'expected a pending provider request');
  const frames = [
    { type: 'message_start', message: {
      id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 0 }
    } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: 'message_stop' }
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(frames.map(frame => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n').join(''));
}

// Buffer only requests to the isolated loopback provider. The test controls
// when each turn receives its reply so it can inspect the live DSH session.
async function startEndpoint(signal: AbortSignal) {
  const calls: { route: string; body: string; response: ServerResponse }[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => calls.push({ route: request.method + ' ' + request.url, body, response }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    baseURL: 'http://127.0.0.1:' + address.port,
    get count() { return calls.length; },
    async request(index: number) {
      await waitFor(() => calls.length > index, signal);
      const call = calls[index]!;
      assert.equal(call.route, 'POST /v1/messages');
      return call;
    },
    async close() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
  };
}

type Scenario = (host: DshHost, root: string, endpoint: Awaited<ReturnType<typeof startEndpoint>>) => Promise<void>;

export async function withInstalledProvider(t: TestContext, run: Scenario) {
  const root = await temporaryRoot(t);
  const endpoint = await startEndpoint(t.signal);
  const apiKeyEnv = 'ROVEWIRE_LOCAL_' + randomUUID().replaceAll('-', '');
  process.env[apiKeyEnv] = 'local-test-only';
  try {
    const host = await openHost(root);
    try {
      await mountSessionController(host, root, endpoint.baseURL, apiKeyEnv);
      await run(host, root, endpoint);
    } finally {
      await host.close();
    }
  } finally {
    delete process.env[apiKeyEnv];
    await endpoint.close();
  }
}
