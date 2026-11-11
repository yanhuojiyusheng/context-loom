import type { PiRecord } from './pi-history.ts';

function record(value: unknown): PiRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as PiRecord)
    : undefined;
}

/** 请求里已经带着思考时不需要补显示；空字符串按「没带」处理。 */
export function hasReasoning(message: PiRecord): boolean {
  for (const key of ['reasoning', 'reasoning_content', 'reasoning_text']) {
    const value = message[key];
    if (typeof value === 'string' ? value.trim().length > 0 : value !== undefined) return true;
  }
  return false;
}

function toolCallIds(message: PiRecord): string[] {
  const calls = message.tool_calls;
  if (!Array.isArray(calls)) return [];
  return calls
    .map((call) => record(call)?.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/**
 * pi 历史里每条 assistant 消息的思考都挂在它随后的工具调用上：按 tool_call id 建索引，
 * 才能在请求视图里把「这次请求没带、但 pi 当时有」的思考放回对应位置。
 */
export function piHistoryThinking(
  messages: readonly PiRecord[],
): Map<string, string> {
  const result = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const thinking: string[] = [];
    const ids: string[] = [];
    for (const part of message.content) {
      const item = record(part);
      if (!item) continue;
      if (item.type === 'thinking' && typeof item.thinking === 'string') {
        if (item.thinking.trim()) thinking.push(item.thinking);
      } else if (item.type === 'toolCall' && typeof item.id === 'string') ids.push(item.id);
    }
    if (!thinking.length || !ids.length) continue;
    const text = thinking.join('\n\n');
    for (const id of ids) if (!result.has(id)) result.set(id, text);
  }
  return result;
}

/** pi 原始请求（bili 改写前）里的思考：assistant 消息直接带字段，工具调用给 id。 */
export function requestThinking(messages: readonly PiRecord[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'assistant' || !hasReasoning(message)) continue;
    const ids = toolCallIds(message);
    if (!ids.length) continue;
    const text = ['reasoning', 'reasoning_content', 'reasoning_text']
      .map((key) => message[key])
      .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    if (!text) continue;
    for (const id of ids) if (!result.has(id)) result.set(id, text);
  }
  return result;
}

/** 有助手消息缺思考、且带工具调用时才有得补：没工具调用对不上号，也不必去投影 pi 历史。 */
export function needsThinkingBackfill(messages: readonly unknown[]): boolean {
  return messages.some((raw) => {
    const message = record(raw);
    return (
      message !== undefined &&
      message.role === 'assistant' &&
      !hasReasoning(message) &&
      toolCallIds(message).length > 0
    );
  });
}

/**
 * 找出「pi 侧有思考、这次请求没带」的 assistant 消息，按请求里的消息下标返回。
 * 有工具调用才能对上号：没有工具调用的回复只能按时间猜，不做猜测。
 */
export function missingThinking(
  byToolCall: Map<string, string>,
  messages: readonly unknown[],
): Record<number, string> {
  const result: Record<number, string> = {};
  if (!byToolCall.size) return result;
  messages.forEach((raw, index) => {
    const message = record(raw);
    if (!message || message.role !== 'assistant' || hasReasoning(message)) return;
    for (const id of toolCallIds(message)) {
      const thinking = byToolCall.get(id);
      if (thinking === undefined) continue;
      result[index] = thinking;
      return;
    }
  });
  return result;
}
