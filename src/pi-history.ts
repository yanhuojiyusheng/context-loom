export type PiRecord = Record<string, unknown>;

export interface PiHistoryEntry {
  id: string;
  parentId: string | null;
  type: string;
  line: number;
  /** Byte offset of this entry's line in the source file. */
  offset: number;
  /** Original parsed object, including unknown fields. */
  raw: PiRecord;
  /** Effective data, including the in-memory v1 compaction conversion. */
  data: PiRecord;
}

export interface PiHistoryDiagnostic {
  code: string;
  line?: number;
  entryId?: string;
  message: string;
}

export interface PiSkippedNullLines {
  count: number;
  lines: number[];
}

export interface PiHistoryParseResult {
  header: PiRecord | null;
  entries: PiHistoryEntry[];
  /** Bytes through the last valid complete line; retain the rest for retry. */
  committedBytes: number;
  diagnostics: PiHistoryDiagnostic[];
  /** Complete lines made solely of 0x00 bytes (ext4/crash holes after pi appended '\n'). */
  skippedNullLines?: PiSkippedNullLines;
}

function isRecord(value: unknown): value is PiRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * True when a complete line consists exclusively of NUL (0x00) bytes (optionally ending in CR).
 * Filesystem crashes without fsync can leave zero-filled extents at the tail of an appended JSONL
 * file, and pi's loader appends `\n` on resume while skipping malformed lines.
 */
function isAllNullLine(line: Buffer): boolean {
  let end = line.length;
  if (end > 0 && line[end - 1] === 13) end--;
  if (end === 0) return false;
  for (let index = 0; index < end; index++) {
    if (line[index] !== 0) return false;
  }
  return true;
}

/** Parse a snapshot from byte zero, without accessing or modifying the source file. */
export function parsePiHistory(input: Uint8Array): PiHistoryParseResult {
  const parser = new PiHistoryParser();
  parser.push(input);
  return parser.finish();
}

/**
 * Incremental parser for history files that may exceed memory.
 * `push` may be called with arbitrary chunk boundaries; only complete lines are consumed.
 */
export class PiHistoryParser {
  private pendingChunks: Buffer[] = [];
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private header: PiRecord | null = null;
  private legacy = false;
  private migrateHookMessages = false;
  private line = 0;
  private previous: string | null = null;
  private readonly seen = new Set<string>();
  private readonly entries: PiHistoryEntry[] = [];
  private readonly legacyIds: string[] = [];
  private readonly diagnostics: PiHistoryDiagnostic[] = [];
  private skippedNullLineCount = 0;
  private readonly skippedNullLines: number[] = [];
  private committedBytes = 0;
  private halted = false;
  private readonly rawOnly: boolean;

  /** Resume only after the caller verifies the stored prefix and complete-line boundary.
   * Duplicate IDs from that prefix must also be checked by the persistent store.
   * rawOnly avoids retaining ID indexes; its caller must validate duplicates in storage
   * and apply legacy conversions when projecting the persisted raw records.
   */
  constructor(
    checkpoint?: { header: PiRecord; offset: number; line: number },
    options: { rawOnly?: boolean } = {},
  ) {
    this.rawOnly = options.rawOnly ?? false;
    if (!checkpoint) return;
    const { header, offset, line } = checkpoint;
    if (
      header.type !== 'session' ||
      typeof header.id !== 'string' ||
      !header.id ||
      (header.version !== 2 && header.version !== 3) ||
      !Number.isSafeInteger(offset) ||
      offset < 1 ||
      !Number.isSafeInteger(line) ||
      line < 1
    )
      throw new Error('Invalid pi parser checkpoint');
    this.header = { ...header };
    this.migrateHookMessages = header.version === 2;
    this.committedBytes = offset;
    this.line = line;
  }

  /** Number of complete lines consumed at the current checkpoint. */
  get lineNumber(): number {
    return this.line;
  }

