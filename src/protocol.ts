import { AnthropicResponse, anthropicRequest } from './anthropic.ts';
import {
  GoogleInteractionsResponse,
  googleInteractionsRequest,
  isGoogleInteractionsRequest,
} from './google-interactions.ts';
import {
  copyResponsesMessageKind,
  isResponsesReasoningMessage,
  isResponsesUnknownInputMessage,
  ResponsesResponse,
  responsesRequest,
} from './responses.ts';

export function requestContext(request: Record<string, unknown>): Record<string, unknown> {
  return anthropicRequest(responsesRequest(googleInteractionsRequest(request)));
}

export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const reasoningAliasKeys = ['reasoning_content', 'reasoning', 'reasoning_text'] as const;

/**
 * Some OpenAI-compatible gateways mirror identical thinking text across both
 * `reasoning` and `reasoning_content` (or `reasoning_text`) for client compatibility.
 * Drop identical duplicate aliases while keeping distinct values and raw bodies untouched.
 */
export function dedupeReasoningAliases(message: Record<string, unknown>): Record<string, unknown> {
  const present = reasoningAliasKeys.filter(
    (key) => typeof message[key] === 'string' && message[key] !== '',
  );
  if (present.length < 2) return message;
  const seen = new Set<string>();
  const drop = new Set<string>();
  for (const key of present) {
    const value = message[key] as string;
    if (seen.has(value)) drop.add(key);
    else seen.add(value);
  }
  if (drop.size === 0) return message;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(message)) {
    if (!drop.has(key)) result[key] = value;
  }
  return result;
}

export function normalizeResponseMessages(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  return messages.map((item) => {
    const message = object(item);
    return message.role === 'assistant' ? dedupeReasoningAliases(message) : item;
  });
}

