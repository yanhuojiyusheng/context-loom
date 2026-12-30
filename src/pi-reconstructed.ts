import { createHash } from 'node:crypto';
import {
  type PiHistoryEntry,
  type PiRecord,
  piHistorySystemPrompt,
  piHistoryTools,
  projectPiBranch,
  projectPiContextMessages,
} from './pi-history.ts';
import { dedupeReasoningAliases, object } from './protocol.ts';
import type { PiSource, RequestBody } from './storage.ts';

export type PiRequestImport = {
  id: string;
  sourceId: string;
  sessionId: string;
  entryId: string;
  branchId: string | null;
  createdAt: string;
  contentHash: string;
  entryHash: string;
  entryOffset: number;
  /** Upper bound reused by the import worker without serializing a long context twice. */
  serializedBytes: number;
  /** Content hashes produced from the validated source; not a separately persisted body format. */
  unitHashes: { messages: string[]; tools: string[] };
  request: RequestBody;
  response: {
    messages: PiRecord[];
    model: string | null;
    responseId: string | null;
    usage: Record<string, unknown> | null;
    complete: boolean;
    parseError: boolean;
    upstreamError: string | null;
  };
  status: 'complete' | 'error' | 'interrupted';
  summary: {
    source: 'pi-history';
    responseId: string | null;
    responseModel: string | null;
    usage: Record<string, unknown> | null;
    [key: string]: unknown;
  };
};

export type PiMessageOrigins = Record<number, { role: string; customType?: string }>;

/** Display provenance stays outside the model payload and its token accounting. */
export function piMessageOrigins(messages: readonly unknown[]): PiMessageOrigins {
  const origins: PiMessageOrigins = {};
  for (const [index, value] of messages.entries()) {
    const message = object(value);
    if (
      message.role === 'custom' ||
      message.role === 'compactionSummary' ||
      message.role === 'branchSummary'
    )
      origins[index] = {
        role: message.role,
        ...(typeof message.customType === 'string' ? { customType: message.customType } : {}),
      };
  }
  return origins;
}

function piReasoningSignature(part: PiRecord): string | undefined {
  const signature = part.thinkingSignature;
  return typeof signature === 'string' &&
    signature &&
    !['reasoning', 'reasoning_content', 'reasoning_text'].includes(signature)
    ? signature
    : undefined;
}

export function canonicalPiMessage(message: PiRecord): PiRecord {
  const { content, toolCallId, toolName, role } = message;
  const converted: PiRecord = {
    role:
      role === 'toolResult'
        ? 'tool'
        : role === 'custom' || role === 'compactionSummary' || role === 'branchSummary'
          ? 'user'
          : role,
  };
  // A Pi message envelope is a record, not the model input. Only copy fields
  // that actually participate in a conversation; keep usage/model/IDs on the record.
  for (const key of [
    'name',
    'tool_call_id',
    'tool_calls',
    'function_call',
    'reasoning',
    'reasoning_content',
    'reasoning_details',
    'thinking',
    'refusal',
  ]) {
    if (Object.hasOwn(message, key)) {
      if (
        key === 'reasoning_details' &&
        Array.isArray(message[key]) &&
        message[key].every((part) => object(part).type === 'thinking')
      ) {
        const signatures = message[key].flatMap((part) => {
          const signature = piReasoningSignature(object(part));
          return signature ? [{ type: 'reasoning.signature', signature }] : [];
        });
        if (signatures.length) converted[key] = signatures;
        continue;
      }
      if (
        key === 'name' &&
        role === 'user' &&
        (message.name === 'compactionSummary' || message.name === 'branchSummary')
      )
        continue;
      converted[key] = message[key];
    }
  }
  if (role === 'compactionSummary' || role === 'branchSummary') {
    delete converted.summary;
    converted.content = typeof message.summary === 'string' ? message.summary : '';
    return converted;
  }
  if (typeof toolCallId === 'string') converted.tool_call_id = toolCallId;
  if (typeof toolName === 'string') converted.name = toolName;
  if (!Array.isArray(content)) {
    converted.content = content ?? '';
    return converted;
  }
  const parts: PiRecord[] = [];
  const tools: PiRecord[] = [];
  const thinking: string[] = [];
  const signatures: PiRecord[] = [];
  for (const value of content) {
    const part = object(value);
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push({ type: 'text', text: part.text });
    } else if (part.type === 'image' && typeof part.data === 'string') {
      const { data, mimeType } = part;
      parts.push({
        type: 'image_url',
        image_url: {
          url: `data:${typeof mimeType === 'string' ? mimeType : 'application/octet-stream'};base64,${data}`,
        },
      });
    } else if (part.type === 'thinking') {
      if (typeof part.thinking === 'string') thinking.push(part.thinking);
      const signature = piReasoningSignature(part);
      if (signature) signatures.push({ type: 'reasoning.signature', signature });
    } else if (part.type === 'toolCall') {
      const { id, name, arguments: args, type: _type, ...extra } = part;
      tools.push({
        ...extra,
        id,
        type: 'function',
        function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) },
      });
    } else parts.push(part);
  }
  converted.content = parts;
  if (tools.length) converted.tool_calls = tools;
  if (thinking.length) converted.reasoning_content = thinking.join('\n');
  if (signatures.length)
    converted.reasoning_details = [
      ...(Array.isArray(converted.reasoning_details) ? converted.reasoning_details : []),
      ...signatures,
    ];
  return converted;
}

