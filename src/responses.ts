type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : {};

function content(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((value) => {
    const part = record(value);
    if (part.type === 'input_text' || part.type === 'output_text')
      return { type: 'text', text: part.text };
    if (part.type === 'input_image')
      return {
        type: 'image_url',
        image_url: { url: part.image_url, ...(part.detail ? { detail: part.detail } : {}) },
      };
    return value;
  });
}

const responsesReasoningMessages = new WeakSet<RecordValue>();
const responsesUnknownInputMessages = new WeakSet<RecordValue>();

export function isResponsesReasoningMessage(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    responsesReasoningMessages.has(value as RecordValue)
  );
}

export function isResponsesUnknownInputMessage(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    responsesUnknownInputMessages.has(value as RecordValue)
  );
}

export function isResponsesUnknownInputItem(item: RecordValue): boolean {
  return (
    item.type !== 'function_call' &&
    item.type !== 'function_call_output' &&
    item.type !== 'reasoning' &&
    typeof item.role !== 'string'
  );
}

/** Restore only in-memory source-kind markers; never add marker fields to payload objects. */
export function copyResponsesMessageKind(source: unknown, target: unknown): boolean {
  if (
    source === null ||
    typeof source !== 'object' ||
    target === null ||
    typeof target !== 'object'
  )
    return false;
  const from = source as RecordValue;
  const to = target as RecordValue;
  if (responsesReasoningMessages.has(from)) {
    responsesReasoningMessages.add(to);
    return true;
  }
  if (responsesUnknownInputMessages.has(from)) {
    responsesUnknownInputMessages.add(to);
    return true;
  }
  return false;
}

function message(value: unknown): RecordValue {
  const item = record(value);
  if (item.type === 'function_call')
    return {
      role: 'assistant',
      tool_calls: [
        {
          id: item.call_id,
          type: 'function',
          function: { name: item.name, arguments: item.arguments },
        },
      ],
    };
  if (item.type === 'function_call_output')
    return { role: 'tool', tool_call_id: item.call_id, content: item.output };
  if (item.type === 'reasoning') {
    const extract = (parts: unknown) =>
      Array.isArray(parts)
        ? parts
            .map((x) => record(x).text)
            .filter((x): x is string => typeof x === 'string' && x.length > 0)
            .join('\n')
        : '';
    const summaryText = extract(item.summary);
    const contentText = extract(item.content);
    const text =
      summaryText && contentText && summaryText !== contentText
        ? `${summaryText}\n${contentText}`
        : summaryText || contentText;
    const canonical: RecordValue = {
      role: 'assistant',
      reasoning: text,
      ...(item.encrypted_content
        ? { reasoning_details: [{ type: 'reasoning.encrypted', data: item.encrypted_content }] }
        : {}),
    };
    responsesReasoningMessages.add(canonical);
    return canonical;
  }
  if (typeof item.role === 'string') {
    const parts = content(item.content);
    return {
      role: item.role,
      content:
        Array.isArray(parts) && parts.length === 1 && record(parts[0]).type === 'text'
          ? record(parts[0]).text
          : parts,
    };
  }
  const canonical = { role: 'assistant', content: [value] };
  if (isResponsesUnknownInputItem(item)) responsesUnknownInputMessages.add(canonical);
  return canonical;
}

/** View-only conversion. The original Responses body is stored and forwarded unchanged. */
export function responsesRequest(request: RecordValue): RecordValue {
  if (
    Array.isArray(request.messages) ||
    (!Array.isArray(request.input) && typeof request.input !== 'string')
  )
    return request;
  const messages: RecordValue[] = [];
  if (typeof request.instructions === 'string' && request.instructions)
    messages.push({ role: 'system', content: request.instructions });
  if (typeof request.input === 'string') messages.push({ role: 'user', content: request.input });
  else for (const item of request.input as unknown[]) messages.push(message(item));
  const tools = Array.isArray(request.tools)
    ? request.tools.map((value) => {
        const tool = record(value);
        if (tool.type !== 'function' || tool.function) return value;
        const { type, ...fn } = tool;
        return { type, function: fn };
      })
    : request.tools;
  const { input: _input, instructions: _instructions, ...rest } = request;
  return { ...rest, messages, ...(tools === undefined ? {} : { tools }) };
}

export class ResponsesResponse {
  seen = false;
  private output = new Map<number, RecordValue>();
  private complete = false;
  private error: string | null = null;
  private usage: unknown = null;
  private model: string | null = null;
  private id: string | null = null;