export function decodeResponse(raw: string, streaming: boolean) {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const messages: Record<string, unknown>[] = [];
  let complete = false;
  let parseError = false;
  let upstreamError: string | null = null;
  let usage: unknown = null;
  // 请求里的 model 只是路由名，真实后端只出现在响应里，落盘后才能按后端校准 token 估算。
  let model: string | null = null;
  let responseId: string | null = null;
  const responses = new ResponsesResponse();
  const anthropic = new AnthropicResponse();
  const googleInteractions = new GoogleInteractionsResponse();
  const choices = new Map<number, Record<string, unknown>>();
  const tools = new Map<number, Map<number, Record<string, unknown>>>();
  const consume = (value: unknown) => {
    const chunk = object(value);
    if (anthropic.consume(chunk) || googleInteractions.consume(chunk) || responses.consume(chunk))
      return;
    if (model === null && typeof chunk.model === 'string' && chunk.model) model = chunk.model;
    if (responseId === null && typeof chunk.id === 'string' && chunk.id) responseId = chunk.id;
    if (chunk.error != null) {
      const message = object(chunk.error).message;
      upstreamError ??= `Upstream error: ${
        typeof message === 'string'
          ? message
          : typeof chunk.error === 'string'
            ? chunk.error
            : JSON.stringify(chunk.error)
      }`;
    }
    if (chunk.usage) usage = chunk.usage;
    if (!Array.isArray(chunk.choices)) return;
    if (!streaming) {
      const ordered = chunk.choices
        .map((item, position) => ({
          choice: object(item),
          index: typeof object(item).index === 'number' ? Number(object(item).index) : position,
          position,
        }))
        .sort((a, b) => a.index - b.index || a.position - b.position);
      for (const { choice } of ordered) {
        if (choice.finish_reason === 'error') {
          upstreamError ??= 'Upstream error: choice finish_reason is error';
        }
        if (choice.message) {
          const message = object(choice.message);
          messages.push(message.role === 'assistant' ? dedupeReasoningAliases(message) : message);
        }
      }
      complete = true;
      return;
    }
    for (const item of chunk.choices) {
      const choice = object(item);
      if (choice.finish_reason === 'error') {
        upstreamError ??= 'Upstream error: choice finish_reason is error';
      }
      const index = typeof choice.index === 'number' ? choice.index : 0;
      const delta = object(choice.delta);
      const message = choices.get(index) ?? { role: 'assistant' };
      choices.set(index, message);
      for (const key of [
        'reasoning',
        'reasoning_content',
        'reasoning_text',
        'content',
        'refusal',
      ]) {
        if (typeof delta[key] !== 'string') continue;
        // Some upstreams open with an empty `content` placeholder; it carries no output.
        if (!delta[key] && !Object.hasOwn(message, key)) continue;
        // Insert the key when its first non-empty piece arrives, so the reconstructed message keeps
        // the order the model produced: reasoning, then content, then tool calls.
        if (!Object.hasOwn(message, key)) message[key] = '';
        message[key] = String(message[key]) + delta[key];
      }
      if (Array.isArray(delta.tool_calls)) {
        if (!Object.hasOwn(message, 'tool_calls')) message.tool_calls = [];
        const calls = tools.get(index) ?? new Map<number, Record<string, unknown>>();
        tools.set(index, calls);
        for (const item of delta.tool_calls) {
          const fragment = object(item);
          const toolIndex =
            typeof fragment.index === 'number'
              ? fragment.index
              : fragment.id && calls.size > 0
                ? Math.max(...calls.keys()) + 1
                : calls.size > 0
                  ? Math.max(...calls.keys())
                  : 0;
          const tool = calls.get(toolIndex) ?? {
            type: 'function',
            function: { name: '', arguments: '' },
          };
          calls.set(toolIndex, tool);
          if (fragment.id) tool.id = fragment.id;
          const fn = object(tool.function);
          const update = object(fragment.function);
          for (const key of ['name', 'arguments']) {
            if (typeof update[key] === 'string') fn[key] = String(fn[key] ?? '') + update[key];
          }
        }
      }
      // Legacy Chat Completions streams function calls on `delta.function_call` instead of
      // `delta.tool_calls`; reconstruct the same `function_call` field the JSON body carries.
      const legacyCall = object(delta.function_call);
      if (Object.keys(legacyCall).length > 0) {
        const call: Record<string, unknown> = Object.hasOwn(message, 'function_call')
          ? object(message.function_call)
          : { name: '', arguments: '' };
        message.function_call = call;
        for (const key of ['name', 'arguments']) {
          if (typeof legacyCall[key] === 'string')
            call[key] = String(call[key] ?? '') + legacyCall[key];
        }
      }
    }
  };
  if (streaming) {
    // SSE allows CRLF, LF and lone CR line endings, and a stream may mix them per boundary.
    for (const event of text.replace(/\r\n?/g, '\n').split('\n\n')) {
      const data = event
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data) continue;
      if (data.trim() === '[DONE]') {
        complete = true;
        continue;
      }
      try {
        consume(JSON.parse(data));
      } catch {
        parseError = true;
      }
    }
    for (const [index, message] of [...choices].sort(([a], [b]) => a - b)) {
      const calls = tools.get(index);
      if (calls)
        message.tool_calls = [...calls].sort(([a], [b]) => a - b).map(([, value]) => value);
      messages.push(dedupeReasoningAliases(message));
    }
  } else {
    try {
      consume(JSON.parse(text));
    } catch {
      parseError = true;
    }
  }
  const withUpstreamError = <T extends { complete: boolean; upstreamError: string | null }>(
    result: T,
  ): T =>
    upstreamError
      ? ({ ...result, complete: false, upstreamError: result.upstreamError ?? upstreamError } as T)
      : result;
  if (anthropic.seen) return withUpstreamError(anthropic.result(parseError));
  if (googleInteractions.seen) return withUpstreamError(googleInteractions.result(parseError));
  if (responses.seen) return withUpstreamError(responses.result(parseError));
  return {
    messages,
    complete: complete && !parseError && !upstreamError,
    parseError,
    upstreamError,
    usage,
    model,
    responseId,
  };
}

