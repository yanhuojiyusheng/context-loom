import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';

/**
 * Lossless storage codecs shared by the live database and offline migration.
 *
 * The original JSON text is the identity of a payload: compression never changes it, hashes
 * are taken over the uncompressed text, and inflating returns that exact text, so field order
 * and unknown fields survive. Whether a record reuses `rawResponse` for `response.raw` is
 * carried out of band in `rawShared` rather than by a sentinel inside the user's JSON.
 */
export interface EncodedRecordResponse {
  /** Deflated full response JSON, field order preserved. */
  response: Uint8Array;
  /** Deflated raw response stream, or null when `rawShared` points at `response.raw`. */
  rawResponse: Uint8Array | null;
  /** `response.raw` and `rawResponse` were byte-identical, so only one copy is stored. */
  rawShared: boolean;
}

/** `records.response_model` / `response_usage` 的 JSON 文本；缺失时为 null，不用缺省值代替。 */
export interface RecordResponseProjection {
  model: string | null;
  usage: string | null;
}

export function jsonHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function decodeJson(body: Uint8Array): string {
  return inflateSync(body).toString('utf8');
}

/**
 * Encode the response from its original JSON text. The text is deflated as-is, never
 * re-serialized, so whitespace, field order and unknown fields survive. `rawResponse` is the
 * already-decoded raw stream, or null when the legacy row never stored one; a null stream is
 * never shared, so an absent raw stream cannot collapse into an empty one.
 */
export function encodeRecordResponseText(
  text: string,
  rawResponse: string | null,
): EncodedRecordResponse {
  const raw = rawField(JSON.parse(text) as unknown);
  if (rawResponse !== null && raw !== undefined && raw === rawResponse) {
    return { response: deflateSync(text), rawResponse: null, rawShared: true };
  }
  return {
    response: deflateSync(text),
    rawResponse: rawResponse === null ? null : deflateSync(rawResponse),
    rawShared: false,
  };
}

/** Project the response's own `model` / `usage` for list and cost reads that skip the body. */
export function projectRecordResponse(response: unknown): RecordResponseProjection {
  return {
    model: projectedField(response, 'model'),
    usage: projectedField(response, 'usage'),
  };
}

/**
 * Omit `summary.usage` when the exact same JSON is already persisted in `records.response_usage`
 * on the same row. Losslessly restored on read via `hydrateSummaryUsage`.
 */
export function compactSummaryForStorage(
  summary: Record<string, unknown>,
  responseUsage: string | null,
): string {
  if (responseUsage !== null && Object.hasOwn(summary, 'usage')) {
    if (JSON.stringify(summary.usage) === responseUsage) {
      const copy = { ...summary };
      delete copy.usage;
      return JSON.stringify(copy);
    }
  }
  return JSON.stringify(summary);
}

/** Restore `summary.usage` from `records.response_usage` when deduplicated on disk. */
export function hydrateSummaryUsage(
  summary: Record<string, unknown>,
  responseUsage: unknown,
): void {
  if (Object.hasOwn(summary, 'usage')) return;
  if (typeof responseUsage !== 'string' || !responseUsage) return;
  try {
    summary.usage = JSON.parse(responseUsage);
  } catch {
    // Ignore malformed legacy values; summary stays readable.
  }
}

function projectedField(response: unknown, field: 'model' | 'usage'): string | null {
  if (typeof response !== 'object' || response === null || Array.isArray(response)) return null;
  const text = JSON.stringify((response as Record<string, unknown>)[field]);
  return text === undefined ? null : text;
}

function rawField(response: unknown): string | undefined {
  if (typeof response !== 'object' || response === null || Array.isArray(response))
    return undefined;
  const raw = (response as { raw?: unknown }).raw;
  return typeof raw === 'string' ? raw : undefined;
}
