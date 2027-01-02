import { createHash } from 'node:crypto';
import {
  anchorKey,
  type ContextAnchor,
  type ContextBaseline,
  type ContextEditOp,
  type ContextEditPlan,
  type ContextPreset,
  type ContextPresetRule,
} from './context-edit-types.ts';
import { isGoogleInteractionsRequest } from './google-interactions.ts';
import { object } from './protocol.ts';
import { isResponsesReasoningMessage } from './responses.ts';
import { countTokens } from './tokens.ts';

export function hasCompositePiAnchor(plan: ContextEditPlan): boolean {
  return plan.ops.some(
    (op) =>
      (op.anchor.kind === 'tool_call' || op.anchor.kind === 'tool_result') &&
      op.anchor.callId.includes('|'),
  );
}

export function hashCanonicalText(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
}

export function approxTokens(text: string): number {
  if (!text) return 0;
  // Bound tokenization cost on very large tool outputs on the proxy hot path.
  if (text.length > 200_000) return Math.ceil(text.length / 4);
  return countTokens(text);
}

export function formatPlaceholderText(
  template: string,
  info: { name?: string | undefined; tokens: number },
): string {
  const name = info.name?.trim() || 'tool';
  return template
    .replaceAll('{name}', name)
    .replaceAll('{tokens}', info.tokens.toLocaleString('en-US'));
}

/** Extract visible text from a message content value across OpenAI/Anthropic/Responses formats. */
export function extractVisibleText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.length > 0) parts.push(item);
      continue;
    }
    const part = object(item);
    const type = String(part.type ?? '');
    if (
      (type === 'text' || type === 'input_text' || type === 'output_text') &&
      typeof part.text === 'string' &&
      part.text.length > 0
    ) {
      parts.push(part.text);
    } else if (type === 'tool_result') {
      const inner = extractVisibleText(part.content);
      if (inner) parts.push(inner);
    }
  }
  return parts.join('\n');
}

export function extractReasoningText(message: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ['reasoning', 'reasoning_content', 'reasoning_text']) {
    if (typeof message[key] === 'string' && message[key]) parts.push(String(message[key]));
  }
  if (Array.isArray(message.reasoning_details)) {
    for (const item of message.reasoning_details) {
      const entry = object(item);
      if (typeof entry.text === 'string' && entry.text) parts.push(entry.text);
      else if (typeof entry.summary === 'string' && entry.summary) parts.push(entry.summary);
    }
  }
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      const entry = object(block);
      if (entry.type === 'thinking' && typeof entry.thinking === 'string' && entry.thinking)
        parts.push(entry.thinking);
    }
  }
  return parts.join('\n');
}

export function hasReasoningBlock(message: Record<string, unknown>): boolean {
  if (isResponsesReasoningMessage(message)) return true;
  if (typeof message.reasoning === 'string' && message.reasoning.length > 0) return true;
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0)
    return true;
  if (typeof message.reasoning_text === 'string' && message.reasoning_text.length > 0) return true;
  if (Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0) return true;
  if (Array.isArray(message.content)) {
    return message.content.some((block) => {
      const type = object(block).type;
      return type === 'thinking' || type === 'redacted_thinking';
    });
  }
  return false;
}

export function hasOnlyReasoningBlocks(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block) => {
      const type = object(block).type;
      return type === 'thinking' || type === 'redacted_thinking';
    })
  );
}

export function stripAnthropicReasoning(message: Record<string, unknown>): void {
  for (const key of ['reasoning', 'reasoning_content', 'reasoning_text', 'reasoning_details']) {
    if (Object.hasOwn(message, key)) delete message[key];
  }
  if (Array.isArray(message.content)) {
    message.content = message.content.filter((block) => {
      const type = object(block).type;
      return type !== 'thinking' && type !== 'redacted_thinking';
    });
  }
}

export function resolveEditBaselineSource(
  plan: ContextEditPlan,
  explicit?: ContextBaseline,
): ContextBaseline | undefined {
  if (explicit === 'pi-current' || explicit === 'latest-request') return explicit;
  if (plan.baselineSource === 'pi-current' || plan.baselineSource === 'latest-request') {
    return plan.baselineSource;
  }
  let hasPiCurrent = false;
  let hasLatestRequest = false;
  for (const op of plan.ops) {
    if (op.anchor.kind === 'tail') continue;
    if (op.anchor.baseline === 'pi-current') hasPiCurrent = true;
    else if (op.anchor.baseline === 'latest-request') hasLatestRequest = true;
  }
  if (hasPiCurrent && hasLatestRequest) return undefined;
  if (hasPiCurrent) return 'pi-current';
  if (hasLatestRequest) return 'latest-request';
  return undefined;
}

