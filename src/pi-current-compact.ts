import { imageSize } from 'image-size';
import type { PiNativeContext } from './pi-current.ts';
import { piCurrentRequest } from './pi-current-context.ts';
import { object } from './protocol.ts';
import type { RequestBody } from './storage.ts';

/** A compact image part keeps its request shape; the browser only replaces the payload on demand. */
export type PiCurrentImageMarker = {
  ref: string;
  bytes: number;
  mimeType: string;
  width?: number;
  height?: number;
};

export type PiCurrentOmitted = { images: number; bytes: number };

export type PiCurrentCompact = {
  request: RequestBody & { messages: unknown[]; tools: unknown[] };
  omitted: PiCurrentOmitted;
};

type ImagePayload = { data: string; mimeType: string; bytes: number };

const imageTypes = new Set(['image', 'image_url', 'input_image']);
const headerBytes = 87_384; // base64 text for roughly 64 KiB of image data.
const base64Sample = 4096; // One session can carry hundreds of megabytes of base64; validate a window.

/**
 * Shape check for base64 text. Scanning every byte of a large payload costs seconds, and a length
 * that cannot be base64 (unpadded payloads are `% 4` of 0, 2 or 3) rejects the same broken input.
 * Both ends are checked because a single-payload image can be hundreds of megabytes.
 */
function base64Text(data: string): boolean {
  if (!data || data.length % 4 === 1) return false;
  const shape = /^[A-Za-z0-9+/]*={0,2}$/;
  return shape.test(data.slice(0, base64Sample)) && shape.test(data.slice(-base64Sample));
}

function imageDataUrl(value: string): ImagePayload | undefined {
  if (!value.startsWith('data:')) return undefined;
  const comma = value.indexOf(',');
  if (comma < 0) return undefined;
  const header = value.slice(5, comma);
  if (!/(?:^|;)base64(?:;|$)/i.test(header)) return undefined;
  const data = value.slice(comma + 1);
  if (!base64Text(data)) return undefined;
  return {
    data,
    mimeType: header.split(';')[0] || 'application/octet-stream',
    bytes: Buffer.byteLength(data, 'base64'),
  };
}

function imagePayload(part: Record<string, unknown>): ImagePayload | undefined {
  if (!imageTypes.has(String(part.type))) return undefined;
  const url = typeof part.image_url === 'string' ? part.image_url : object(part.image_url).url;
  if (typeof url === 'string') return imageDataUrl(url);
  const source = object(part.source);
  const data = typeof source.data === 'string' ? source.data : part.data;
  if (typeof data !== 'string' || !base64Text(data)) return undefined;
  const mimeType =
    (typeof source.media_type === 'string' ? source.media_type : undefined) ??
    (typeof part.mimeType === 'string' ? part.mimeType : undefined) ??
    (typeof part.media_type === 'string' ? part.media_type : undefined) ??
    'application/octet-stream';
  return { data, mimeType, bytes: Buffer.byteLength(data, 'base64') };
}

// Image dimensions come from the header first; a few formats need the whole payload before the
// dimension marker is known, and an unreadable image must stay unknown instead of a guessed count.
function imageDimensions(data: string): { width: number; height: number } | undefined {
  for (const length of data.length > headerBytes ? [headerBytes, data.length] : [data.length]) {
    try {
      const size = imageSize(Buffer.from(data.slice(0, length), 'base64'));
      if (size.width > 0 && size.height > 0) return { width: size.width, height: size.height };
    } catch {
      /* Try the complete payload before declaring the dimensions unknown. */
    }
  }
  return undefined;
}

function compactPart(part: Record<string, unknown>, payload: ImagePayload, ref: string) {
  const dimensions = imageDimensions(payload.data);
  const marker: PiCurrentImageMarker = {
    ref,
    bytes: payload.bytes,
    mimeType: payload.mimeType,
    ...(dimensions ? dimensions : {}),
  };
  const compacted: Record<string, unknown> = { ...part, loom: marker };
  if (part.image_url !== undefined)
    compacted.image_url =
      typeof part.image_url === 'string' ? '' : { ...object(part.image_url), url: '' };
  if (part.source !== undefined) compacted.source = { ...object(part.source), data: '' };
  if (part.data !== undefined) compacted.data = '';
  return compacted;
}

/**
 * Replace inline image data with path-addressed markers. Message order, tool order, text,
 * reasoning and image part positions are unchanged, and the original snapshot is not mutated.
 */
export function compactPiCurrentRequest(snapshot: PiNativeContext): PiCurrentCompact {
  const request = piCurrentRequest(snapshot);
  const omitted: PiCurrentOmitted = { images: 0, bytes: 0 };
  const messages = request.messages.map((value, index) => {
    const message = object(value);
    if (!Array.isArray(message.content)) return value;
    let changed = false;
    const content = message.content.map((part, position) => {
      const item = object(part);
      const payload = imagePayload(item);
      if (!payload) return part;
      changed = true;
      omitted.images += 1;
      omitted.bytes += payload.bytes;
      return compactPart(item, payload, `messages[${index}].content[${position}]`);
    });
    return changed ? { ...message, content } : value;
  });
  return { request: { ...request, messages }, omitted };
}

/** Resolve a token/content path such as `messages[3].content[1]` without prototype traversal. */
export function piCurrentPathValue(root: unknown, path: string): unknown {
  if (!path || path.length > 512) return undefined;
  const keys = path.split(/[.[\]]+/).filter(Boolean);
  if (!keys.length || keys.length > 32) return undefined;
  let value = root;
  for (const key of keys) {
    if (Array.isArray(value)) {
      if (!/^\d+$/.test(key)) return undefined;
      const index = Number(key);
      if (!Number.isSafeInteger(index) || index >= value.length) return undefined;
      value = value[index];
    } else {
      const item = object(value);
      if (!Object.hasOwn(item, key)) return undefined;
      value = item[key];
    }
  }
  return value;
}