  /** Bytes through the last complete, valid line. */
  get offset(): number {
    return this.committedBytes;
  }

  get sessionId(): string | null {
    return this.header ? (this.header.id as string) : null;
  }

  /** Consume a chunk and return entries completed by it. */
  push(chunk: Uint8Array): PiHistoryEntry[] {
    const before = this.entries.length;
    if (this.halted || !chunk.length) return [];
    const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let start = 0;
    let end = buf.indexOf(10, start);
    if (end < 0) {
      // Copy so callers may reuse their read buffer without mutating pending bytes, and avoid
      // O(L^2) concatenation across many chunks of a single very long line.
      this.pendingChunks.push(Buffer.from(buf));
      return [];
    }
    while (end >= 0) {
      let line: Buffer;
      if (this.pendingChunks.length) {
        this.pendingChunks.push(buf.subarray(start, end));
        line = Buffer.concat(this.pendingChunks);
        this.pendingChunks = [];
      } else {
        line = buf.subarray(start, end);
      }
      if (!this.accept(line)) {
        this.pendingChunks = [];
        return this.entries.slice(before);
      }
      start = end + 1;
      end = buf.indexOf(10, start);
    }
    if (start < buf.length) {
      this.pendingChunks.push(Buffer.from(buf.subarray(start)));
    }
    return this.entries.slice(before);
  }

  /** Release consumed records while retaining validation and legacy index state. */
  drain(): PiHistoryEntry[] {
    return this.entries.splice(0);
  }

  finish(): PiHistoryParseResult {
    return {
      header: this.header,
      entries: this.entries,
      committedBytes: this.committedBytes,
      diagnostics: this.diagnostics,
      ...(this.skippedNullLineCount > 0
        ? {
            skippedNullLines: {
              count: this.skippedNullLineCount,
              lines: [...this.skippedNullLines],
            },
          }
        : {}),
    };
  }

  private accept(line: Buffer): boolean {
    this.line++;
    const bytes = line.length + 1;
    if (this.header && isAllNullLine(line)) {
      this.skippedNullLineCount++;
      if (this.skippedNullLines.length < 10) this.skippedNullLines.push(this.line);
      this.committedBytes += bytes;
      return true;
    }
    let content: string;
    try {
      content = this.decoder.decode(line).trim();
    } catch {
      this.diagnostics.push({
        code: 'invalid-utf8',
        line: this.line,
        message: 'Invalid UTF-8 in complete line',
      });
      this.halted = true;
      return false;
    }
    if (!content) {
      this.committedBytes += bytes;
      return true;
    }
    let record: unknown;
    try {
      record = JSON.parse(content);
    } catch {
      this.diagnostics.push({
        code: 'invalid-json',
        line: this.line,
        message: 'Invalid JSON in complete line',
      });
      this.halted = true;
      return false;
    }
    if (!isRecord(record)) {
      this.diagnostics.push({
        code: 'invalid-record',
        line: this.line,
        message: 'Expected a JSON object',
      });
      this.halted = true;
      return false;
    }
    const offset = this.committedBytes;
    if (!this.header) {
      if (record.type !== 'session' || typeof record.id !== 'string' || !record.id) {
        this.diagnostics.push({
          code: 'invalid-header',
          line: this.line,
          message: 'Expected a session header with an id',
        });
        this.halted = true;
        return false;
      }
      this.header = record;
      this.legacy = record.version === undefined || record.version === 1;
      this.migrateHookMessages = this.legacy || record.version === 2;
      this.committedBytes += bytes;
      return true;
    }
    const id = this.legacy ? `v1:${this.line}` : record.id;
    const parentId = this.legacy ? this.previous : record.parentId;
    if (
      typeof record.type !== 'string' ||
      typeof id !== 'string' ||
      !id ||
      (parentId !== null && typeof parentId !== 'string')
    ) {
      this.diagnostics.push({
        code: 'invalid-entry',
        line: this.line,
        message: 'Entry requires type, id and parentId',
      });
      this.halted = true;
      return false;
    }
    if (!this.rawOnly && this.seen.has(id)) {
      this.diagnostics.push({
        code: 'duplicate-id',
        line: this.line,
        entryId: id,
        message: 'Duplicate entry id',
      });
      this.halted = true;
      return false;
    }
    const data = { ...record };
    if (
      !this.rawOnly &&
      this.migrateHookMessages &&
      record.type === 'message' &&
      isRecord(record.message) &&
      record.message.role === 'hookMessage'
    ) {
      data.message = { ...record.message, role: 'custom' };
    }
    if (
      !this.rawOnly &&
      this.legacy &&
      record.type === 'compaction' &&
      typeof record.firstKeptEntryIndex === 'number'
    ) {
      const index = record.firstKeptEntryIndex - 1;
      data.firstKeptEntryId = index === this.legacyIds.length ? id : this.legacyIds[index];
    }
    this.entries.push({
      id,
      parentId,
      type: record.type,
      line: this.line,
      offset,
      raw: record,
      data,
    });
    if (!this.rawOnly) {
      this.seen.add(id);
      if (this.legacy) this.legacyIds.push(id);
    }
    this.previous = id;
    this.committedBytes += bytes;
    return true;
  }
}