/**
 * Legacy drafts saved without baseline metadata need the reliable baseline resolved at apply
 * time so forwarding matches preview. Composite Pi anchors keep their legacy per-item
 * semantics and must not be reclassified as grouped pi-current drafts.
 */
export function needsApplyBaselineResolution(plan: ContextEditPlan): boolean {
  if (plan.ops.length === 0 && plan.presetIds.length === 0) return false;
  if (plan.baselineSource === 'pi-current' || plan.baselineSource === 'latest-request') {
    return false;
  }
  for (const op of plan.ops) {
    if (op.anchor.kind === 'tail') continue;
    if (op.anchor.baseline === 'pi-current' || op.anchor.baseline === 'latest-request') {
      return false;
    }
  }
  return !hasCompositePiAnchor(plan);
}

export function extractToolCallIds(
  message: Record<string, unknown>,
): { id: string; name?: string }[] {
  const result: { id: string; name?: string }[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const item of message.tool_calls) {
      const call = object(item);
      if (typeof call.id === 'string' && call.id) {
        const fn = object(call.function);
        result.push({
          id: call.id,
          ...(typeof fn.name === 'string' && fn.name ? { name: fn.name } : {}),
        });
      }
    }
  }
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      const entry = object(block);
      if (entry.type === 'tool_use' && typeof entry.id === 'string' && entry.id) {
        result.push({
          id: entry.id,
          ...(typeof entry.name === 'string' && entry.name ? { name: entry.name } : {}),
        });
      }
    }
  }
  return result;
}

export function isToolResultOnlyMessage(message: Record<string, unknown>): boolean {
  const role = String(message.role ?? 'assistant');
  if (role === 'tool') return true;
  return (
    role === 'user' &&
    Array.isArray(message.content) &&
    message.content.length > 0 &&
    message.content.every((block) => object(block).type === 'tool_result')
  );
}

export function canonicalMessageAnchor(
  message: Record<string, unknown>,
  isLeadingSystem: boolean,
  seen: Map<string, number>,
  toolNameByCallId: Map<string, string>,
): ContextAnchor {
  const role = String(message.role ?? 'assistant');
  if (isLeadingSystem && (role === 'system' || role === 'developer')) return { kind: 'system' };
  if (role === 'tool' && typeof message.tool_call_id === 'string' && message.tool_call_id) {
    const toolName =
      (typeof message.name === 'string' && message.name) ||
      toolNameByCallId.get(message.tool_call_id);
    return {
      kind: 'tool_result',
      callId: message.tool_call_id,
      ...(toolName ? { toolName } : {}),
    };
  }
  // Anthropic-normalized canonical messages may still contain single tool_result blocks in user role.
  if (role === 'user' && Array.isArray(message.content)) {
    const toolResults = message.content.filter((b) => object(b).type === 'tool_result');
    if (toolResults.length === 1 && message.content.length === 1) {
      const only = object(toolResults[0]);
      if (typeof only.tool_use_id === 'string' && only.tool_use_id) {
        const toolName = toolNameByCallId.get(only.tool_use_id);
        return {
          kind: 'tool_result',
          callId: only.tool_use_id,
          ...(toolName ? { toolName } : {}),
        };
      }
    }
  }
  const text = extractVisibleText(message.content);
  const calls = extractToolCallIds(message);
  if (!text.trim() && calls.length > 0 && calls[0]) {
    return {
      kind: 'tool_call',
      callId: calls[0].id,
      ...(calls[0].name ? { toolName: calls[0].name } : {}),
    };
  }
  const contentHash = hashCanonicalText(text || extractReasoningText(message));
  const key = `${role}:${contentHash}`;
  const occurrence = seen.get(key) ?? 0;
  seen.set(key, occurrence + 1);
  return { kind: 'message', role, contentHash, occurrence };
}

export function isEmptyMessageContent(content: unknown): boolean {
  return content == null || content === '' || (Array.isArray(content) && content.length === 0);
}

