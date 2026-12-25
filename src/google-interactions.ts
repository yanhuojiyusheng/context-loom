type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : {};

const STEP_TYPES = new Set(['user_input', 'model_output', 'thought', 'function_result']);

function isInteractionsStep(value: unknown): boolean {
  const item = record(value);
  const type = typeof item.type === 'string' ? item.type : '';
  if (STEP_TYPES.has(type)) return true;
  return type === 'function_call' && typeof item.id === 'string' && !Object.hasOwn(item, 'call_id');
}

export function isGoogleInteractionsRequest(request: RecordValue): boolean {
  if (
    Array.isArray(request.messages) ||
    (!Array.isArray(request.input) && typeof request.input !== 'string')
  )
    return false;
  if (Object.hasOwn(request, 'system_instruction') || Object.hasOwn(request, 'generation_config')) {
    return true;
  }
  return Array.isArray(request.input) && request.input.some(isInteractionsStep);
}

function convertPart(value: unknown): unknown {
  const part = record(value);
  if (part.type === 'text' && typeof part.text === 'string') {
    return { type: 'text', text: part.text };
  }
  if (part.type === 'image') {
    if (typeof part.data === 'string' && part.data) {
      const mime =
        typeof part.mime_type === 'string' && part.mime_type ? part.mime_type : 'image/png';
      return { type: 'image_url', image_url: { url: `data:${mime};base64,${part.data}` } };
    }
    if (typeof part.uri === 'string' && part.uri) {
      return { type: 'image_url', image_url: { url: part.uri } };
    }
  }
  return value;
}

function convertContent(value: unknown): unknown {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return value;
  const parts = value.map(convertPart);
  if (parts.length === 1 && record(parts[0]).type === 'text') {
    const text = record(parts[0]).text;
    if (typeof text === 'string') return text;
  }
  return parts;
}

function extractTextList(parts: unknown): string {
  if (typeof parts === 'string') return parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .map((item) => {
      const part = record(item);
      return part.type === 'text' && typeof part.text === 'string' ? part.text : '';
    })
    .filter((text) => text.length > 0)
    .join('\n');
}

function stringifyArguments(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '{}';
  try {
    return JSON.stringify(value);
  } catch {
    return '{}';
  }
}

function isPlaceholderArguments(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed === '{}') return true;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length === 0
    );
  } catch {
    return false;
  }
}

function convertStepToMessage(value: unknown): RecordValue {
  const step = record(value);
  const type = typeof step.type === 'string' ? step.type : '';
  if (type === 'user_input') {
    return { role: 'user', content: convertContent(step.content) };
  }
  if (type === 'thought') {
    const text = extractTextList(step.summary);
    const signature = typeof step.signature === 'string' && step.signature ? step.signature : '';
    return {
      role: 'assistant',
      ...(text ? { reasoning: text } : {}),
      ...(signature
        ? { reasoning_details: [{ type: 'reasoning.encrypted', data: signature }] }
        : {}),
    };
  }
  if (type === 'model_output') {
    return { role: 'assistant', content: convertContent(step.content) };
  }
  if (type === 'function_call') {
    return {
      role: 'assistant',
      tool_calls: [
        {
          id: step.id ?? step.call_id,
          type: 'function',
          function: {
            name: step.name,
            arguments: stringifyArguments(step.arguments),
          },
        },
      ],
    };
  }
  if (type === 'function_result') {
    const result = step.result;
    const content =
      typeof result === 'string'
        ? result
        : Array.isArray(result)
          ? convertContent(result)
          : result === undefined || result === null
            ? ''
            : JSON.stringify(result);
    return {
      role: 'tool',
      tool_call_id: step.call_id,
      ...(typeof step.name === 'string' && step.name ? { name: step.name } : {}),
      ...(step.is_error === true ? { is_error: true } : {}),
      content,
    };
  }
  return { role: 'assistant', content: [value] };
}