export interface StoredPiEntryRow {
  id: string;
  parentId: string | null;
  type: string;
  offset: number;
  raw: unknown;
}

/**
 * Hydrate persisted Pi history rows with the same v1/v2 migration rules `PiHistoryParser` uses
 * on raw JSONL: migrate `hookMessage` -> `custom` and resolve 1-based `firstKeptEntryIndex`.
 */
export function hydratePiEntries<T extends StoredPiEntryRow>(
  rows: readonly T[],
  header?: Record<string, unknown>,
): Array<T & PiHistoryEntry> {
  const legacy =
    header !== undefined
      ? header.version === undefined || header.version === 1
      : rows.some((row) => row.id.startsWith('v1:'));
  const migrateHooks = header !== undefined ? legacy || header.version === 2 : true;
  return rows.map((row, index) => {
    const raw = isRecord(row.raw) ? row.raw : {};
    const data: PiRecord = { ...raw, id: row.id, parentId: row.parentId };
    if (
      migrateHooks &&
      row.type === 'message' &&
      isRecord(raw.message) &&
      raw.message.role === 'hookMessage'
    ) {
      data.message = { ...raw.message, role: 'custom' };
    }
    if (legacy && row.type === 'compaction' && typeof raw.firstKeptEntryIndex === 'number') {
      const keptIndex = raw.firstKeptEntryIndex - 1;
      data.firstKeptEntryId = keptIndex === index ? row.id : rows[keptIndex]?.id;
    }
    return { ...row, line: index + 2, raw, data };
  });
}

export interface PiBranchProjection {
  path: PiHistoryEntry[];
  contextEntries: PiHistoryEntry[];
  /** Pi runtime messages, not the provider's serialized model request. */
  projectedEntries: { sourceEntry: PiHistoryEntry; messages: PiRecord[] }[];
  messages: PiRecord[];
  diagnostics: PiHistoryDiagnostic[];
}

