type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : {};

/** View-only conversion; storage and forwarding retain the native Messages body. */
export function anthropicRequest(request: RecordValue): RecordValue {
  if (
    !Array.isArray(request.messages) ||
    (!Object.hasOwn(request, 'system') &&
      !(
        Array.isArray(request.tools) &&
        request.tools.some((tool) => Object.hasOwn(record(tool), 'input_schema'))
      ))
  )
    return request;
  const { system, ...rest } = request;
  const tools = Array.isArray(request.tools)
    ? request.tools.map((value) => {
        const tool = record(value);
        if (!Object.hasOwn(tool, 'input_schema')) return value;
        const { input_schema, ...fn } = tool;
        return { type: 'function', function: { ...fn, parameters: input_schema } };
      })
    : request.tools;
  const hasSystem =
    system !== undefined &&
    system !== null &&
    system !== '' &&
    !(Array.isArray(system) && system.length === 0);
  return {
    ...rest,
    messages: hasSystem
      ? [{ role: 'system', content: system }, ...request.messages]
      : request.messages,
    ...(tools === undefined ? {} : { tools }),
  };
}

export class AnthropicResponse {
  seen = false;
  private blocks = new Map<number, RecordValue>();
  private complete = false;
  private invalidInput = false;
  private error: string | null = null;
  private usage: RecordValue = {};
  private model: string | null = null;
  private id: string | null = null;

  consume(chunk: RecordValue): boolean {
    const type = String(chunk.type ?? '');
    if (type === 'ping') return true;
    if (
      type !== 'message' &&
      !type.startsWith('message_') &&
      !type.startsWith('content_block_') &&
      !(type === 'error' && this.seen)
    )
      return false;
    this.seen = true;
    const message =
      type === 'message_start' ? record(chunk.message) : type === 'message' ? chunk : {};
    if (typeof message.id === 'string' && message.id) this.id = message.id;
    if (typeof message.model === 'string' && message.model) this.model = message.model;
    for (const source of [record(message.usage), record(chunk.usage)]) {
      for (const [key, value] of Object.entries(source)) {
        if (value !== null && value !== undefined) this.usage[key] = value;
      }
    }
    if (Array.isArray(message.content))
      this.blocks = new Map(message.content.map((value, index) => [index, { ...record(value) }]));
    if (type === 'message_stop' || (type === 'message' && message.stop_reason != null))
      this.complete = true;
    if (type === 'error')
      this.error = String(
        record(chunk.error).message ?? chunk.message ?? 'Anthropic request failed',
      );
    const index = typeof chunk.index === 'number' ? chunk.index : 0;
    if (type === 'content_block_start') this.blocks.set(index, { ...record(chunk.content_block) });
    const block = this.blocks.get(index);
    if (type === 'content_block_delta' && block) {
      const delta = record(chunk.delta);
      for (const field of ['text', 'thinking', 'signature', 'partial_json']) {
        if (typeof delta[field] === 'string')
          block[field] = String(block[field] ?? '') + delta[field];
      }
    }
    if (type === 'content_block_stop' && block && typeof block.partial_json === 'string') {
      if (block.partial_json.trim() === '') {
        // Zero-argument tools often emit an empty `input_json_delta` before stopping.
        if (block.input === undefined) block.input = {};
        delete block.partial_json;
      } else {
        try {
          block.input = JSON.parse(block.partial_json);
          delete block.partial_json;
        } catch {
          // Keep interrupted/invalid tool JSON visible instead of substituting the empty input.
          this.invalidInput = true;
        }
      }
    }
    return true;
  }

  result(parseError: boolean) {
    parseError ||= this.invalidInput;
    const usage = Object.keys(this.usage).length
      ? {
          ...this.usage,
          ...(typeof this.usage.input_tokens === 'number'
            ? {
                prompt_tokens:
                  this.usage.input_tokens +
                  Number(this.usage.cache_read_input_tokens ?? 0) +
                  Number(this.usage.cache_creation_input_tokens ?? 0),
              }
            : {}),
          ...(typeof this.usage.output_tokens === 'number'
            ? { completion_tokens: this.usage.output_tokens }
            : {}),
          prompt_tokens_details: { cached_tokens: this.usage.cache_read_input_tokens ?? 0 },
          cache_write_tokens: this.usage.cache_creation_input_tokens ?? 0,
        }
      : null;
    const messages: RecordValue[] = this.blocks.size
      ? [
          {
            role: 'assistant',
            content: [...this.blocks].sort(([a], [b]) => a - b).map(([, block]) => block),
          },
        ]
      : [];
    return {
      messages,
      complete: this.complete && !parseError && !this.error,
      parseError,
      upstreamError: this.error,
      usage,
      model: this.model,
      responseId: this.id,
    };
  }
}
