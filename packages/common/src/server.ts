import { timingSafeEqual } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { hello, limits, validReply, validRequest } from './manifest.js';
import { row, type Row } from './session-exchange.js';

interface Connector {
  exchange(peer: string, command: unknown, signal?: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
}

// Exchanges need room for the R3 request plus private Gateway routing metadata.
const textFrameLimit = 2 * limits.request_bytes!;
const mediaFrameLimit = 24 * 1024 * 1024;
const tokenPattern = /^[a-f0-9]{64}$/i;
const imports = new Set(['history.page', 'sync.snapshot', 'sync.pull']);

async function read(socket: Socket, frameLimit: number, reserve: () => boolean): Promise<unknown> {
  let size = 0;
  let bytes = Buffer.allocUnsafe(textFrameLimit + 4);
  let expected: number | undefined;
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    if (size + chunk.length > frameLimit + 4) throw new Error();
    if (expected === undefined && size + chunk.length >= 4) {
      chunk.copy(bytes, size, 0, 4 - size);
      expected = bytes.readUInt32BE() + 4;
      if (expected > frameLimit + 4) throw new Error();
      if (expected > bytes.length) {
        if (!reserve()) throw new Error();
        const frame = Buffer.allocUnsafe(expected);
        bytes.copy(frame, 0, 0, size);
        bytes = frame;
      }
    }
    if (expected !== undefined && size + chunk.length > expected) throw new Error();
    size += chunk.copy(bytes, size);
  }
  if (size <= 4 || bytes.readUInt32BE() !== size - 4) throw new Error();
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(4, size)));
}

const loading = new Set([
  'session.create', 'session.bind', 'session.resume', 'session.fork_latest', 'session.rename',
  'model.select', 'reasoning.select', 'permission.select', 'mode.select',
  'message.submit', 'queue.update', 'command.invoke', 'context.compact',
  'sync.snapshot', 'sync.pull', 'state.read', 'history.page',
]);
async function dispatch(host: Connector, token: Buffer, value: unknown, signal: AbortSignal, extend: () => void) {
  if (!row(value) || Object.keys(value).length !== 4 || value.revision !== 3 ||
      typeof value.peer !== 'string' || !/^[a-f0-9]{64}$/.test(value.peer) ||
      typeof value.token !== 'string' || !tokenPattern.test(value.token) ||
      !timingSafeEqual(token, Buffer.from(value.token)) || !row(value.command)) throw new Error();
  const { command, peer } = value;
  if (command.op === 'hello' && Object.keys(command).length === 1) return hello;
  if (command.op !== 'host_exchange' || Object.keys(command).length !== 2 || !row(command.exchange)) throw new Error();
  const { route, resources, ...request } = command.exchange;
  if ((route !== undefined && !row(route)) || (route?.import && (!imports.has(String(request.op)) || route.import !== true)) ||
      (resources !== undefined && !row(resources)) ||
      !validRequest(request) || Buffer.byteLength(JSON.stringify(request)) > limits.request_bytes!) throw new Error();
  signal.throwIfAborted();
  // A validated session operation can need a cold CLI start or a network
  // project scan. Keep the short read deadline for unauthenticated peers.
  if (loading.has(String(request.op))) extend();
  const reply = await host.exchange(peer, command.exchange, signal);
  if (!row(reply) || reply.revision !== 3 || reply.op !== request.op || reply.request_id !== request.request_id ||
      (!validReply(reply) && !importPage(route, reply))) throw new Error();
  return reply;
}

// The Gateway uses a private checkpoint for importing native history.
function importPage(route: unknown, reply: Row) {
  if (!row(route) || route.import !== true || !row(reply.result) || Object.keys(reply).length !== 4) return false;
  const page = reply.result;
  if (page.resync_required === true) {
    return Object.keys(page).length === 3 && typeof page.reason === 'string' && typeof page.head === 'string';
  }
  return Object.keys(page).length === 3 && Array.isArray(page.records) && page.records.every(row) &&
    typeof page.has_more === 'boolean' && (typeof page.checkpoint === 'string' || row(page.checkpoint));
}

export function serve(host: Connector, token: string, port: number, media = false) {
  let transfers = 0;
  if (typeof token !== 'string' || !tokenPattern.test(token)) throw new Error('Invalid adapter token');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid adapter port');
  const secret = Buffer.from(token);
  const sockets = new Map<Socket, AbortController>();
  const server = createServer({ allowHalfOpen: true }, socket => {
    const controller = new AbortController();
    sockets.set(socket, controller);
    // Expiry must be visible before the next pending native operation can
    // dispatch. The socket close event is delivered on a later event turn.
    const expire = () => { controller.abort(); socket.destroy(); };
    const receivedAt = performance.now();
    let timer = setTimeout(expire, 35000);
    socket.on('error', expire);
    socket.once('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
      controller.abort();
    });
    let reserved = false;
    void read(socket, media ? mediaFrameLimit : textFrameLimit, () => {
      if (transfers >= limits.transfer_count!) return false;
      reserved = true;
      transfers++;
      return true;
    })
      .then(value => dispatch(host, secret, value, controller.signal, () => {
        clearTimeout(timer);
        // Receiving and validating a large request is part of the same
        // session budget, which must expire before the Gateway link does.
        const remaining = 100000 - (performance.now() - receivedAt);
        if (remaining <= 0) {
          expire();
          throw new Error();
        }
        timer = setTimeout(expire, remaining);
      }))
      .then(body => {
        if (socket.destroyed) return;
        const bytes = Buffer.from(JSON.stringify({ status: 'ok', body }));
        if (bytes.length > limits.reply_bytes!) throw new Error();
        const prefix = Buffer.alloc(4);
        prefix.writeUInt32BE(bytes.length);
        socket.write(prefix);
        socket.end(bytes);
      })
      .catch(() => socket.destroy())
      .finally(() => { if (reserved) transfers--; });
  });
  server.maxConnections = limits.rpc_count!;
  let closing: Promise<void> | undefined;
  async function close() {
    const stopped = new Promise<void>(resolve => server.close(() => resolve()));
    for (const [socket, controller] of sockets) {
      controller.abort();
      socket.destroy();
    }
    await Promise.all([stopped, host.close()]);
  }
  return Object.assign(server, { shutdown: () => closing ??= close() }).listen(port, '127.0.0.1');
}