function entryMessages(entry: PiHistoryEntry, diagnostics: PiHistoryDiagnostic[]): PiRecord[] {
  const data = entry.data;
  if (entry.type === 'message') {
    if (!isRecord(data.message)) {
      diagnostics.push({
        code: 'invalid-message',
        entryId: entry.id,
        message: 'Message entry has no message object',
      });
      return [];
    }
    const message = data.message;
    if (
      message.content == null &&
      typeof message.role === 'string' &&
      ['system', 'user', 'assistant', 'toolResult'].includes(message.role)
    ) {
      return [{ ...message, content: message.role === 'system' ? '' : [] }];
    }
    return [message];
  }
  const timestamp =
    typeof data.timestamp === 'string' || typeof data.timestamp === 'number'
      ? new Date(data.timestamp).getTime()
      : Number.NaN;
  if (entry.type === 'custom_message')
    return [
      {
        role: 'custom',
        customType: data.customType,
        content: data.content ?? [],
        display: data.display,
        details: data.details,
        timestamp,
      },
    ];
  if (entry.type === 'branch_summary' && data.summary)
    return [{ role: 'branchSummary', summary: data.summary, fromId: data.fromId, timestamp }];
  if (entry.type === 'compaction') {
    const summary = {
      role: 'compactionSummary',
      summary: data.summary,
      tokensBefore: data.tokensBefore,
      timestamp,
    };
    return isRecord(data.systemMessage) ? [data.systemMessage, summary] : [summary];
  }
  return [];
}

function applyContextEdits(
  contextEntries: readonly PiHistoryEntry[],
  diagnostics: PiHistoryDiagnostic[],
  emit: (sourceEntry: PiHistoryEntry, messages: PiRecord[]) => void,
  editedMessageCache?: WeakMap<PiHistoryEntry, WeakMap<PiRecord, PiRecord>>,
): void {
  const edits = new Map<string, PiHistoryEntry>();
  for (const entry of contextEntries) {
    if (entry.type === 'context_edit' && typeof entry.data.targetId === 'string')
      edits.set(entry.data.targetId, entry);
  }
  for (let i = 0; i < contextEntries.length; i++) {
    const sourceEntry = contextEntries[i];
    if (!sourceEntry) continue;
    let messages =
      sourceEntry.type === 'compaction' && i > 0 ? [] : entryMessages(sourceEntry, diagnostics);
    const edit = edits.get(sourceEntry.id);
    if (edit) {
      const replacement = edit.data.replacement;
      if (replacement === null) messages = [];
      else if (isRecord(replacement) && 'content' in replacement) {
        let perEdit = editedMessageCache?.get(edit);
        if (editedMessageCache && !perEdit) {
          perEdit = new WeakMap<PiRecord, PiRecord>();
          editedMessageCache.set(edit, perEdit);
        }
        messages = messages.map((message) => {
          if (
            typeof message.role !== 'string' ||
            !['user', 'assistant', 'toolResult', 'custom'].includes(message.role)
          )
            return message;
          const cached = perEdit?.get(message);
          if (cached) return cached;
          const content =
            (message.role === 'assistant' || message.role === 'toolResult') &&
            typeof replacement.content === 'string'
              ? [{ type: 'text', text: replacement.content }]
              : replacement.content;
          const edited = { ...message, content };
          perEdit?.set(message, edited);
          return edited;
        });
      } else
        diagnostics.push({
          code: 'invalid-context-edit',
          entryId: edit.id,
          message: 'Context edit has invalid replacement',
        });
    }
    emit(sourceEntry, messages);
  }
}

/** Project an already-resolved compaction/context entry slice without building wrapper objects. */
export function projectPiContextMessages(
  contextEntries: readonly PiHistoryEntry[],
  diagnostics: PiHistoryDiagnostic[] = [],
  editedMessageCache?: WeakMap<PiHistoryEntry, WeakMap<PiRecord, PiRecord>>,
): PiRecord[] {
  const messages: PiRecord[] = [];
  applyContextEdits(
    contextEntries,
    diagnostics,
    (_sourceEntry, projected) => {
      for (const message of projected) messages.push(message);
    },
    editedMessageCache,
  );
  return messages;
}