/** View-only conversion. The original Google Interactions body is stored and forwarded unchanged. */
export function googleInteractionsRequest(request: RecordValue): RecordValue {
  if (!isGoogleInteractionsRequest(request)) return request;
  const messages: RecordValue[] = [];
  const system = request.system_instruction;
  if (
    (typeof system === 'string' && system.length > 0) ||
    (Array.isArray(system) && system.length > 0)
  ) {
    messages.push({ role: 'system', content: convertContent(system) });
  }
  if (typeof request.input === 'string') {
    messages.push({ role: 'user', content: request.input });
  } else {
    for (const step of request.input as unknown[]) {
      messages.push(convertStepToMessage(step));
    }
  }
  const tools = Array.isArray(request.tools)
    ? request.tools.map((value) => {
        const tool = record(value);
        if (tool.type !== 'function' || tool.function) return value;
        const { type, ...fn } = tool;
        return { type, function: fn };
      })
    : request.tools;
  const { input: _input, system_instruction: _system, ...rest } = request;
  return { ...rest, messages, ...(tools === undefined ? {} : { tools }) };
}

type DecodedStep =
  | { kind: 'thought'; text: string; signature: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool_call'; id: string; name: string; arguments: string }
  | { kind: 'raw'; value: RecordValue };

function normalizeUsage(raw: unknown): RecordValue | null {
  const usage = record(raw);
  if (!Object.keys(usage).length) return null;
  const totalInput = typeof usage.total_input_tokens === 'number' ? usage.total_input_tokens : null;
  const totalCached =
    typeof usage.total_cached_tokens === 'number' ? usage.total_cached_tokens : null;
  const totalOutput =
    typeof usage.total_output_tokens === 'number' ? usage.total_output_tokens : null;
  const totalThought =
    typeof usage.total_thought_tokens === 'number' ? usage.total_thought_tokens : null;
  const completionTokens =
    totalOutput !== null || totalThought !== null
      ? (totalOutput ?? 0) + (totalThought ?? 0)
      : undefined;
  return {
    ...usage,
    ...(totalInput !== null ? { prompt_tokens: totalInput } : {}),
    ...(completionTokens !== undefined ? { completion_tokens: completionTokens } : {}),
    prompt_tokens_details: { cached_tokens: totalCached ?? 0 },
    ...(totalThought !== null
      ? { completion_tokens_details: { reasoning_tokens: totalThought } }
      : {}),
    cache_write_tokens: 0,
  };
}

export class GoogleInteractionsResponse {
  seen = false;
  private steps = new Map<number, DecodedStep>();
  private complete = false;
  private error: string | null = null;
  private usage: RecordValue | null = null;
  private model: string | null = null;
  private id: string | null = null;

  consume(chunk: RecordValue): boolean {
    const eventType = typeof chunk.event_type === 'string' ? chunk.event_type : '';
    const isStreamEvent =
      eventType === 'step.start' ||
      eventType === 'step.delta' ||
      eventType === 'step.stop' ||
      eventType.startsWith('interaction.') ||
      (eventType === 'error' && this.seen);
    const isNonStreamingInteraction =
      !eventType &&
      chunk.object !== 'response' &&
      typeof chunk.status === 'string' &&
      (Array.isArray(chunk.outputs) || Array.isArray(chunk.steps));
    if (!isStreamEvent && !isNonStreamingInteraction) return false;

    this.seen = true;

    if (isNonStreamingInteraction) {
      this.consumeInteraction(chunk);
      return true;
    }

    if (eventType === 'error') {
      this.complete = false;
      this.error = String(
        record(chunk.error).message ?? chunk.message ?? 'Google Interactions stream error',
      );
      return true;
    }

    if (eventType === 'interaction.start') {
      const interaction = record(chunk.interaction);
      if (typeof interaction.id === 'string' && interaction.id) this.id = interaction.id;
      if (typeof interaction.model === 'string' && interaction.model)
        this.model = interaction.model;
      return true;
    }

    if (eventType === 'interaction.completed') {
      this.consumeInteraction(record(chunk.interaction));
      return true;
    }

    if (eventType === 'interaction.failed' || eventType === 'interaction.cancelled') {
      const interaction = record(chunk.interaction);
      if (typeof interaction.id === 'string' && interaction.id) this.id = interaction.id;
      this.complete = false;
      this.error = String(
        record(interaction.error).message ??
          record(chunk.error).message ??
          `Interaction ended with ${eventType}`,
      );
      return true;
    }

    const index = typeof chunk.index === 'number' ? chunk.index : this.steps.size;

    if (eventType === 'step.start') {
      this.recordStep(index, record(chunk.step));
      return true;
    }

    if (eventType === 'step.delta') {
      const delta = record(chunk.delta);
      const deltaType = typeof delta.type === 'string' ? delta.type : '';
      const existing = this.steps.get(index);
      if (deltaType === 'text') {
        const text = typeof delta.text === 'string' ? delta.text : '';
        if (existing?.kind === 'text') existing.text += text;
        else if (!existing) this.steps.set(index, { kind: 'text', text });
      } else if (deltaType === 'thought_summary') {
        const content = record(delta.content);
        const text =
          content.type === 'text' && typeof content.text === 'string'
            ? content.text
            : typeof delta.text === 'string'
              ? delta.text
              : '';
        if (existing?.kind === 'thought') existing.text += text;
        else if (!existing) this.steps.set(index, { kind: 'thought', text, signature: '' });
      } else if (deltaType === 'thought_signature') {
        const sig = typeof delta.signature === 'string' ? delta.signature : '';
        if (existing?.kind === 'thought') existing.signature += sig;
        else if (!existing) this.steps.set(index, { kind: 'thought', text: '', signature: sig });
      } else if (deltaType === 'arguments_delta') {
        const args = typeof delta.arguments === 'string' ? delta.arguments : '';
        if (existing?.kind === 'tool_call') existing.arguments += args;
        else if (!existing)
          this.steps.set(index, { kind: 'tool_call', id: '', name: '', arguments: args });
      }
      return true;
    }

    return true;
  }

  private recordStep(index: number, step: RecordValue): void {
    const type = typeof step.type === 'string' ? step.type : '';
    if (type === 'thought') {
      this.steps.set(index, {
        kind: 'thought',
        text: extractTextList(step.summary),
        signature: typeof step.signature === 'string' ? step.signature : '',
      });
    } else if (type === 'model_output') {
      this.steps.set(index, {
        kind: 'text',
        text: extractTextList(step.content),
      });
    } else if (type === 'text') {
      this.steps.set(index, {
        kind: 'text',
        text: typeof step.text === 'string' ? step.text : '',
      });
    } else if (type === 'function_call') {
      const rawInitialArgs =
        typeof step.arguments === 'string'
          ? step.arguments
          : step.arguments && typeof step.arguments === 'object'
            ? stringifyArguments(step.arguments)
            : '';
      const initialArgs = isPlaceholderArguments(rawInitialArgs) ? '' : rawInitialArgs;
      const existing = this.steps.get(index);
      const priorArgs = existing?.kind === 'tool_call' ? existing.arguments : '';
      const id =
        typeof step.id === 'string' && step.id
          ? step.id
          : typeof step.call_id === 'string'
            ? step.call_id
            : '';
      this.steps.set(index, {
        kind: 'tool_call',
        id,
        name: typeof step.name === 'string' ? step.name : '',
        arguments: initialArgs || priorArgs,
      });
    } else if (Object.keys(step).length > 0) {
      this.steps.set(index, { kind: 'raw', value: step });
    }
  }

  private mergeStep(index: number, existing: DecodedStep, step: RecordValue): void {
    const type = typeof step.type === 'string' ? step.type : '';
    if (type === 'function_call' && existing.kind === 'tool_call') {
      const rawArgs =
        typeof step.arguments === 'string'
          ? step.arguments
          : step.arguments && typeof step.arguments === 'object'
            ? stringifyArguments(step.arguments)
            : '';
      const finalArgs = isPlaceholderArguments(rawArgs) ? '' : rawArgs;
      const id =
        typeof step.id === 'string' && step.id
          ? step.id
          : typeof step.call_id === 'string' && step.call_id
            ? step.call_id
            : '';
      const name = typeof step.name === 'string' ? step.name : '';
      this.steps.set(index, {
        kind: 'tool_call',
        id: id || existing.id,
        name: name || existing.name,
        arguments: finalArgs || existing.arguments,
      });
      return;
    }
    if (type === 'thought' && existing.kind === 'thought') {
      const text = extractTextList(step.summary);
      const signature = typeof step.signature === 'string' ? step.signature : '';
      this.steps.set(index, {
        kind: 'thought',
        text: text || existing.text,
        signature: signature || existing.signature,
      });
      return;
    }
    if ((type === 'model_output' || type === 'text') && existing.kind === 'text') {
      const text =
        type === 'text'
          ? typeof step.text === 'string'
            ? step.text
            : ''
          : extractTextList(step.content);
      this.steps.set(index, { kind: 'text', text: text || existing.text });
      return;
    }
    this.recordStep(index, step);
  }

  private consumeInteraction(interaction: RecordValue): void {
    if (typeof interaction.id === 'string' && interaction.id) this.id = interaction.id;
    if (typeof interaction.model === 'string' && interaction.model) this.model = interaction.model;
    const normalizedUsage = normalizeUsage(interaction.usage);
    if (normalizedUsage) this.usage = normalizedUsage;
    const list = Array.isArray(interaction.outputs)
      ? interaction.outputs
      : Array.isArray(interaction.steps)
        ? interaction.steps
        : null;
    if (list) {
      list.forEach((item, index) => {
        const step = record(item);
        const existing = this.steps.get(index);
        if (existing) this.mergeStep(index, existing, step);
        else this.recordStep(index, step);
      });
    }
    const status = typeof interaction.status === 'string' ? interaction.status : '';
    if (status === 'completed' || status === 'requires_action') {
      this.complete = true;
    } else if (status) {
      this.complete = false;
      this.error = String(
        record(interaction.error).message ?? `Interaction ended with status ${status}`,
      );
    }
  }

  result(parseError: boolean) {
    const ordered = [...this.steps].sort(([a], [b]) => a - b).map(([, step]) => step);
    const messages: RecordValue[] = [];
    const assistant: RecordValue = { role: 'assistant' };
    const reasoningParts: string[] = [];
    const signatures: RecordValue[] = [];
    const textParts: string[] = [];
    const toolCalls: RecordValue[] = [];
    const rawItems: RecordValue[] = [];

    for (const step of ordered) {
      if (step.kind === 'thought') {
        if (step.text) reasoningParts.push(step.text);
        if (step.signature) {
          signatures.push({ type: 'reasoning.encrypted', data: step.signature });
        }
      } else if (step.kind === 'text') {
        if (step.text) textParts.push(step.text);
      } else if (step.kind === 'tool_call') {
        toolCalls.push({
          id: step.id,
          type: 'function',
          function: {
            name: step.name,
            arguments: step.arguments || '{}',
          },
        });
      } else {
        rawItems.push(step.value);
      }
    }

    if (reasoningParts.length) assistant.reasoning = reasoningParts.join('\n');
    if (signatures.length) assistant.reasoning_details = signatures;
    if (textParts.length) assistant.content = textParts.join('');
    if (toolCalls.length) assistant.tool_calls = toolCalls;
    if (Object.keys(assistant).length > 1) messages.push(assistant);
    for (const raw of rawItems) messages.push({ role: 'assistant', content: [raw] });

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
