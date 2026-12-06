import { checkReadDeadline } from './read-deadline.ts';

const encoder = new TextEncoder();
/** Bytes buffered before the serializer hands the event loop back to timers and sockets. */
const defaultChunkBytes = 256 * 1024;
/** Milliseconds of continuous work before the same hand-off. */
const defaultSliceMs = 8;

export interface EncodeOptions {
  chunkBytes?: number;
  sliceMs?: number;
  yield?: () => Promise<void>;
}

/**
 * Serialize a read response in slices, checking the read deadline between them.
 *
 * `JSON.stringify` over a full history page is synchronous work of several hundred milliseconds. A
 * deadline can only fire from the event loop, so stringifying the whole value first would always
 * answer after doing the work. Walking the value ourselves keeps the gap between checks to a few
 * milliseconds at any depth, so an expiring read answers its retryable 503 long before the body is
 * finished. A single oversized leaf (one huge string) still serializes in one call: the proxy caps
 * every request body at 32 MiB, so that bound is finite and documented.
 */
export async function encodeJsonParts(
  value: unknown,
  options: EncodeOptions = {},
): Promise<{ parts: Uint8Array[]; total: number }> {
  const writer = new Writer(options);
  await writer.write(jsonValue(value, ''));
  return writer.finishParts();
}

export async function encodeJson(value: unknown, options: EncodeOptions = {}): Promise<Uint8Array> {
  const { parts, total } = await encodeJsonParts(value, options);
  if (parts.length === 1 && parts[0]) return parts[0];
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  checkReadDeadline();
  return bytes;
}

function jsonValue(value: unknown, key: string): unknown {
  if (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function' || typeof value === 'bigint')
  ) {
    const custom = (value as { toJSON?: unknown }).toJSON;
    if (typeof custom === 'function') return Reflect.apply(custom, value, [key]);
  }
  return value;
}

class Writer {
  private readonly parts: Uint8Array[] = [];
  private readonly seen = new Set<object>();
  private readonly chunkBytes: number;
  private readonly sliceMs: number;
  private readonly yieldTo: () => Promise<void>;
  private buffer = '';
  private last = performance.now();
  private steps = 0;

  constructor(options: EncodeOptions) {
    this.chunkBytes = options.chunkBytes ?? defaultChunkBytes;
    this.sliceMs = options.sliceMs ?? defaultSliceMs;
    this.yieldTo = options.yield ?? (() => new Promise((resolve) => setImmediate(resolve)));
  }

  private flush() {
    if (!this.buffer) return;
    this.parts.push(encoder.encode(this.buffer));
    this.buffer = '';
  }

  private shouldYield(): boolean {
    if (this.buffer.length >= this.chunkBytes || this.sliceMs <= 0) return true;
    return (++this.steps & 63) === 0 && performance.now() - this.last >= this.sliceMs;
  }

  private async hand(): Promise<void> {
    this.flush();
    checkReadDeadline();
    await this.yieldTo();
    checkReadDeadline();
    this.last = performance.now();
  }

  private writePrimitive(value: unknown): boolean {
    if (value === null) {
      this.buffer += 'null';
      return true;
    }
    switch (typeof value) {
      case 'string':
        this.buffer += JSON.stringify(value);
        return true;
      case 'number':
        this.buffer += Number.isFinite(value) ? String(value) : 'null';
        return true;
      case 'boolean':
        this.buffer += value ? 'true' : 'false';
        return true;
      case 'bigint':
        throw new TypeError('Do not know how to serialize a BigInt');
      case 'object':
        return false;
      default:
        // Object properties with these values are skipped before reaching the writer.
        this.buffer += 'null';
        return true;
    }
  }

  async write(value: unknown): Promise<void> {
    if (this.writePrimitive(value)) return;
    const obj = value as object;
    if (this.seen.has(obj)) throw new TypeError('Converting circular structure to JSON');
    this.seen.add(obj);
    try {
      if (Array.isArray(obj)) {
        this.buffer += '[';
        const length = obj.length;
        for (let index = 0; index < length; index++) {
          if (index > 0) this.buffer += ',';
          if (this.shouldYield()) await this.hand();
          const element = jsonValue(obj[index], String(index));
          if (!this.writePrimitive(element)) await this.write(element);
        }
        this.buffer += ']';
        return;
      }
      // Plain data only: responses are JSON payloads assembled from stored rows.
      this.buffer += '{';
      let written = 0;
      const object = obj as Record<string, unknown>;
      for (const key of Object.keys(object)) {
        if (this.shouldYield()) await this.hand();
        const item = jsonValue(object[key], key);
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
        if (written++ > 0) this.buffer += ',';
        this.buffer += `${JSON.stringify(key)}:`;
        if (!this.writePrimitive(item)) await this.write(item);
      }
      this.buffer += '}';
    } finally {
      this.seen.delete(obj);
    }
  }

  finishParts(): { parts: Uint8Array[]; total: number } {
    this.flush();
    let total = 0;
    for (const part of this.parts) total += part.length;
    checkReadDeadline();
    return { parts: this.parts, total };
  }
}
