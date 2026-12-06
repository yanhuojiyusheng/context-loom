/**
 * Query projection of one pi history entry, written next to its compressed body.
 *
 * Every field mirrors one `json_extract` path that the list, home, preview, clone-identity and
 * cost queries used to run on the full entry text. Scalars keep their SQLite storage class
 * (text / integer / real / null) so guards such as `typeof(...) IN ('integer', 'real')` still
 * describe the original value, and nested objects or arrays fall back to their JSON text exactly
 * like `json_extract` does for a non-scalar path result.
 *
 * The migration reads old `pi_entries.raw` through the same function, so a migrated entry gets
 * byte-identical projection values to one written by the live sync path.
 */
export type PiEntryScalar = string | number | null;

export type PiEntryProjection = {
  role: PiEntryScalar;
  model: PiEntryScalar;
  responseModel: PiEntryScalar;
  responseId: PiEntryScalar;
  /** Original JSON string types for role/model/responseModel/responseId (bits 0–3). */
  textFields: number;
  name: PiEntryScalar;
  /** First-user title candidate, at most 1000 Unicode characters; the full text is in the body. */
  firstText: string | null;
  /** Raw `content` (string) or `content[0].text` (string), cut to 1000 characters. */
  preview: string | null;
  /** Pi provider ID recorded on assistant messages or model_change entries; '' when absent. */
  provider: string;
  input: PiEntryScalar;
  output: PiEntryScalar;
  cacheRead: PiEntryScalar;
  cacheWrite: PiEntryScalar;
  cacheWrite1h: PiEntryScalar;
  /** `usage.cacheWrite1h` existed, even when its value is not a usable number. */
  hasCacheWrite1h: number;
  totalTokens: PiEntryScalar;
};

export function extractPiEntryProvider(raw: unknown): string {
  const entry = object(raw);
  const message = object(entry?.message);
  const candidate =
    typeof message?.provider === 'string'
      ? message.provider
      : typeof entry?.provider === 'string'
        ? entry.provider
        : '';
  return candidate.trim();
}

export function projectPiEntry(raw: unknown): PiEntryProjection {
  const entry = object(raw);
  const message = object(entry?.message);
  const usage = object(message?.usage);
  const content = message?.content;
  const first = Array.isArray(content) ? object(content[0]) : null;
  const contentFirstText = typeof first?.text === 'string' ? first.text : null;
  return {
    role: scalar(message?.role) ?? null,
    model: scalar(message?.model) ?? null,
    responseModel: scalar(message?.responseModel) ?? null,
    responseId: scalar(message?.responseId) ?? null,
    textFields: [
      message?.role,
      message?.model,
      message?.responseModel,
      message?.responseId,
    ].reduce<number>((mask, value, bit) => mask | (typeof value === 'string' ? 1 << bit : 0), 0),
    name: scalar(entry?.name) ?? null,
    firstText: boundedText(contentFirstText ?? (typeof content === 'string' ? content : null)),
    preview: previewOf(content),
    provider: extractPiEntryProvider(raw),
    input: scalar(usage?.input) ?? null,
    output: scalar(usage?.output) ?? null,
    cacheRead: scalar(usage?.cacheRead) ?? null,
    cacheWrite: scalar(usage?.cacheWrite) ?? null,
    cacheWrite1h: scalar(usage?.cacheWrite1h) ?? null,
    hasCacheWrite1h: usage !== null && usage.cacheWrite1h !== undefined ? 1 : 0,
    totalTokens: scalar(usage?.totalTokens) ?? null,
  };
}

/**
 * The message shape the cost parser reads, rebuilt from projection values only. `responseId` is
 * kept for reconciliation; `snapshotPiReply` ignores it.
 */
export function projectedPiMessage(fields: {
  role: unknown;
  model: unknown;
  responseModel: unknown;
  responseId: unknown;
  textFields: unknown;
  input: unknown;
  output: unknown;
  cacheRead: unknown;
  cacheWrite: unknown;
  cacheWrite1h: unknown;
  hasCacheWrite1h: unknown;
}): Record<string, unknown> {
  return {
    // SQL JSON projections render objects as text. Preserve the original string types so an
    // object cannot turn into a response-model override or match a real string response ID.
    role: Number(fields.textFields) & 1 ? fields.role : null,
    model: Number(fields.textFields) & 2 ? fields.model : null,
    responseModel: Number(fields.textFields) & 4 ? fields.responseModel : null,
    responseId: Number(fields.textFields) & 8 ? fields.responseId : null,
    usage: {
      input: fields.input,
      output: fields.output,
      cacheRead: fields.cacheRead,
      cacheWrite: fields.cacheWrite,
      // A missing field must stay missing: `snapshotPiReply` rejects an explicitly invalid one.
      ...(Number(fields.hasCacheWrite1h) === 1 ? { cacheWrite1h: fields.cacheWrite1h } : {}),
    },
  };
}

/** Plain object only, so an array path segment behaves like `json_extract`'s NULL. */
function object(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * One `json_extract` value as a SQLite-bindable scalar.
 *
 * JSON booleans are the exception to the storage-class parity above: `json_extract` reports them
 * as 1/0, which would let `typeof(...) IN ('integer', 'real')` count a boolean `usage.input` as
 * tokens and let `snapshotPiReply` price it. They are stored as the JSON text `'true'`/`'false'`
 * instead, so the numeric guards and the cost parser reject them exactly like the original value
 * (whose `json_type` is `true`/`false`, never `integer`/`real`).
 */
function scalar(value: unknown): PiEntryScalar {
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case 'string':
    case 'number':
      return value;
    case 'boolean':
      return value ? 'true' : 'false';
    case 'object':
      return JSON.stringify(value) ?? null;
    default:
      return null;
  }
}

function previewOf(content: unknown): string | null {
  const first = Array.isArray(content) ? object(content[0]) : null;
  const text =
    typeof content === 'string' ? content : typeof first?.text === 'string' ? first.text : null;
  // SQLite's substr() counts characters, not UTF-16 units.
  return boundedText(text);
}

function boundedText(text: string | null): string | null {
  // Two UTF-16 units per character at most; don't allocate an array of a multi-MiB tool result.
  return text === null || text.length <= 1000
    ? text
    : Array.from(text.slice(0, 2000)).slice(0, 1000).join('');
}