export function replaceTextInContent(
  content: unknown,
  newText: string,
  textPartType = 'text',
): unknown {
  if (typeof content === 'string' || content == null) return newText;
  if (!Array.isArray(content)) return newText;
  const preserved: unknown[] = [];
  let replaced = false;
  for (const item of content) {
    if (typeof item === 'string') {
      if (!replaced && newText.length > 0) preserved.push(newText);
      replaced = true;
      continue;
    }
    const part = object(item);
    const type = String(part.type ?? '');
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (!replaced && newText.length > 0) {
        preserved.push({ ...part, text: newText });
      }
      replaced = true;
      continue;
    }
    preserved.push(item);
  }
  if (!replaced && newText.length > 0) {
    // Anthropic Messages requires leading tool_result (user) and thinking/redacted_thinking
    // (assistant) blocks to stay first; insert new text after any leading constrained blocks.
    let insertAt = 0;
    while (insertAt < preserved.length) {
      const type = String(object(preserved[insertAt]).type ?? '');
      if (type === 'thinking' || type === 'redacted_thinking' || type === 'tool_result') {
        insertAt++;
      } else {
        break;
      }
    }
    preserved.splice(insertAt, 0, { type: textPartType, text: newText });
  }
  return preserved;
}

export function replaceSystemContent(
  content: unknown,
  newText: string,
  partIndex?: number,
): unknown {
  if (typeof content === 'string' || content == null) return newText;
  if (!Array.isArray(content)) return newText;
  const isTextPart = (item: unknown): boolean => {
    if (typeof item === 'string') return true;
    const type = String(object(item).type ?? '');
    return type === 'text' || type === 'input_text' || type === 'output_text';
  };
  const textPartText = (item: unknown): string =>
    typeof item === 'string' ? item : String(object(item).text ?? '');
  const replacePart = (item: unknown, text: string): unknown =>
    typeof item === 'string' ? text : { ...object(item), text };
  const parts = content.map((item) =>
    typeof item === 'object' && item !== null ? { ...object(item) } : item,
  );
  if (
    partIndex !== undefined &&
    Number.isInteger(partIndex) &&
    partIndex >= 0 &&
    partIndex < parts.length &&
    isTextPart(parts[partIndex])
  ) {
    if (newText.length === 0) {
      parts[partIndex] = replacePart(parts[partIndex], '');
      const hasOtherText = parts.some(
        (item, index) => index !== partIndex && isTextPart(item) && textPartText(item).length > 0,
      );
      if (hasOtherText) return parts;
      return parts.filter((item) => !isTextPart(item));
    }
    parts[partIndex] = replacePart(parts[partIndex], newText);
    return parts;
  }
  if (newText.length === 0) {
    return parts.filter((item) => !isTextPart(item));
  }
  const firstTextIndex = parts.findIndex(isTextPart);
  if (firstTextIndex >= 0) {
    parts[firstTextIndex] = replacePart(parts[firstTextIndex], newText);
    return parts;
  }
  let insertAt = 0;
  while (insertAt < parts.length) {
    const type = String(object(parts[insertAt]).type ?? '');
    if (type === 'thinking' || type === 'redacted_thinking' || type === 'tool_result') {
      insertAt++;
    } else {
      break;
    }
  }
  parts.splice(insertAt, 0, { type: 'text', text: newText });
  return parts;
}

export function compactSystemContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.filter((item) => {
    if (typeof item === 'string') return item.length > 0;
    const type = String(object(item).type ?? '');
    if (type !== 'text' && type !== 'input_text' && type !== 'output_text') return true;
    return String(object(item).text ?? '').length > 0;
  });
}

export function cloneContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((item) =>
    typeof item === 'object' && item !== null ? { ...object(item) } : item,
  );
}

export function isToolResultBlock(block: unknown): boolean {
  const entry = object(block);
  return (
    entry.type === 'tool_result' &&
    typeof entry.tool_use_id === 'string' &&
    entry.tool_use_id.length > 0
  );
}

export function toolResultBlockIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    if (isToolResultBlock(block)) ids.push(String(object(block).tool_use_id));
  }
  return ids;
}

export function hasToolResultContent(content: unknown): boolean {
  return Array.isArray(content) && content.some(isToolResultBlock);
}

