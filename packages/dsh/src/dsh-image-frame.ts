import { createHash, timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import { isRecord } from './json.js';
import { exchange } from './session-exchange.js';

const REQUEST_LIMIT = 64 * 1024 + 256;
const RAW_HEADER_LIMIT = 80 * 1024;
const IMAGE_LIMIT = 8 * 1024 * 1024;
const MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export class RequestError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const invalid = () => new RequestError('invalid_request', 'Invalid DSH session frame');
const tooLarge = () => new RequestError('payload_too_large', 'DSH session request is too large');

// The prefix counts only the JSON header. One TCP read may include the prefix,
// the entire header and bytes from several images.
class FrameReader {
  private pending: Buffer = Buffer.alloc(0);

  constructor(private readonly chunks: AsyncIterator<Buffer>) {}

  async read(size: number) {
    const data = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      if (!this.pending.length) {
        const chunk = await this.chunks.next();
        if (chunk.done) throw invalid();
        this.pending = chunk.value;
      }
      const copied = this.pending.copy(data, offset);
      offset += copied;
      this.pending = this.pending.subarray(copied);
    }
    return data;
  }

  async finish() {
    if (this.pending.length || !(await this.chunks.next()).done) throw invalid();
  }
}

function header(bytes: Buffer, token: Buffer) {
  let input: unknown;
  try { input = JSON.parse(bytes.toString('utf8')); }
  catch { throw invalid(); }
  const supplied = isRecord(input) && typeof input.token === 'string' ? Buffer.from(input.token) : Buffer.alloc(0);
  if (supplied.length !== token.length || !timingSafeEqual(token, supplied)) {
    throw new RequestError('authentication', 'DSH adapter authentication failed');
  }
  if (!isRecord(input) || typeof input.peer !== 'string' || !/^[a-f0-9]{64}$/.test(input.peer)
      || input.revision !== 2 || !isRecord(input.command)) throw invalid();
  return { peer: input.peer, command: input.command };
}

function limits(service: unknown) {
  const config = isRecord(service) && isRecord(service.imageLimits) ? service.imageLimits : {};
  const clamp = (value: unknown, max: number) => value === undefined ? max :
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, max) : 0;
  return {
    image_bytes: Math.min(clamp(config.maxImageBytes, IMAGE_LIMIT), clamp(config.maxMessageImageBytes, IMAGE_LIMIT)),
    image_count: clamp(config.maxImagesPerMessage, 8),
  };
}

function images(command: Record<string, unknown>, budget: ReturnType<typeof limits>) {
  let x;
  try { x = exchange(command.exchange); }
  catch { throw invalid(); }
  if (x.op !== 'message.submit' || !Array.isArray(x.body.content)) throw invalid();
  const parts: { part: Record<string, unknown>; size: number }[] = [];
  let total = 0;
  for (const part of x.body.content) {
    if (!isRecord(part)) throw invalid();
    if (part.type === 'text' && typeof part.text === 'string') continue;
    if (part.type !== 'image' || part.data !== undefined
        || typeof part.id !== 'string' || !part.id || Buffer.byteLength(part.id) > 256
        || typeof part.resource_id !== 'string' || !part.resource_id || Buffer.byteLength(part.resource_id) > 256
        || typeof part.media_type !== 'string' || !MEDIA_TYPES.has(part.media_type)
        || typeof part.bytes !== 'string' || !/^[1-9][0-9]*$/.test(part.bytes)
        || typeof part.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(part.sha256)
        || (part.name !== undefined && typeof part.name !== 'string')) throw invalid();
    const size = Number(part.bytes);
    total += size;
    if (total > budget.image_bytes || parts.length >= budget.image_count) throw tooLarge();
    parts.push({ part, size });
  }
  if (!parts.length) throw invalid();
  return { parts, total };
}

type Dispatch = (peer: string, command: Record<string, unknown>) => Promise<object>;

/** One budget per listening host, held through native admission. */
export class DshFrames {
  private inFlight = 0;

  constructor(private readonly token: Buffer, private readonly attachments: () => unknown) {}

  async receive(socket: Readable, dispatch: Dispatch): Promise<object> {
    const chunks = socket.iterator({ destroyOnReturn: false });
    const reader = new FrameReader(chunks);
    let reserved = 0;
    try {
      const length = (await reader.read(4)).readUInt32BE();
      if (!length) throw invalid();
      if (length > RAW_HEADER_LIMIT) throw tooLarge();
      const { peer, command } = header(await reader.read(length), this.token);
      const raw = command.image_transport === 'raw_v1';
      if (length > REQUEST_LIMIT && !(raw && command.op === 'host_exchange')) throw tooLarge();
      if (command.op === 'hello') {
        await reader.finish();
        const base = { capability: 'host_session_v1_r2', revision: 2 };
        return raw ? { ...base, image_transport: 'raw_v1', ...limits(this.attachments()) } : base;
      }
      if (command.image_transport !== undefined) {
        if (!raw || command.op !== 'host_exchange') throw invalid();
        const { parts, total } = images(command, limits(this.attachments()));
        if (this.inFlight + total > 2 * IMAGE_LIMIT) {
          throw new RequestError('backpressure', 'DSH image receiver is busy');
        }
        reserved = total;
        this.inFlight += total;
        for (const { part, size } of parts) {
          const data = await reader.read(size);
          if (createHash('sha256').update(data).digest('hex') !== part.sha256) throw invalid();
          part.data = data.toString('base64');
        }
      }
      await reader.finish();
      return await dispatch(peer, command);
    } finally {
      this.inFlight -= reserved;
      await chunks.return?.();
    }
  }
}