export function canonicalPiTool(tool: PiRecord): PiRecord {
  return { type: 'function', function: tool };
}

export function recordedUsage(value: unknown): Record<string, unknown> | null {
  const usage = object(value);
  if (
    typeof usage.input !== 'number' ||
    !Number.isFinite(usage.input) ||
    typeof usage.output !== 'number' ||
    !Number.isFinite(usage.output)
  )
    return null;
  const number = (field: string) =>
    typeof usage[field] === 'number' && Number.isFinite(usage[field])
      ? (usage[field] as number)
      : 0;
  const input = number('input') + number('cacheRead') + number('cacheWrite');
  const output = number('output');
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    prompt_tokens_details: {
      cached_tokens: number('cacheRead'),
      cache_write_tokens: number('cacheWrite'),
    },
    pi: usage,
  };
}

function canonicalJsonString(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return raw;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return JSON.stringify(parsed, (_key, item: unknown) =>
      item !== null && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
        : item,
    );
  } catch {
    return raw;
  }
}

function normalizeReplyMessagesForSignature(
  response: Record<string, unknown>,
  normalizeToolArgs = false,
): PiRecord[] | undefined {
  if (!Array.isArray(response.messages) || !response.messages.length) return undefined;
  const messages: PiRecord[] = [];
  for (const value of response.messages) {
    const message = object(value);
    if (message.role !== 'assistant') return undefined;
    const {
      model: _model,
      provider: _provider,
      api: _api,
      usage: _usage,
      timestamp: _timestamp,
      stopReason: _stopReason,
      responseId: _responseId,
      ...payload
    } = message;
    const content = message.content;
    payload.content = content == null ? '' : content;
    if (
      Array.isArray(content) &&
      content.every((part) => {
        const item = object(part);
        return (
          item.type === 'text' &&
          typeof item.text === 'string' &&
          Object.keys(item).every((key) => key === 'type' || key === 'text')
        );
      })
    )
      payload.content = content.map((part) => String(object(part).text)).join('');
    if (normalizeToolArgs && Array.isArray(payload.tool_calls)) {
      payload.tool_calls = payload.tool_calls.map((call) => {
        const entry = object(call);
        const fn = object(entry.function);
        if (typeof fn.arguments === 'string') {
          return {
            ...entry,
            function: { ...fn, arguments: canonicalJsonString(fn.arguments) },
          };
        }
        return entry;
      });
    }
    messages.push(dedupeReasoningAliases(payload));
  }
  return messages;
}