  consume(chunk: RecordValue): boolean {
    const type = typeof chunk.type === 'string' ? chunk.type : '';
    if (
      !type.startsWith('response.') &&
      !(type === 'error' && (this.seen || !Object.hasOwn(chunk, 'error'))) &&
      chunk.object !== 'response' &&
      !Array.isArray(chunk.output)
    )
      return false;
    this.seen = true;
    const response = record(chunk.response ?? chunk);
    if (typeof response.id === 'string' && response.id) this.id = response.id;
    if (typeof response.model === 'string' && response.model) this.model = response.model;
    if (response.usage) {
      const usage = record(response.usage);
      const details = record(usage.input_tokens_details);
      const cachedTokens =
        typeof details.cached_tokens === 'number' ? details.cached_tokens : undefined;
      const detailWriteTokens =
        typeof details.cache_write_tokens === 'number' ? details.cache_write_tokens : undefined;
      const cacheWriteTokens =
        detailWriteTokens ??
        (typeof usage.cache_creation_input_tokens === 'number'
          ? usage.cache_creation_input_tokens
          : undefined) ??
        (typeof usage.cache_write_tokens === 'number' ? usage.cache_write_tokens : undefined);
      const promptTokensDetails = {
        ...(cachedTokens !== undefined ? { cached_tokens: cachedTokens } : {}),
        ...(detailWriteTokens !== undefined ? { cache_write_tokens: detailWriteTokens } : {}),
      };
      this.usage = {
        ...usage,
        prompt_tokens: usage.input_tokens,
        completion_tokens: usage.output_tokens,
        ...(Object.keys(promptTokensDetails).length > 0
          ? { prompt_tokens_details: promptTokensDetails }
          : {}),
        ...(cacheWriteTokens !== undefined ? { cache_write_tokens: cacheWriteTokens } : {}),
      };
    }
    if (Array.isArray(response.output) && (response.output.length > 0 || this.output.size === 0))
      this.output = new Map(response.output.map((item, i) => [i, record(item)]));
    if (type === 'response.completed' || response.status === 'completed') this.complete = true;
    if (
      type === 'response.failed' ||
      type === 'response.incomplete' ||
      type === 'response.cancelled' ||
      type === 'error' ||
      response.status === 'failed' ||
      response.status === 'incomplete' ||
      response.status === 'cancelled'
    ) {
      this.complete = false;
      this.error = String(
        (typeof response.error === 'string' ? response.error : record(response.error).message) ??
          (typeof chunk.error === 'string' ? chunk.error : record(chunk.error).message) ??
          chunk.message ??
          record(response.incomplete_details).reason ??
          'Responses did not complete',
      );
    }
    const index = typeof chunk.output_index === 'number' ? chunk.output_index : 0;
    if (type === 'response.output_item.added' || type === 'response.output_item.done')
      this.output.set(index, record(chunk.item));
    if (
      type === 'response.function_call_arguments.delta' ||
      type === 'response.function_call_arguments.done'
    ) {
      const item = this.output.get(index) ?? {
        type: 'function_call',
        call_id: chunk.call_id,
        name: chunk.name,
      };
      item.arguments = type.endsWith('.done')
        ? chunk.arguments
        : String(item.arguments ?? '') + String(chunk.delta ?? '');
      this.output.set(index, item);
    }
    if (
      type === 'response.content_part.added' ||
      type === 'response.content_part.done' ||
      type === 'response.reasoning_summary_part.added' ||
      type === 'response.reasoning_summary_part.done' ||
      type === 'response.output_text.delta' ||
      type === 'response.output_text.done' ||
      type === 'response.refusal.delta' ||
      type === 'response.refusal.done' ||
      type === 'response.reasoning_summary_text.delta' ||
      type === 'response.reasoning_summary_text.done' ||
      type === 'response.reasoning_text.delta' ||
      type === 'response.reasoning_text.done'
    ) {
      const reasoning = type.includes('reasoning');
      const reasoningSummary = type.includes('reasoning_summary');
      const item = this.output.get(index) ?? {
        type: reasoning ? 'reasoning' : 'message',
        role: 'assistant',
      };
      const key = reasoningSummary ? 'summary' : 'content';
      const parts = Array.isArray(item[key]) ? (item[key] as RecordValue[]) : [];
      const offset =
        typeof chunk.content_index === 'number'
          ? chunk.content_index
          : typeof chunk.summary_index === 'number'
            ? chunk.summary_index
            : 0;
      const part = parts[offset] ?? {
        type: reasoningSummary
          ? 'summary_text'
          : reasoning
            ? 'reasoning_text'
            : type.includes('refusal')
              ? 'refusal'
              : 'output_text',
        text: '',
      };
      if (type.includes('_part.')) parts[offset] = record(chunk.part);
      else {
        const field = type.includes('refusal') ? 'refusal' : 'text';
        part[field] = type.endsWith('.done')
          ? chunk[field]
          : String(part[field] ?? '') + String(chunk.delta ?? '');
        parts[offset] = part;
      }
      item[key] = parts;
      this.output.set(index, item);
    }
    return true;
  }

  result(parseError: boolean) {
    const messages = [...this.output].sort(([a], [b]) => a - b).map(([, item]) => message(item));
    return {
      messages,
      complete: this.complete && !parseError && !this.error,
      parseError,
      upstreamError: this.error,
      usage: this.usage,
      model: this.model,
      responseId: this.id,
    };
  }
}