export function placeholderToolResultBlocks(
  content: readonly unknown[],
  explicitText: string | undefined,
  template: string,
  toolNameByCallId: Map<string, string>,
): { content: unknown[]; placeholderCount: number } {
  const next: unknown[] = [];
  let placeholderCount = 0;
  for (const item of content) {
    const entry = object(item);
    if (isToolResultBlock(item)) {
      const callId = String(entry.tool_use_id);
      const text =
        explicitText !== undefined
          ? explicitText
          : formatPlaceholderText(template, {
              name: toolNameByCallId.get(callId),
              tokens: approxTokens(extractVisibleText(entry.content)),
            });
      next.push({ ...entry, content: text });
      placeholderCount++;
    } else if (
      entry.type === 'text' ||
      entry.type === 'input_text' ||
      entry.type === 'output_text'
    ) {
    } else {
      next.push(item);
    }
  }
  return { content: next, placeholderCount };
}

export function placeholderMessageContent(
  content: unknown,
  explicitText: string | undefined,
  template: string,
  toolNameByCallId: Map<string, string>,
  fallbackToolName?: string,
  textPartType = 'text',
): { content: unknown; placeholderCount: number } {
  if (hasToolResultContent(content)) {
    return placeholderToolResultBlocks(
      content as readonly unknown[],
      explicitText,
      template,
      toolNameByCallId,
    );
  }
  const text =
    explicitText !== undefined
      ? explicitText
      : formatPlaceholderText(template, {
          name: fallbackToolName,
          tokens: approxTokens(extractVisibleText(content)),
        });
  return { content: replaceTextInContent(content, text, textPartType), placeholderCount: 1 };
}

export function detectProtocol(
  payload: Record<string, unknown>,
): 'openai-chat' | 'anthropic' | 'openai-responses' | 'unsupported' {
  if (isGoogleInteractionsRequest(payload)) return 'unsupported';
  if (
    !Array.isArray(payload.messages) &&
    (Array.isArray(payload.input) || typeof payload.input === 'string')
  ) {
    return 'openai-responses';
  }
  if (!Array.isArray(payload.messages)) return 'unsupported';
  const hasAnthropicShape =
    Object.hasOwn(payload, 'system') ||
    (Array.isArray(payload.tools) &&
      payload.tools.some((t) => Object.hasOwn(object(t), 'input_schema'))) ||
    payload.messages.some((m) => {
      const content = object(m).content;
      return (
        Array.isArray(content) &&
        content.some((b) => {
          const type = object(b).type;
          return (
            type === 'tool_use' ||
            type === 'tool_result' ||
            type === 'thinking' ||
            type === 'redacted_thinking'
          );
        })
      );
    });
  return hasAnthropicShape ? 'anthropic' : 'openai-chat';
}

export function resolveActiveRules(
  plan: ContextEditPlan,
  presets: readonly ContextPreset[],
): ContextPresetRule[] {
  if (!plan.presetIds.length) return [];
  const byId = new Map(presets.map((p) => [p.id, p]));
  const rules: ContextPresetRule[] = [];
  for (const id of plan.presetIds) {
    const preset = byId.get(id);
    if (preset) rules.push(...preset.rules);
  }
  return rules;
}

export function indexManualOps(ops: readonly ContextEditOp[]) {
  const byAnchor = new Map<string, ContextEditOp[]>();
  const inserts = new Map<string, Extract<ContextEditOp, { op: 'insert_after' }>[]>();
  for (const op of ops) {
    if (op.op === 'insert_after') {
      const k = anchorKey(op.anchor);
      const list = inserts.get(k) ?? [];
      list.push(op);
      inserts.set(k, list);
      continue;
    }
    const k = anchorKey(op.anchor);
    const list = byAnchor.get(k) ?? [];
    list.push(op);
    byAnchor.set(k, list);
  }
  return { byAnchor, inserts };
}

/** Count logical user-turn index (0-based from start; -1 before first user message). */
export function computeTurnNumbers(roles: readonly string[]): {
  turnOf: number[];
  totalTurns: number;
} {
  const turnOf: number[] = [];
  let turn = -1;
  for (const role of roles) {
    if (role === 'user') turn++;
    turnOf.push(turn);
  }
  return { turnOf, totalTurns: turn + 1 };
}

/**
 * Preview how a ContextEditPlan + presets apply to canonical messages (from Pi Current or a
 * normalized request) without mutating the input array.
 */