function sameResponseMessageField(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function isOpenAiResponsesRequestPayload(request: unknown): boolean {
  const payload = object(request);
  return (
    !isGoogleInteractionsRequest(payload) &&
    !Array.isArray(payload.messages) &&
    (Array.isArray(payload.input) || typeof payload.input === 'string')
  );
}

/**
 * Persisted response messages lost the in-memory WeakSet markers. Re-decode only enough to
 * recover source kinds for matching stored messages; leave unmatched/legacy records untouched.
 */
export function restoreResponsesMessageSemantics(
  messages: unknown,
  raw: unknown,
  request?: unknown,
): unknown {
  if (!Array.isArray(messages) || typeof raw !== 'string' || !raw) return undefined;
  if (request !== undefined && !isOpenAiResponsesRequestPayload(request)) return undefined;
  const trimmed = (raw.startsWith('\uFEFF') ? raw.slice(1) : raw).trimStart();
  if (!trimmed) return undefined;
  const decoded = decodeResponse(raw, !trimmed.startsWith('{'));
  if (decoded.messages.length !== messages.length) return undefined;
  let changed = false;
  const restored = messages.map((value, index) => {
    const fresh = decoded.messages[index];
    const reasoning = isResponsesReasoningMessage(fresh);
    const unknown = isResponsesUnknownInputMessage(fresh);
    if (!reasoning && !unknown) return value;
    const stored = object(value);
    const freshObj = object(fresh);
    const reasoningCompatible =
      sameResponseMessageField(stored.reasoning, freshObj.reasoning) ||
      (reasoning && stored.reasoning === undefined && freshObj.reasoning === '');
    const compatible =
      stored.role === freshObj.role &&
      sameResponseMessageField(stored.content, freshObj.content) &&
      reasoningCompatible &&
      sameResponseMessageField(stored.reasoning_details, freshObj.reasoning_details) &&
      sameResponseMessageField(stored.tool_calls, freshObj.tool_calls);
    if (!compatible || !copyResponsesMessageKind(fresh, value)) return value;
    changed = true;
    return value;
  });
  return changed ? restored : undefined;
}

/**
 * Older captures decoded before `reasoning` was recognized still hold the full SSE body.
 * Recover the missing reasoning from that raw body without rewriting the stored record.
 */
export function restoreReasoning(messages: unknown, raw: unknown) {
  if (!Array.isArray(messages) || typeof raw !== 'string') return undefined;
  if (!raw.includes('"reasoning')) return undefined;
  const missing = messages.some((value) => {
    const message = object(value);
    if (message.role !== 'assistant') return false;
    return !['reasoning', 'reasoning_content', 'reasoning_text'].some(
      (name) => typeof message[name] === 'string' && message[name] !== '',
    );
  });
  if (!missing) return undefined;
  const trimmed = (raw.startsWith('\uFEFF') ? raw.slice(1) : raw).trimStart();
  const decoded = decodeResponse(raw, !trimmed.startsWith('{'));
  if (decoded.messages.length !== messages.length) return undefined;
  let changed = false;
  const restored = messages.map((value, index) => {
    const message = object(value);
    const recovered = object(decoded.messages[index]);
    if (message.role !== 'assistant' || recovered.role !== 'assistant') return message;
    const key = ['reasoning', 'reasoning_content', 'reasoning_text'].find(
      (name) =>
        typeof recovered[name] === 'string' &&
        recovered[name] !== '' &&
        !Object.hasOwn(message, name),
    );
    if (!key) return message;
    changed = true;
    const result: Record<string, unknown> = { role: message.role };
    // Generation order puts reasoning before the answer and tool calls.
    result[key] = recovered[key];
    for (const [name, item] of Object.entries(message)) {
      if (name !== 'role') result[name] = item;
    }
    return result;
  });
  return changed ? restored : undefined;
}