/** Project source entries; this does not claim to reconstruct an actual model request. */
export function projectPiBranch(
  entries: readonly PiHistoryEntry[],
  leafId?: string | null,
  entryIndex?: ReadonlyMap<string, PiHistoryEntry>,
): PiBranchProjection {
  const result: PiBranchProjection = {
    path: [],
    contextEntries: [],
    projectedEntries: [],
    messages: [],
    diagnostics: [],
  };
  if (leafId === null || (leafId === undefined && entries.length === 0)) return result;
  const byId = entryIndex ?? new Map(entries.map((entry) => [entry.id, entry]));
  let current = leafId === undefined ? entries.at(-1) : byId.get(leafId);
  if (!current) {
    result.diagnostics.push({
      code: 'missing-leaf',
      ...(leafId ? { entryId: leafId } : {}),
      message: 'Selected entry does not exist',
    });
    return result;
  }
  const visited = new Set<string>();
  while (current) {
    if (visited.has(current.id)) {
      result.diagnostics.push({
        code: 'cycle',
        entryId: current.id,
        message: 'Cycle in parent chain',
      });
      result.path = [];
      return result;
    }
    visited.add(current.id);
    result.path.push(current);
    if (current.parentId === null) break;
    const parent = byId.get(current.parentId);
    if (!parent) {
      result.diagnostics.push({
        code: 'missing-parent',
        entryId: current.id,
        message: 'Parent entry does not exist',
      });
      result.path = [];
      return result;
    }
    current = parent;
  }
  result.path.reverse();
  const index = result.path.findLastIndex((entry) => entry.type === 'compaction');
  if (index < 0) {
    result.contextEntries = [...result.path];
  } else {
    const compaction = result.path[index];
    if (!compaction) return result;
    const kept = result.path.slice(0, index);
    const start = kept.findIndex((entry) => entry.id === compaction.data.firstKeptEntryId);
    if (start < 0 && compaction.data.firstKeptEntryId !== compaction.id)
      result.diagnostics.push({
        code: 'missing-compaction-boundary',
        entryId: compaction.id,
        message: 'Compaction boundary is not an earlier entry on this branch',
      });
    result.contextEntries = [
      compaction,
      ...(start < 0
        ? []
        : kept.slice(start).filter((entry) => {
            const message = entry.data.message;
            return !(entry.type === 'message' && isRecord(message) && message.role === 'system');
          })),
      ...result.path.slice(index + 1),
    ];
  }
  applyContextEdits(result.contextEntries, result.diagnostics, (sourceEntry, messages) => {
    result.projectedEntries.push({ sourceEntry, messages });
    for (const message of messages) result.messages.push(message);
  });
  return result;
}

// 重放选中分支中的工具增删，保留历史实际保存的定义。
export function piHistorySystemPrompt(messages: readonly PiRecord[]): string {
  const text: string[] = [];
  const sections = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'system') continue;
    const content =
      typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .flatMap((part) =>
                isRecord(part) && part.type === 'text' && typeof part.text === 'string'
                  ? [part.text]
                  : [],
              )
              .join('\n')
          : '';
    if (content) text.push(content);
    for (const [name, value] of Object.entries(
      isRecord(message.sections) ? message.sections : {},
    )) {
      if (value === null) sections.delete(name);
      else if (typeof value === 'string') sections.set(name, value);
    }
  }
  return [...text, ...sections.values()].filter(Boolean).join('\n\n');
}

export function piHistoryTools(messages: unknown[]): Record<string, unknown>[] {
  const tools = new Map<string, Record<string, unknown>>();
  for (const message of messages) {
    if (!isRecord(message) || message.role !== 'system') continue;
    if (Array.isArray(message.toolsRemoved)) {
      for (const item of message.toolsRemoved)
        if (isRecord(item) && typeof item.name === 'string') tools.delete(item.name);
    }
    if (Array.isArray(message.toolsAdded)) {
      for (const item of message.toolsAdded)
        if (isRecord(item) && typeof item.name === 'string') tools.set(item.name, item);
    }
  }
  return [...tools.values()];
}

export function piSystemContent(message: PiRecord): string | string[] {
  const sections = message.sections;
  if (!sections || typeof sections !== 'object' || Array.isArray(sections))
    return typeof message.content === 'string' ? message.content : '';
  return Object.values(sections).filter((value): value is string => typeof value === 'string');
}
