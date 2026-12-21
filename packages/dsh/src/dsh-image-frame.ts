import { timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import { isRecord } from '@rovewire-labs/common/json';
import { limits } from '@rovewire-labs/common/manifest';
import { Rejection, type Row } from '@rovewire-labs/common/session-exchange';

const REQUEST_LIMIT = 24 * 1024 * 1024;
const IMAGE_LIMIT = 8 * 1024 * 1024;
const MEDIA = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export class RequestError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const invalidFrame = () => new RequestError('invalid_request', 'Invalid DSH session frame');

/** Reserve the declared JSON bytes per listener until dispatch settles, including on disconnect. */
export class DshFrames {
  private inFlight = 0;

  constructor(private readonly token: Buffer) {}

  async receive(socket: Readable, dispatch: (peer: string, command: Row) => Promise<object>): Promise<object> {
    const prefix = Buffer.alloc(4);
    let offset = 0;
    let reserved = 0;
    let frame: Buffer | undefined;
    try {
      for await (let chunk of socket.iterator({ destroyOnReturn: false })) {
        if (!frame) {
          const copied = chunk.copy(prefix, offset);
          offset += copied;
          if (offset < 4) continue;
          const size = prefix.readUInt32BE();
          if (!size) throw invalidFrame();
          if (size > REQUEST_LIMIT) throw new RequestError('payload_too_large', 'DSH session request is too large');
          if (this.inFlight + size > limits.scratch_bytes!) throw new RequestError('backpressure', 'DSH session receiver is busy');
          reserved = size;
          this.inFlight += size;
          frame = Buffer.alloc(size);
          chunk = chunk.subarray(copied);
          offset = 0;
        }
        if (offset + chunk.length > frame.length) throw invalidFrame();
        offset += chunk.copy(frame, offset);
      }
      if (!frame || offset !== frame.length) throw invalidFrame();
      let input: unknown;
      try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(frame)); }
      catch { throw invalidFrame(); }
      if (!isRecord(input) || typeof input.token !== 'string' || input.token.length !== this.token.length ||
          !/^[a-f0-9]{64}$/i.test(input.token) || !timingSafeEqual(this.token, Buffer.from(input.token))) {
        throw new RequestError('authentication', 'DSH adapter authentication failed');
      }
      if (typeof input.peer !== 'string' || !/^[a-f0-9]{64}$/.test(input.peer) ||
          input.revision !== 3 || !isRecord(input.command)) throw invalidFrame();
      return await dispatch(input.peer, input.command);
    } finally {
      this.inFlight -= reserved;
    }
  }
}

function clamp(value: unknown, max: number) {
  return value === undefined ? max :
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, max) : 0;
}

// Node's base64 decoder accepts whitespace and alternate alphabets. Validate the
// alphabet and round-trip only the tail quartet to check padding without copying the image.
function imageBytes(data: string) {
  if (!data || data.length % 4) throw new Rejection('invalid_request');
  const tail = data.slice(-4);
  if (/[^A-Za-z0-9+/]/.test(data.slice(0, -4)) || Buffer.from(tail, 'base64').toString('base64') !== tail) {
    throw new Rejection('invalid_request');
  }
  return data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
}

export type PromptPart = { type: 'text'; text: string } | { type: 'image'; mediaType: string; data: string };

export function promptContent(parts: unknown[], resources: Row = {}, service?: unknown): PromptPart[] {
  const config = isRecord(service) && isRecord(service.imageLimits) ? service.imageLimits : {};
  const maxImage = clamp(config.maxImageBytes, IMAGE_LIMIT);
  const maxTotal = clamp(config.maxMessageImageBytes, 2 * IMAGE_LIMIT);
  const maxCount = clamp(config.maxImagesPerMessage, 8);
  const ids = new Set<string>();
  const images = new Map<string, { data: string; mediaType: string }>();
  let count = 0;
  let total = 0;
  const content: PromptPart[] = [];
  for (const part of parts) {
    if (!isRecord(part) || typeof part.id !== 'string' || ids.has(part.id)) throw new Rejection('invalid_request');
    ids.add(part.id);
    if (part.type === 'text' && typeof part.text === 'string') {
      content.push({ type: 'text', text: part.text });
      continue;
    }
    if (part.type !== 'image') throw new Rejection('unsupported_capability');
    if (typeof part.resource_id !== 'string' || !Object.hasOwn(resources, part.id)) throw new Rejection('invalid_request');
    const resource = resources[part.id];
    if (!isRecord(resource) || Object.keys(resource).length !== 2 ||
        typeof resource.data !== 'string' || typeof resource.media_type !== 'string') throw new Rejection('invalid_request');
    const { data, media_type: mediaType } = resource;
    if (!MEDIA.has(mediaType) || (Array.isArray(config.mediaTypes) && !config.mediaTypes.includes(mediaType))) {
      throw new Rejection('unsupported_capability');
    }
    const size = imageBytes(data);
    total += size;
    if (++count > maxCount || size > maxImage || total > maxTotal) throw new Rejection('payload_too_large');
    const existing = images.get(part.resource_id);
    if (existing && (existing.data !== data || existing.mediaType !== mediaType)) throw new Rejection('invalid_request');
    images.set(part.resource_id, { data, mediaType });
    content.push({ type: 'image', mediaType, data });
  }
  if (Object.keys(resources).length !== count) throw new Rejection('invalid_request');
  return content;
}