function hasSubstantiveReplyMessage(messages: readonly PiRecord[]): boolean {
  return messages.some((msg) => {
    if (typeof msg.content === 'string' && msg.content.trim().length > 0) return true;
    if (Array.isArray(msg.content) && msg.content.length > 0) return true;
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return true;
    return ['reasoning_content', 'reasoning', 'reasoning_text'].some(
      (key) => typeof msg[key] === 'string' && msg[key].trim().length > 0,
    );
  });
}

function recordedReplySignature(value: unknown): string | undefined {
  const response = object(value);
  const messages = normalizeReplyMessagesForSignature(response, false);
  if (!messages) return undefined;
  const rawFirst = Array.isArray(response.messages) ? response.messages[0] : undefined;
  const model = response.model ?? object(rawFirst).model;
  if (typeof model !== 'string' || !model) return undefined;
  return JSON.stringify({ model, messages }, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
}

function recordedReplyMessagesSignature(value: unknown): string | undefined {
  const response = object(value);
  const messages = normalizeReplyMessagesForSignature(response, true);
  if (!messages || !hasSubstantiveReplyMessage(messages)) return undefined;
  return JSON.stringify(messages, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
}

/** Missing response IDs need equal recorded output as well as branch/time proximity. */
export function samePiRecordedReply(left: unknown, right: unknown): boolean {
  const before = recordedReplySignature(left);
  return before !== undefined && before === recordedReplySignature(right);
}

/**
 * Model-agnostic reply match for local history stores (such as Hermes `state.db`) that do not
 * persist per-message `response_model` or `responseId`, comparing normalized assistant content,
 * reasoning, and canonicalized `tool_calls`.
 */
export function sameRecordedReplyMessages(left: unknown, right: unknown): boolean {
  const before = recordedReplyMessagesSignature(left);
  return before !== undefined && before === recordedReplyMessagesSignature(right);
}

/** Reconstruct inputs at assistant-response boundaries; this is never a captured wire request. */
export function* reconstructPiRequests(
  source: Pick<PiSource, 'id' | 'sessionId'>,
  entries: readonly PiHistoryEntry[],
  minOffset = 0,
): Generator<PiRequestImport> {
  const isRecord = (value: unknown): value is PiRecord =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const index = new Map(entries.map((entry) => [entry.id, entry]));
  type Unit = { value: PiRecord; hash: string; bytes: number };
  const hashed = (value: PiRecord): Unit => {
    const text = JSON.stringify(value);
    return {
      value,
      hash: createHash('sha256').update(text).digest('hex'),
      bytes: Buffer.byteLength(text),
    };
  };
  // Keep unit hashes/sizes for all seen messages (tiny), and cache converted payloads only for
  // small messages (<= 64 KiB, bounded at 64 MiB total). Large base64 image messages stay out of
  // the value cache so they never pin flattened data-URL copies or thrash small-message hits;
  // re-wrapping them via canonicalPiMessage only allocates a tiny ConsString while unitMeta avoids
  // re-serializing or re-hashing them.
  const maxSingleCachedValueBytes = 64 * 1024;
  const maxCachedValueBytes = 64 * 1024 * 1024;
  const unitMeta = new WeakMap<PiRecord, { hash: string; bytes: number }>();
  const unitValues = new Map<PiRecord, { value: PiRecord; bytes: number }>();
  const editedMessageCache = new WeakMap<PiHistoryEntry, WeakMap<PiRecord, PiRecord>>();
  let cachedValueBytes = 0;
  const tools = new WeakMap<PiRecord, Unit>();
  const systems = new Map<string, Unit>();
  const messageUnit = (message: PiRecord): Unit => {
    const meta = unitMeta.get(message);
    const cached = unitValues.get(message);
    if (meta && cached) return { value: cached.value, hash: meta.hash, bytes: meta.bytes };
    const value = canonicalPiMessage(message);
    let resolved = meta;
    if (!resolved) {
      const text = JSON.stringify(value);
      resolved = {
        hash: createHash('sha256').update(text).digest('hex'),
        bytes: Buffer.byteLength(text),
      };
      unitMeta.set(message, resolved);
    }
    if (resolved.bytes <= maxSingleCachedValueBytes) {
      unitValues.set(message, { value, bytes: resolved.bytes });
      cachedValueBytes += resolved.bytes;
      while (cachedValueBytes > maxCachedValueBytes) {
        const oldest = unitValues.entries().next().value;
        if (!oldest) break;
        unitValues.delete(oldest[0]);
        cachedValueBytes -= oldest[1].bytes;
      }
    }
    return { value, hash: resolved.hash, bytes: resolved.bytes };
  };
  const responses = entries.filter(
    (entry) => entry.type === 'message' && object(entry.data.message).role === 'assistant',
  );
  // Pre-validate every response branch before yielding the first import in O(N) memory instead of
  // retaining O(N²) full branch projections across thousands of assistant turns.
  let hasSuspectEntry = false;
  for (const entry of entries) {
    if (entry.type === 'message') {
      if (!isRecord(entry.data.message)) {
        hasSuspectEntry = true;
        break;
      }
    } else if (entry.type === 'context_edit' && typeof entry.data.targetId === 'string') {
      const replacement = entry.data.replacement;
      if (replacement !== null && !(isRecord(replacement) && 'content' in replacement)) {
        hasSuspectEntry = true;
        break;
      }
    }
  }
  const validatedChain = new Set<string>();
  const lastCompaction = new Map<string, PiHistoryEntry | null>();
  const lastModelProvider = new Map<string, string | null>();
  const compactionKeptEntries = new Map<string, PiHistoryEntry[] | null>();
  const validatedSuspectParents = new Set<string>();
  const projectionError = (response: PiHistoryEntry): Error => {
    const projection = projectPiBranch(entries, response.parentId, index);
    return new Error(
      `Unable to reconstruct Pi request ${response.id}: ${projection.diagnostics.map((value) => value.code).join(', ')}`,
    );
  };
  for (const response of responses) {
    if (response.parentId === null) continue;
    if (!validatedChain.has(response.parentId)) {
      const chain: PiHistoryEntry[] = [];
      const visiting = new Set<string>();
      let cursor: string | null = response.parentId;
      let baseCompaction: PiHistoryEntry | null = null;
      let baseProvider: string | null = null;
      while (cursor !== null) {
        if (validatedChain.has(cursor)) {
          baseCompaction = lastCompaction.get(cursor) ?? null;
          baseProvider = lastModelProvider.get(cursor) ?? null;
          break;
        }
        if (visiting.has(cursor)) throw projectionError(response);
        const node = index.get(cursor);
        if (!node) throw projectionError(response);
        visiting.add(cursor);
        chain.push(node);
        cursor = node.parentId;
      }
      for (let i = chain.length - 1; i >= 0; i--) {
        const node = chain[i];
        if (!node) continue;
        validatedChain.add(node.id);
        if (node.type === 'compaction') baseCompaction = node;
        lastCompaction.set(node.id, baseCompaction);
        if (
          node.type === 'model_change' &&
          typeof node.data.provider === 'string' &&
          node.data.provider.trim()
        ) {
          baseProvider = node.data.provider.trim();
        }
        lastModelProvider.set(node.id, baseProvider);
      }
    }
    const comp = lastCompaction.get(response.parentId) ?? null;
    if (comp) {
      let kept = compactionKeptEntries.get(comp.id);
      if (kept === undefined) {
        if (comp.data.firstKeptEntryId === comp.id) {
          kept = [];
        } else {
          const reversed: PiHistoryEntry[] = [];
          let walk: string | null = comp.parentId;
          let found = false;
          while (walk !== null) {
            const node = index.get(walk);
            if (!node) break;
            const message = node.data.message;
            if (!(node.type === 'message' && isRecord(message) && message.role === 'system'))
              reversed.push(node);
            if (node.id === comp.data.firstKeptEntryId) {
              found = true;
              break;
            }
            walk = node.parentId;
          }
          kept = found ? reversed.reverse() : null;
        }
        compactionKeptEntries.set(comp.id, kept);
      }
      if (kept === null) throw projectionError(response);
    }
    if (hasSuspectEntry && !validatedSuspectParents.has(response.parentId)) {
      const projection = projectPiBranch(entries, response.parentId, index);
      if (projection.diagnostics.length)
        throw new Error(
          `Unable to reconstruct Pi request ${response.id}: ${projection.diagnostics.map((value) => value.code).join(', ')}`,
        );
      validatedSuspectParents.add(response.parentId);
    }
  }
  const contextEntriesFor = (leafId: string): PiHistoryEntry[] => {
    const comp = lastCompaction.get(leafId) ?? null;
    if (!comp) {
      const path: PiHistoryEntry[] = [];
      let cursor: string | null = leafId;
      while (cursor !== null) {
        const node = index.get(cursor);
        if (!node) break;
        path.push(node);
        cursor = node.parentId;
      }
      return path.reverse();
    }
    const tail: PiHistoryEntry[] = [];
    let cursor: string | null = leafId;
    while (cursor !== null && cursor !== comp.id) {
      const node = index.get(cursor);
      if (!node) break;
      tail.push(node);
      cursor = node.parentId;
    }
    tail.reverse();
    return [comp, ...(compactionKeptEntries.get(comp.id) ?? []), ...tail];
  };
  const ambiguous = new Set<string>();
  const siblings = new Map<string | null, PiHistoryEntry[]>();
  for (const response of responses) {
    const group = siblings.get(response.parentId) ?? [];
    group.push(response);
    siblings.set(response.parentId, group);
  }
  for (const group of siblings.values()) {
    if (group.length < 2) continue;
    const outputs = new Map<string, Array<{ id: string; time: number }>>();
    for (const entry of group) {
      const assistant = object(entry.data.message);
      const signature = recordedReplySignature({
        model: assistant.model,
        messages: [messageUnit(assistant).value],
      });
      if (signature === undefined) continue;
      const key = createHash('sha256').update(signature).digest('hex');
      const time = entry.data.timestamp ?? assistant.timestamp;
      const parsed =
        typeof time === 'number' ? time : typeof time === 'string' ? Date.parse(time) : 0;
      const values = outputs.get(key) ?? [];
      values.push({ id: entry.id, time: Number.isFinite(parsed) ? parsed : 0 });
      outputs.set(key, values);
    }
    for (const values of outputs.values()) {
      values.sort((a, b) => a.time - b.time);
      for (let index = 1; index < values.length; index++) {
        const before = values[index - 1];
        const after = values[index];
        if (before && after && after.time - before.time <= 30000) {
          ambiguous.add(before.id);
          ambiguous.add(after.id);
        }
      }
    }
  }
  let lastProjected: { parentId: string; messages: PiRecord[] } | undefined;
  for (const entry of responses) {
    // An earlier entry whose reply was ambiguous with a newer sibling must be re-emitted when a
    // later incremental scan resolves the ambiguity, so its stored captureFallback can be updated.
    if (entry.offset < minOffset && !ambiguous.has(entry.id)) continue;
    let messages: PiRecord[];
    if (entry.parentId === null) {
      messages = [];
    } else if (lastProjected?.parentId === entry.parentId) {
      messages = lastProjected.messages;
    } else {
      messages = projectPiContextMessages(
        contextEntriesFor(entry.parentId),
        undefined,
        editedMessageCache,
      );
      lastProjected = { parentId: entry.parentId, messages };
    }
    const assistant = object(entry.data.message);
    const model = typeof assistant.model === 'string' ? assistant.model : null;
    const provider =
      typeof assistant.provider === 'string' && assistant.provider.trim()
        ? assistant.provider.trim()
        : entry.parentId === null
          ? null
          : (lastModelProvider.get(entry.parentId) ?? null);
    const responseId =
      typeof assistant.responseId === 'string' && assistant.responseId
        ? assistant.responseId
        : null;
    const system = piHistorySystemPrompt(messages);
    const contextMessages = messages.filter((message) => message.role !== 'system');
    const origins = piMessageOrigins([...(system ? [{ role: 'system' }] : []), ...contextMessages]);
    const originMetadata = Object.keys(origins).length ? { messageOrigins: origins } : {};
    const messageUnits = contextMessages.map(messageUnit);
    if (system) {
      let unit = systems.get(system);
      if (!unit) {
        unit = hashed({ role: 'system', content: system });
        systems.set(system, unit);
      }
      messageUnits.unshift(unit);
    }
    const toolUnits = piHistoryTools(messages).map((tool) => {
      let unit = tools.get(tool);
      if (!unit) {
        unit = hashed(canonicalPiTool(tool));
        tools.set(tool, unit);
      }
      return unit;
    });
    const unitHashes = {
      messages: messageUnits.map((unit) => unit.hash),
      tools: toolUnits.map((unit) => unit.hash),
    };
    const request: RequestBody = {
      ...(model ? { model } : {}),
      messages: messageUnits.map((unit) => unit.value),
      tools: toolUnits.map((unit) => unit.value),
    };
    const rawTimestamp = entry.data.timestamp ?? assistant.timestamp;
    const time =
      typeof rawTimestamp === 'number' || typeof rawTimestamp === 'string'
        ? new Date(rawTimestamp)
        : new Date(Number.NaN);
    // Missing source timestamps remain explicit and deterministic, never look like a new live call.
    const createdAt = Number.isFinite(time.getTime())
      ? time.toISOString()
      : new Date(0).toISOString();
    const usage = recordedUsage(assistant.usage);
    const failure = assistant.stopReason === 'error' || assistant.stopReason === 'aborted';
    const response = {
      messages: [messageUnit(assistant).value],
      model,
      responseId,
      usage,
      complete: !failure,
      parseError: false,
      upstreamError: failure ? String(assistant.errorMessage ?? assistant.stopReason) : null,
    };
    const digest = createHash('sha256')
      .update(`pi-request\0${source.sessionId}\0${entry.id}`)
      .digest('hex');
    const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
    const responseText = JSON.stringify(response);
    const responseHash = createHash('sha256').update(responseText).digest('hex');
    const captureFallback = !ambiguous.has(entry.id);
    const contentHash = createHash('sha256')
      .update(
        JSON.stringify({
          request: { ...(model ? { model } : {}), ...unitHashes },
          ...originMetadata,
          response: responseHash,
          captureFallback,
          createdAt,
          provider,
          branchId: entry.parentId,
        }),
      )
      .digest('hex');
    const requestBytes =
      Buffer.byteLength(JSON.stringify({ ...request, messages: [], tools: [] })) +
      messageUnits.reduce((sum, unit) => sum + unit.bytes, 0) +
      Math.max(0, messageUnits.length - 1) +
      toolUnits.reduce((sum, unit) => sum + unit.bytes, 0) +
      Math.max(0, toolUnits.length - 1);
    const bodyBytes = requestBytes + Buffer.byteLength(responseText);
    const entryHash = createHash('sha256').update(JSON.stringify(entry.raw)).digest('hex');
    const result: PiRequestImport = {
      id,
      sourceId: source.id,
      sessionId: source.sessionId,
      entryId: entry.id,
      branchId: entry.parentId,
      createdAt,
      contentHash,
      entryHash,
      entryOffset: entry.offset,
      serializedBytes: 0,
      unitHashes,
      request,
      response,
      status: failure ? (assistant.stopReason === 'aborted' ? 'interrupted' : 'error') : 'complete',
      summary: {
        source: 'pi-history',
        ...originMetadata,
        ...(provider ? { provider } : {}),
        responseId,
        responseModel: model,
        usage,
        piHistory: {
          sourceId: source.id,
          entryId: entry.id,
          contentHash,
          entryHash,
          captureFallback,
          reconstructed: true,
        },
      },
    };
    // Include metadata and a conservative allowance for the JSON envelope and byte-count field.
    result.serializedBytes =
      bodyBytes +
      Buffer.byteLength(
        JSON.stringify({
          ...result,
          request: undefined,
          response: undefined,
        }),
      ) +
      64;
    yield result;
  }
}
