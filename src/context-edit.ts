import { createHash } from 'node:crypto';
import {
  type AppliedContextEditSummary,
  anchorKey,
  builtinContextPresets,
  type CachePaybackStatus,
  type ContextAnchor,
  type ContextBaseline,
  type ContextCacheImpact,
  type ContextEditOp,
  type ContextEditPlan,
  type ContextEditPreviewItem,
  type ContextEditPreviewResult,
  type ContextPreset,
  type ContextPresetRule,
  type ContextRewriteResult,
  defaultLoomSettings,
  type LoomSettings,
} from './context-edit-types.ts';
import { resolveEffectiveRates } from './cost.ts';
import { isGoogleInteractionsRequest } from './google-interactions.ts';
import { object } from './protocol.ts';
import {
  isResponsesReasoningMessage,
  isResponsesUnknownInputItem,
  isResponsesUnknownInputMessage,
} from './responses.ts';
import { countTokens } from './tokens.ts';

export * from './context-edit-types.ts';

export function hashCanonicalText(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
}

function approxTokens(text: string): number {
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

function extractReasoningText(message: Record<string, unknown>): string {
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

function hasReasoningBlock(message: Record<string, unknown>): boolean {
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

function hasOnlyReasoningBlocks(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block) => {
      const type = object(block).type;
      return type === 'thinking' || type === 'redacted_thinking';
    })
  );
}

function stripAnthropicReasoning(message: Record<string, unknown>): void {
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

function extractToolCallIds(message: Record<string, unknown>): { id: string; name?: string }[] {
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

function isToolResultOnlyMessage(message: Record<string, unknown>): boolean {
  const role = String(message.role ?? 'assistant');
  if (role === 'tool') return true;
  return (
    role === 'user' &&
    Array.isArray(message.content) &&
    message.content.length > 0 &&
    message.content.every((block) => object(block).type === 'tool_result')
  );
}

function canonicalMessageAnchor(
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

function isEmptyMessageContent(content: unknown): boolean {
  return content == null || content === '' || (Array.isArray(content) && content.length === 0);
}

function replaceTextInContent(content: unknown, newText: string, textPartType = 'text'): unknown {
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

function replaceSystemContent(content: unknown, newText: string, partIndex?: number): unknown {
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

function compactSystemContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.filter((item) => {
    if (typeof item === 'string') return item.length > 0;
    const type = String(object(item).type ?? '');
    if (type !== 'text' && type !== 'input_text' && type !== 'output_text') return true;
    return String(object(item).text ?? '').length > 0;
  });
}

function cloneContent(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((item) =>
    typeof item === 'object' && item !== null ? { ...object(item) } : item,
  );
}

function isToolResultBlock(block: unknown): boolean {
  const entry = object(block);
  return (
    entry.type === 'tool_result' &&
    typeof entry.tool_use_id === 'string' &&
    entry.tool_use_id.length > 0
  );
}

function toolResultBlockIds(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    if (isToolResultBlock(block)) ids.push(String(object(block).tool_use_id));
  }
  return ids;
}

function hasToolResultContent(content: unknown): boolean {
  return Array.isArray(content) && content.some(isToolResultBlock);
}

function placeholderToolResultBlocks(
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

function placeholderMessageContent(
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

function detectProtocol(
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

function resolveActiveRules(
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

function indexManualOps(ops: readonly ContextEditOp[]) {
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
function computeTurnNumbers(roles: readonly string[]): { turnOf: number[]; totalTurns: number } {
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
export function previewContextEdit(
  canonicalMessages: readonly Record<string, unknown>[],
  plan: ContextEditPlan,
  options: {
    settings?: LoomSettings;
    presets?: readonly ContextPreset[];
    baselineSource: 'pi-current' | 'latest-request' | 'none';
    anchorBaselineSource?: ContextBaseline | 'none';
    baselineRecordId?: string;
    modelCandidates?: readonly (string | null | undefined)[];
    legacyResponsesPerItem?: boolean;
    timestamp?: string;
  },
): ContextEditPreviewResult {
  const settings = options.settings ?? defaultLoomSettings();
  const presets = options.presets ?? builtinContextPresets();
  const rules = resolveActiveRules(plan, presets);
  const { byAnchor, inserts } = indexManualOps(plan.ops);

  const toolNameByCallId = new Map<string, string>();
  for (const msg of canonicalMessages) {
    for (const call of extractToolCallIds(msg)) {
      if (call.name) toolNameByCallId.set(call.id, call.name);
    }
  }

  const seen = new Map<string, number>();
  let leadingSystem = true;
  let systemAnchorUsed = false;
  const roles: string[] = [];
  const anchors: ContextAnchor[] = [];
  const piCurrentBaseline = options.baselineSource === 'pi-current';
  const legacyCompositePi = piCurrentBaseline && !plan.baselineSource && hasCompositePiAnchor(plan);
  const forwardedBaseline = resolveEditBaselineSource(plan);
  const groupedPiCurrent =
    forwardedBaseline === 'pi-current' ||
    (piCurrentBaseline &&
      !legacyCompositePi &&
      shouldUseGroupedResponsesRewrite(plan, forwardedBaseline));
  const baselineSource =
    options.anchorBaselineSource !== undefined
      ? options.anchorBaselineSource === 'none'
        ? undefined
        : options.anchorBaselineSource
      : options.baselineSource === 'pi-current' || options.baselineSource === 'latest-request'
        ? options.baselineSource
        : undefined;
  const markBaseline = (anchor: ContextAnchor): ContextAnchor =>
    baselineSource ? { ...anchor, baseline: baselineSource } : anchor;
  for (const msg of canonicalMessages) {
    const role = String(msg.role ?? 'assistant');
    const isSystemRole = role === 'system' || role === 'developer';
    const isLeadingSystem = leadingSystem && isSystemRole && !systemAnchorUsed;
    if (isLeadingSystem) systemAnchorUsed = true;
    if (leadingSystem && !isSystemRole) leadingSystem = false;
    const isToolOnlyUser =
      role === 'user' &&
      Array.isArray(msg.content) &&
      msg.content.length > 0 &&
      msg.content.every((b) => object(b).type === 'tool_result');
    roles.push(isToolOnlyUser ? 'tool' : role);
    anchors.push(
      markBaseline(canonicalMessageAnchor(msg, isLeadingSystem, seen, toolNameByCallId)),
    );
  }
  const { turnOf, totalTurns } = computeTurnNumbers(roles);

  const matchedOpIds = new Set<string>();
  const pairedDeleteCallIds = new Set<string>();
  const pairedDeleteOpIdByCallId = new Map<string, string>();
  const recordPairedDelete = (callId: string, opId?: string) => {
    pairedDeleteCallIds.add(callId);
    if (opId && !pairedDeleteOpIdByCallId.has(callId)) pairedDeleteOpIdByCallId.set(callId, opId);
  };
  const opIdForPairedDelete = (callIds: readonly string[]): string | undefined => {
    for (const callId of callIds) {
      const opId = pairedDeleteOpIdByCallId.get(callId);
      if (opId) return opId;
    }
    return undefined;
  };
  const deletedCallsByMsg = new Map<number, Set<string>>();
  const legacyMessageTextDeletedByMsg = new Set<number>();
  const reasoningStrippedByMsg = new Set<number>();
  const itemActions: Array<{
    status: ContextEditPreviewItem['status'];
    opId?: string;
    source?: 'manual' | 'preset';
    effectiveText?: string;
    kept?: boolean;
  }> = canonicalMessages.map(() => ({ status: 'unchanged' }));
  const workingContents: unknown[] = canonicalMessages.map((msg) => cloneContent(msg.content));
  const placeholderContribs = new Map<number, number>();
  const modifiedContribs = new Map<number, number>();
  const blockChanged = new Set<number>();
  const blockPlaceholderCounts = new Map<number, Map<string, number>>();
  const addPlaceholder = (i: number, count: number) => {
    if (count > 0) placeholderContribs.set(i, (placeholderContribs.get(i) ?? 0) + count);
  };
  const recordBlockPlaceholder = (i: number, callId: string) => {
    let byCall = blockPlaceholderCounts.get(i);
    if (!byCall) {
      byCall = new Map();
      blockPlaceholderCounts.set(i, byCall);
    }
    byCall.set(callId, (byCall.get(callId) ?? 0) + 1);
  };
  const dropBlockPlaceholder = (i: number, callId: string) => {
    const byCall = blockPlaceholderCounts.get(i);
    const prev = byCall?.get(callId) ?? 0;
    if (prev <= 0) return;
    byCall?.delete(callId);
    const next = Math.max(0, (placeholderContribs.get(i) ?? 0) - prev);
    if (next > 0) placeholderContribs.set(i, next);
    else placeholderContribs.delete(i);
  };
  const addModified = (i: number, count: number) => {
    if (count > 0) modifiedContribs.set(i, (modifiedContribs.get(i) ?? 0) + count);
  };

  // Pass 1: apply presets (if not exempted by a manual `keep` op).
  for (let i = 0; i < canonicalMessages.length; i++) {
    const msg = canonicalMessages[i] as Record<string, unknown>;
    const anchor = anchors[i] as ContextAnchor;
    const key = anchorKey(anchor);
    const manualList = byAnchor.get(key) ?? [];
    if (manualList.some((op) => op.op === 'keep')) {
      for (const op of manualList) if (op.op === 'keep') matchedOpIds.add(op.id);
      itemActions[i] = { status: 'unchanged', kept: true };
      continue;
    }
    const turn = turnOf[i] ?? -1;
    const ageFromLatestTurn = turn < 0 ? 0 : totalTurns - 1 - turn;
    const content = workingContents[i];
    const resultBlockIndexes: number[] = [];
    if (Array.isArray(content)) {
      content.forEach((block, idx) => {
        if (isToolResultBlock(block)) resultBlockIndexes.push(idx);
      });
    }
    const messageOps = anchor.kind === 'tool_result' ? [] : manualList;
    const messageOverridesBlockPreset = messageOps.some(
      (op) =>
        op.op === 'keep' ||
        op.op === 'delete' ||
        op.op === 'placeholder' ||
        op.op === 'replace_text',
    );
    let presetPlaceholders = 0;
    for (const rule of rules) {
      if (rule.kind === 'placeholder_old_tool_outputs') {
        if (resultBlockIndexes.length > 0) {
          if (messageOverridesBlockPreset || ageFromLatestTurn < rule.keepRecentTurns) continue;
          const tpl = rule.placeholderTemplate || settings.edit.toolPlaceholderTemplate;
          for (const idx of resultBlockIndexes) {
            const entry = object((content as unknown[])[idx]);
            const callId = String(entry.tool_use_id);
            const toolName =
              toolNameByCallId.get(callId) ??
              (anchor.kind === 'tool_result' ? anchor.toolName : undefined);
            const blockAnchor: ContextAnchor = {
              kind: 'tool_result',
              callId,
              ...(toolName ? { toolName } : {}),
            };
            if ((byAnchor.get(anchorKey(blockAnchor)) ?? []).length > 0) continue;
            const text = extractVisibleText(entry.content);
            const tokens = approxTokens(text);
            if (tokens < (rule.minTokens ?? 1000)) continue;
            (content as unknown[])[idx] = {
              ...entry,
              content: formatPlaceholderText(tpl, { name: toolName, tokens }),
            };
            recordBlockPlaceholder(i, callId);
            presetPlaceholders++;
          }
        } else if (anchor.kind === 'tool_result' && ageFromLatestTurn >= rule.keepRecentTurns) {
          if (
            manualList.some(
              (op) => op.op === 'delete' || op.op === 'placeholder' || op.op === 'replace_text',
            )
          ) {
            continue;
          }
          const text = extractVisibleText(msg.content);
          const tokens = approxTokens(text);
          if (tokens >= (rule.minTokens ?? 1000)) {
            const tpl = rule.placeholderTemplate || settings.edit.toolPlaceholderTemplate;
            itemActions[i] = {
              status: 'placeholder',
              source: 'preset',
              effectiveText: formatPlaceholderText(tpl, { name: anchor.toolName, tokens }),
            };
            addPlaceholder(i, 1);
          }
        }
      } else if (
        rule.kind === 'strip_old_reasoning' &&
        hasReasoningBlock(msg) &&
        ageFromLatestTurn >= rule.keepRecentTurns
      ) {
        reasoningStrippedByMsg.add(i);
        let removedBlocks = false;
        if (Array.isArray(workingContents[i])) {
          const blocks = workingContents[i] as unknown[];
          const remaining = blocks.filter((block) => {
            const type = object(block).type;
            return type !== 'thinking' && type !== 'redacted_thinking';
          });
          if (remaining.length !== blocks.length) {
            workingContents[i] = remaining;
            blockChanged.add(i);
            removedBlocks = true;
          }
        }
        const emptyAfterStrip =
          !legacyCompositePi &&
          (!isResponsesReasoningMessage(msg) || groupedPiCurrent) &&
          !(options.legacyResponsesPerItem && msg.role === 'assistant') &&
          isEmptyMessageContent(workingContents[i]) &&
          extractToolCallIds(msg).length === 0;
        if (emptyAfterStrip) {
          if (removedBlocks) blockChanged.add(i);
          if (itemActions[i]?.status !== 'deleted') {
            itemActions[i] = {
              status: 'deleted',
              source: 'preset',
              effectiveText: '',
            };
          }
        } else if (itemActions[i]?.status === 'unchanged') {
          itemActions[i] = {
            status: 'reasoning-stripped',
            source: 'preset',
          };
        }
      }
    }
    if (presetPlaceholders > 0) {
      addPlaceholder(i, presetPlaceholders);
      blockChanged.add(i);
      itemActions[i] = {
        status: 'placeholder',
        source: 'preset',
        effectiveText: extractVisibleText(workingContents[i]),
      };
    }
  }

  // Pass 2: manual ops override presets (supporting both whole-message and sub-block ops).
  for (let i = 0; i < canonicalMessages.length; i++) {
    const msg = canonicalMessages[i] as Record<string, unknown>;
    const anchor = anchors[i] as ContextAnchor;
    const calls = extractToolCallIds(msg);
    const manualList = byAnchor.get(anchorKey(anchor)) ?? [];
    const messageAnchorKey = anchorKey(anchor);
    const blockOpsHandledAnchor = new Set<string>();

    // 2a. Block-level ops for tool_result blocks inside content arrays.
    const content = workingContents[i];
    if (Array.isArray(content)) {
      const nextBlocks: unknown[] = [];
      let blocksRemoved = 0;
      let blockPlaceholderAdds = 0;
      let blockModifiedAdds = 0;
      let blockDeleteOpId: string | undefined;
      for (const block of content) {
        if (!isToolResultBlock(block)) {
          nextBlocks.push(block);
          continue;
        }
        const entry = object(block);
        const callId = String(entry.tool_use_id);
        const toolName =
          toolNameByCallId.get(callId) ??
          (anchor.kind === 'tool_result' ? anchor.toolName : undefined);
        const blockAnchor: ContextAnchor = {
          kind: 'tool_result',
          callId,
          ...(toolName ? { toolName } : {}),
        };
        const blockKey = anchorKey(blockAnchor);
        const blockOps = byAnchor.get(blockKey) ?? [];
        if (blockOps.length === 0) {
          nextBlocks.push(block);
          continue;
        }
        if (blockKey === messageAnchorKey) blockOpsHandledAnchor.add(blockKey);
        let removed = false;
        for (const op of blockOps) {
          matchedOpIds.add(op.id);
          if (op.op === 'keep') {
          } else if (op.op === 'delete') {
            recordPairedDelete(callId, op.id);
            removed = true;
            blocksRemoved++;
            blockDeleteOpId = op.id;
          } else if (op.op === 'placeholder') {
            const blockText = extractVisibleText(entry.content);
            const text =
              op.text !== undefined
                ? op.text
                : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                    name: toolName,
                    tokens: approxTokens(blockText),
                  });
            entry.content = text;
            recordBlockPlaceholder(i, callId);
            blockPlaceholderAdds++;
            itemActions[i] = {
              status: 'placeholder',
              opId: op.id,
              source: 'manual',
            };
          } else if (op.op === 'replace_text') {
            entry.content = replaceTextInContent(entry.content, op.text, 'text');
            if (isEmptyMessageContent(entry.content)) {
              recordPairedDelete(callId, op.id);
              removed = true;
              blocksRemoved++;
              blockDeleteOpId = op.id;
            } else {
              blockModifiedAdds++;
              itemActions[i] = {
                status: 'modified',
                opId: op.id,
                source: 'manual',
              };
            }
          }
        }
        if (!removed) nextBlocks.push(entry);
      }
      if (blocksRemoved > 0) {
        if (nextBlocks.length === 0) {
          itemActions[i] = {
            status: 'deleted',
            ...(blockDeleteOpId ? { opId: blockDeleteOpId } : {}),
            source: 'manual',
            effectiveText: '',
          };
          workingContents[i] = nextBlocks;
          blockChanged.add(i);
          continue;
        }
        if (
          !itemActions[i] ||
          itemActions[i]?.status === 'unchanged' ||
          itemActions[i]?.status === 'deleted'
        ) {
          itemActions[i] = {
            status: 'modified',
            ...(blockDeleteOpId ? { opId: blockDeleteOpId } : {}),
            source: 'manual',
          };
        }
        addModified(i, 1);
        workingContents[i] = nextBlocks;
        blockChanged.add(i);
      }
      if (blockPlaceholderAdds > 0 || blockModifiedAdds > 0) {
        addPlaceholder(i, blockPlaceholderAdds);
        addModified(i, blockModifiedAdds);
        blockChanged.add(i);
        if (!itemActions[i] || itemActions[i]?.status === 'unchanged') {
          itemActions[i] = {
            status: blockPlaceholderAdds > 0 ? 'placeholder' : 'modified',
            source: 'manual',
          };
        }
      }
      if (blocksRemoved > 0 || blockPlaceholderAdds > 0 || blockModifiedAdds > 0) {
        const action = itemActions[i];
        if (action && action.status !== 'deleted') {
          action.effectiveText = extractVisibleText(workingContents[i]);
        }
      }
    }

    // 2b. Message-level ops (skip when anchor already resolved as a tool_result block op).
    const messageManualList = blockOpsHandledAnchor.has(messageAnchorKey) ? [] : manualList;
    for (const op of messageManualList) {
      matchedOpIds.add(op.id);
      if (op.op === 'placeholder' && isResponsesUnknownInputMessage(msg)) continue;
      if (op.op === 'keep') {
        reasoningStrippedByMsg.delete(i);
        itemActions[i] = { status: 'unchanged', opId: op.id, source: 'manual', kept: true };
      } else if (op.op === 'delete') {
        if (
          options.legacyResponsesPerItem &&
          msg.role === 'assistant' &&
          anchor.kind === 'tool_call'
        ) {
          recordPairedDelete(anchor.callId, op.id);
          let set = deletedCallsByMsg.get(i);
          if (!set) {
            set = new Set();
            deletedCallsByMsg.set(i, set);
          }
          set.add(anchor.callId);
          continue;
        }
        if (options.legacyResponsesPerItem && msg.role === 'assistant') {
          const visibleText = extractVisibleText(msg.content);
          const keepsReasoning =
            extractReasoningText(msg).trim().length > 0 && !reasoningStrippedByMsg.has(i);
          if (visibleText.trim().length > 0 && (keepsReasoning || calls.length > 0)) {
            // Legacy per-item Responses forwards assistant text as its own wire message item.
            // Deleting that message anchor clears text only; reasoning and tool calls remain.
            workingContents[i] = Array.isArray(workingContents[i]) ? [] : '';
            blockChanged.add(i);
            legacyMessageTextDeletedByMsg.add(i);
            itemActions[i] = {
              status: 'modified',
              opId: op.id,
              source: 'manual',
              effectiveText: '',
            };
            continue;
          }
        }
        itemActions[i] = { status: 'deleted', opId: op.id, source: 'manual', effectiveText: '' };
        if (!(options.legacyResponsesPerItem && msg.role === 'assistant')) {
          if (anchor.kind === 'tool_result') recordPairedDelete(anchor.callId, op.id);
          for (const callId of toolResultBlockIds(msg.content)) recordPairedDelete(callId, op.id);
          for (const callId of toolResultBlockIds(workingContents[i]))
            recordPairedDelete(callId, op.id);
          for (const call of calls) recordPairedDelete(call.id, op.id);
        }
      } else if (op.op === 'placeholder') {
        const contentNow = workingContents[i];
        if (hasToolResultContent(contentNow)) {
          const res = placeholderToolResultBlocks(
            contentNow as readonly unknown[],
            op.text,
            settings.edit.toolPlaceholderTemplate,
            toolNameByCallId,
          );
          workingContents[i] = res.content;
          addPlaceholder(i, res.placeholderCount);
          blockChanged.add(i);
          itemActions[i] = {
            status: 'placeholder',
            opId: op.id,
            source: 'manual',
            effectiveText: extractVisibleText(workingContents[i]),
          };
        } else {
          const origText = extractVisibleText(msg.content);
          const tokens = approxTokens(origText);
          const text =
            op.text !== undefined
              ? op.text
              : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                  name: anchor.kind === 'tool_result' ? anchor.toolName : undefined,
                  tokens,
                });
          workingContents[i] = replaceTextInContent(contentNow, text, 'text');
          addPlaceholder(i, 1);
          blockChanged.add(i);
          itemActions[i] = {
            status: 'placeholder',
            opId: op.id,
            source: 'manual',
            effectiveText: extractVisibleText(workingContents[i]),
          };
        }
      } else if (op.op === 'replace_text') {
        const systemLike =
          anchor.kind === 'system' || msg.role === 'system' || msg.role === 'developer';
        if (isResponsesUnknownInputMessage(msg)) continue;
        workingContents[i] = systemLike
          ? replaceSystemContent(workingContents[i], op.text, op.partIndex)
          : replaceTextInContent(workingContents[i], op.text, 'text');
        blockChanged.add(i);
        if (
          isEmptyMessageContent(workingContents[i]) ||
          (piCurrentBaseline && hasOnlyReasoningBlocks(workingContents[i]))
        ) {
          const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
          const keepsReasoning =
            options.legacyResponsesPerItem &&
            msg.role === 'assistant' &&
            extractReasoningText(msg).trim().length > 0 &&
            !reasoningStrippedByMsg.has(i);
          if (
            options.legacyResponsesPerItem &&
            msg.role === 'assistant' &&
            (keepsReasoning || hasToolCalls)
          ) {
            // Clearing assistant visible text in per-item Responses deletes only the message item;
            // surviving reasoning and function_call wire items stay intact.
            legacyMessageTextDeletedByMsg.add(i);
            itemActions[i] = {
              status: 'modified',
              opId: op.id,
              source: 'manual',
              effectiveText: '',
            };
          } else if (hasToolCalls) {
            addModified(i, 1);
            itemActions[i] = {
              status: 'modified',
              opId: op.id,
              source: 'manual',
              effectiveText: '',
            };
          } else {
            itemActions[i] = {
              status: 'deleted',
              opId: op.id,
              source: 'manual',
              effectiveText: '',
            };
            if (anchor.kind === 'tool_result') recordPairedDelete(anchor.callId, op.id);
            for (const callId of toolResultBlockIds(msg.content)) recordPairedDelete(callId, op.id);
            for (const callId of toolResultBlockIds(workingContents[i]))
              recordPairedDelete(callId, op.id);
            for (const call of calls) recordPairedDelete(call.id, op.id);
          }
        } else {
          addModified(i, 1);
          itemActions[i] = {
            status: 'modified',
            opId: op.id,
            source: 'manual',
            effectiveText: extractVisibleText(workingContents[i]),
          };
        }
      } else if (op.op === 'strip_reasoning') {
        const perItemSkipsReasoning =
          options.legacyResponsesPerItem &&
          msg.role === 'assistant' &&
          (extractVisibleText(msg.content).trim().length > 0 || calls.length > 0);
        if (hasReasoningBlock(msg) && !perItemSkipsReasoning) {
          reasoningStrippedByMsg.add(i);
          let removedBlocks = false;
          if (Array.isArray(workingContents[i])) {
            const blocks = workingContents[i] as unknown[];
            const remaining = blocks.filter((block) => {
              const type = object(block).type;
              return type !== 'thinking' && type !== 'redacted_thinking';
            });
            if (remaining.length !== blocks.length) {
              workingContents[i] = remaining;
              blockChanged.add(i);
              removedBlocks = true;
            }
          }
          const emptyAfterStrip =
            !legacyCompositePi &&
            (!isResponsesReasoningMessage(msg) || groupedPiCurrent) &&
            !(options.legacyResponsesPerItem && msg.role === 'assistant') &&
            isEmptyMessageContent(workingContents[i]) &&
            calls.length === 0;
          if (emptyAfterStrip) {
            if (removedBlocks) blockChanged.add(i);
            if (itemActions[i]?.status !== 'deleted') {
              itemActions[i] = {
                status: 'deleted',
                opId: op.id,
                source: 'manual',
                effectiveText: '',
              };
              if (anchor.kind === 'tool_result') recordPairedDelete(anchor.callId, op.id);
              for (const callId of toolResultBlockIds(msg.content))
                recordPairedDelete(callId, op.id);
              for (const callId of toolResultBlockIds(workingContents[i]))
                recordPairedDelete(callId, op.id);
              for (const call of calls) recordPairedDelete(call.id, op.id);
            }
          } else if (itemActions[i]?.status === 'unchanged') {
            itemActions[i] = { status: 'reasoning-stripped', opId: op.id, source: 'manual' };
          }
        }
      }
    }
    // Check sub-block tool_call deletions. New drafts use the explicit :block scope so a
    // single parallel call can be deleted; legacy unscoped ops still apply when they do not
    // collide with the whole-message anchor.
    if (itemActions[i]?.status !== 'deleted' && calls.length > 0) {
      for (const call of calls) {
        const callKeys = [`tool_call:${call.id}:block`];
        const legacyKey = `tool_call:${call.id}`;
        if (legacyKey !== anchorKey(anchor)) callKeys.push(legacyKey);
        for (const key of callKeys) {
          for (const op of byAnchor.get(key) ?? []) {
            if (op.op === 'delete') {
              matchedOpIds.add(op.id);
              recordPairedDelete(call.id, op.id);
              let set = deletedCallsByMsg.get(i);
              if (!set) {
                set = new Set();
                deletedCallsByMsg.set(i, set);
              }
              set.add(call.id);
            }
          }
        }
      }
    }
  }

  // Pass 3: propagate paired tool_call <-> tool_result deletions for preview accuracy.
  if (pairedDeleteCallIds.size > 0) {
    for (let i = 0; i < canonicalMessages.length; i++) {
      const act = itemActions[i];
      if (!act || act.status === 'deleted') continue;
      const msg = canonicalMessages[i] as Record<string, unknown>;
      const anchor = anchors[i] as ContextAnchor;
      const content = workingContents[i];
      let cleanupModified = false;
      if (Array.isArray(content)) {
        const removedCallIds: string[] = [];
        const remaining = content.filter((block) => {
          if (!isToolResultBlock(block)) return true;
          const callId = String(object(block).tool_use_id);
          if (pairedDeleteCallIds.has(callId)) {
            removedCallIds.push(callId);
            return false;
          }
          return true;
        });
        if (remaining.length !== content.length) {
          for (const callId of removedCallIds) dropBlockPlaceholder(i, callId);
          workingContents[i] = remaining;
          blockChanged.add(i);
          if (remaining.length === 0) {
            const opId = opIdForPairedDelete(removedCallIds);
            itemActions[i] = {
              status: 'paired-deleted',
              ...(opId ? { opId } : {}),
              source: 'manual',
              effectiveText: '',
            };
            continue;
          }
          cleanupModified = true;
          if (
            act.status === 'unchanged' ||
            act.status === 'reasoning-stripped' ||
            (act.status === 'placeholder' && (placeholderContribs.get(i) ?? 0) === 0)
          ) {
            itemActions[i] = {
              status: 'modified',
              ...(act.opId ? { opId: act.opId } : {}),
              source: act.source ?? 'manual',
              effectiveText: extractVisibleText(remaining),
            };
          } else {
            act.effectiveText = extractVisibleText(remaining);
          }
        } else if (anchor.kind === 'tool_result' && pairedDeleteCallIds.has(anchor.callId)) {
          const opId = opIdForPairedDelete([anchor.callId]);
          itemActions[i] = {
            status: 'paired-deleted',
            ...(opId ? { opId } : {}),
            source: 'manual',
            effectiveText: '',
          };
          continue;
        }
      } else if (anchor.kind === 'tool_result' && pairedDeleteCallIds.has(anchor.callId)) {
        const opId = opIdForPairedDelete([anchor.callId]);
        itemActions[i] = {
          status: 'paired-deleted',
          ...(opId ? { opId } : {}),
          source: 'manual',
          effectiveText: '',
        };
        continue;
      }
      const calls = extractToolCallIds(msg);
      const droppedHere = calls.filter((c) => pairedDeleteCallIds.has(c.id));
      if (droppedHere.length > 0) {
        let set = deletedCallsByMsg.get(i);
        if (!set) {
          set = new Set();
          deletedCallsByMsg.set(i, set);
        }
        for (const c of droppedHere) set.add(c.id);
        const effectiveTextNow = blockChanged.has(i)
          ? extractVisibleText(workingContents[i])
          : extractVisibleText(msg.content);
        const keepsReasoning =
          options.legacyResponsesPerItem &&
          msg.role === 'assistant' &&
          !reasoningStrippedByMsg.has(i) &&
          extractReasoningText(msg).trim().length > 0;
        if (droppedHere.length === calls.length && !effectiveTextNow.trim() && !keepsReasoning) {
          const opId = opIdForPairedDelete(droppedHere.map((c) => c.id));
          itemActions[i] = {
            status: 'paired-deleted',
            ...(opId ? { opId } : {}),
            source: 'manual',
            effectiveText: '',
          };
          continue;
        }
        cleanupModified = true;
      }
      if (cleanupModified && !(options.legacyResponsesPerItem && msg.role === 'assistant')) {
        addModified(i, 1);
      }
    }
  }

  let totalOriginalTokens = 0;
  let totalEffectiveTokens = 0;
  let earliestChangedIndex: number | null = null;
  let deletedCount = 0;
  let modifiedCount = 0;
  let placeholderCount = 0;
  let strippedReasoningCount = 0;

  const items: ContextEditPreviewItem[] = canonicalMessages.map((msg, i) => {
    const anchor = anchors[i] as ContextAnchor;
    const act = itemActions[i] ?? { status: 'unchanged' as const };
    const origText = extractVisibleText(msg.content);
    const reasoningText = extractReasoningText(msg);
    const calls = extractToolCallIds(msg);
    const pairedCallIds = [
      ...new Set([...calls.map((c) => c.id), ...toolResultBlockIds(msg.content)]),
    ];
    const deletedCallsSet = deletedCallsByMsg.get(i);
    const deletedCallIds = deletedCallsSet ? [...deletedCallsSet] : [];
    const strippedReasoning = reasoningStrippedByMsg.has(i);
    const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const callTokens = calls.length
      ? approxTokens(JSON.stringify(rawToolCalls.length ? rawToolCalls : calls))
      : 0;
    const remainingCallTokens =
      deletedCallIds.length === 0
        ? callTokens
        : deletedCallIds.length >= calls.length
          ? 0
          : approxTokens(
              JSON.stringify(
                rawToolCalls.length
                  ? rawToolCalls.filter((c) => !deletedCallsSet?.has(String(object(c).id ?? '')))
                  : calls.filter((c) => !deletedCallsSet?.has(c.id)),
              ),
            );
    const textTokens = approxTokens(origText);
    const reasoningTokens = approxTokens(reasoningText);
    const originalTokens = textTokens + reasoningTokens + callTokens;
    const placeholderContrib = placeholderContribs.get(i) ?? 0;
    const modifiedContrib = modifiedContribs.get(i) ?? 0;
    const workingChanged = blockChanged.has(i);
    const computedEffectiveText = workingChanged
      ? extractVisibleText(workingContents[i])
      : origText;
    let effectiveText = origText;
    let effectiveTokens = originalTokens;
    let effectiveStatus = act.status;

    if (act.status === 'deleted' || act.status === 'paired-deleted') {
      effectiveText = '';
      effectiveTokens = 0;
      if (options.legacyResponsesPerItem && msg.role === 'assistant') {
        if (act.status === 'paired-deleted' && calls.length > 0) {
          deletedCount += calls.length + (legacyMessageTextDeletedByMsg.has(i) ? 1 : 0);
        } else {
          deletedCount++;
          if (act.status === 'deleted' && calls.length > 0) {
            deletedCount += calls.filter((call) => pairedDeleteCallIds.has(call.id)).length;
          }
        }
        if (strippedReasoning) strippedReasoningCount++;
      } else {
        deletedCount++;
      }
    } else {
      effectiveText = workingChanged
        ? computedEffectiveText
        : (act.effectiveText ?? computedEffectiveText);
      const hasVisibleChange =
        act.status === 'placeholder' ||
        act.status === 'modified' ||
        act.status === 'reasoning-stripped' ||
        strippedReasoning ||
        deletedCallIds.length > 0 ||
        workingChanged ||
        placeholderContrib > 0 ||
        modifiedContrib > 0;
      if (hasVisibleChange) {
        effectiveTokens =
          approxTokens(effectiveText) +
          (strippedReasoning ? 0 : reasoningTokens) +
          remainingCallTokens;
      }
      placeholderCount += placeholderContrib;
      if (legacyMessageTextDeletedByMsg.has(i)) deletedCount++;
      const legacyAssistantCallDeletes =
        options.legacyResponsesPerItem && msg.role === 'assistant' && deletedCallIds.length > 0;
      if (legacyAssistantCallDeletes) deletedCount += deletedCallIds.length;
      modifiedCount += modifiedContrib;
      if (strippedReasoning) strippedReasoningCount++;
      if (
        effectiveStatus === 'unchanged' &&
        (deletedCallIds.length > 0 || workingChanged || modifiedContrib > 0)
      ) {
        effectiveStatus = 'modified';
      }
      if (effectiveStatus === 'unchanged' && placeholderContrib > 0) {
        effectiveStatus = 'placeholder';
      }
      if (effectiveStatus === 'unchanged' && strippedReasoning) {
        effectiveStatus = 'reasoning-stripped';
      }
    }
    const textCleared =
      effectiveStatus === 'modified' && origText.trim().length > 0 && !effectiveText.trim();

    if (effectiveStatus !== 'unchanged' && earliestChangedIndex === null) {
      earliestChangedIndex = i;
    }
    totalOriginalTokens += originalTokens;
    totalEffectiveTokens += effectiveTokens;

    return {
      index: i,
      anchor,
      role: String(msg.role ?? 'assistant'),
      ...(anchor.kind === 'tool_result' || anchor.kind === 'tool_call'
        ? { callId: anchor.callId, ...(anchor.toolName ? { toolName: anchor.toolName } : {}) }
        : {}),
      hasReasoning: hasReasoningBlock(msg),
      hasToolCalls: calls.length > 0,
      isToolResult: anchor.kind === 'tool_result',
      originalText: origText,
      effectiveText,
      ...(blockChanged.has(i) &&
      effectiveStatus !== 'deleted' &&
      effectiveStatus !== 'paired-deleted'
        ? { effectiveContent: workingContents[i] }
        : {}),
      originalTokens,
      effectiveTokens,
      status: effectiveStatus,
      ...(act.opId ? { opId: act.opId } : {}),
      ...(act.source ? { source: act.source } : {}),
      ...(pairedCallIds.length ? { pairedWithCallIds: pairedCallIds } : {}),
      ...(strippedReasoning ? { reasoningStripped: true } : {}),
      ...(deletedCallIds.length ? { deletedCallIds } : {}),
      ...(textCleared ? { textCleared: true } : {}),
    };
  });

  let insertedTotalTokens = 0;
  let insertedInvalidatedTokens = 0;
  let earliestInsertChange: number | null = null;
  for (let i = 0; i < anchors.length; i++) {
    const anchor = anchors[i] as ContextAnchor;
    // System-anchored inserts are not consumed by any protocol rewriter.
    if (anchor.kind === 'system') continue;
    const messageKey = anchorKey(anchor);
    const afterLists: Extract<ContextEditOp, { op: 'insert_after' }>[] = [];
    const afterList = inserts.get(messageKey);
    if (afterList) afterLists.push(...afterList);
    const content = (canonicalMessages[i] as Record<string, unknown>).content;
    if (Array.isArray(content)) {
      for (const block of content) {
        const entry = object(block);
        if (
          entry.type !== 'tool_result' ||
          typeof entry.tool_use_id !== 'string' ||
          !entry.tool_use_id
        )
          continue;
        const blockKey = `tool_result:${entry.tool_use_id}`;
        if (blockKey === messageKey) continue;
        const blockInserts = inserts.get(blockKey);
        if (blockInserts) afterLists.push(...blockInserts);
      }
    }
    if (afterLists.length === 0) continue;
    let target = i;
    const current = canonicalMessages[i] as Record<string, unknown>;
    if (extractToolCallIds(current).length > 0 || isToolResultOnlyMessage(current)) {
      while (
        target + 1 < canonicalMessages.length &&
        isToolResultOnlyMessage(canonicalMessages[target + 1] as Record<string, unknown>)
      ) {
        target++;
      }
    }
    for (const ins of afterLists) {
      matchedOpIds.add(ins.id);
      const tok = approxTokens(ins.text);
      insertedTotalTokens += tok;
      const breakIndex = target + 1;
      if (breakIndex < anchors.length) {
        insertedInvalidatedTokens += tok;
      }
      if (earliestInsertChange === null || breakIndex < earliestInsertChange) {
        earliestInsertChange = breakIndex;
      }
    }
  }
  for (const ins of inserts.get('tail') ?? []) {
    matchedOpIds.add(ins.id);
    insertedTotalTokens += approxTokens(ins.text);
    if (earliestInsertChange === null || anchors.length < earliestInsertChange) {
      earliestInsertChange = anchors.length;
    }
  }
  totalEffectiveTokens += insertedTotalTokens;
  if (
    earliestInsertChange !== null &&
    (earliestChangedIndex === null || earliestInsertChange < earliestChangedIndex)
  ) {
    earliestChangedIndex = earliestInsertChange;
  }

  const cacheImpact = computeCacheImpact({
    items,
    totalOriginalTokens,
    totalEffectiveTokens,
    earliestChangedIndex,
    insertedInvalidatedTokens,
    insertedTotalTokens,
    modelCandidates: options.modelCandidates,
    timestamp: options.timestamp,
  });

  const unmatchedOps = plan.ops.filter((op) => !matchedOpIds.has(op.id)).length;
  const changedCount = deletedCount + modifiedCount + placeholderCount + strippedReasoningCount;

  return {
    baselineSource: options.baselineSource,
    ...(options.baselineRecordId ? { baselineRecordId: options.baselineRecordId } : {}),
    totalOriginalTokens,
    totalEffectiveTokens,
    tokenDelta: totalEffectiveTokens - totalOriginalTokens,
    earliestChangedIndex,
    changedCount,
    deletedCount,
    modifiedCount,
    placeholderCount,
    strippedReasoningCount,
    unmatchedOps,
    cacheImpact,
    items,
  };
}

const DEFAULT_ASSUMED_CACHE_RATIO = 10;

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/**
 * Estimate prompt-cache invalidation penalty on the next request and how many subsequent requests
 * are needed for per-turn token savings to earn back that penalty.
 */
export function computeCacheImpact(input: {
  items: readonly ContextEditPreviewItem[];
  totalOriginalTokens: number;
  totalEffectiveTokens: number;
  earliestChangedIndex: number | null;
  insertedInvalidatedTokens?: number;
  insertedTotalTokens?: number;
  modelCandidates?: readonly (string | null | undefined)[] | undefined;
  timestamp?: string | undefined;
}): ContextCacheImpact {
  const {
    items,
    totalOriginalTokens,
    totalEffectiveTokens,
    earliestChangedIndex,
    insertedInvalidatedTokens = 0,
    insertedTotalTokens = 0,
    modelCandidates,
    timestamp = new Date().toISOString(),
  } = input;

  let resolved: ReturnType<typeof resolveEffectiveRates> = null;
  let fallbackModel: string | null = null;
  if (modelCandidates) {
    const seenModels = new Set<string>();
    for (const raw of modelCandidates) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || seenModels.has(trimmed)) continue;
      seenModels.add(trimmed);
      if (!fallbackModel) fallbackModel = trimmed;
      const candidate = resolveEffectiveRates(trimmed, timestamp, totalOriginalTokens);
      if (candidate) {
        resolved = candidate;
        break;
      }
    }
  }

  const pricingSource: 'model' | 'assumed' = resolved ? 'model' : 'assumed';
  const model = resolved ? resolved.model : fallbackModel;
  const provider = resolved ? resolved.provider : null;
  const period = resolved ? resolved.period : null;

  const modelInputRate = resolved ? resolved.rates.input : null;
  const modelCacheReadRate = resolved ? resolved.rates.cacheRead : null;
  const modelCacheWriteRate = resolved ? resolved.rates.cacheWrite : null;
  const modelRebuildRate =
    resolved && modelInputRate !== null && modelCacheWriteRate !== null
      ? modelCacheWriteRate > 0
        ? modelCacheWriteRate
        : modelInputRate
      : null;
  const modelSupportsCache =
    modelCacheReadRate !== null &&
    modelRebuildRate !== null &&
    modelCacheReadRate > 0 &&
    modelCacheReadRate < modelRebuildRate;

  const rates =
    resolved &&
    modelInputRate !== null &&
    modelCacheReadRate !== null &&
    modelCacheWriteRate !== null &&
    modelRebuildRate !== null
      ? {
          input: modelInputRate,
          cacheRead: modelCacheReadRate,
          cacheWrite: modelCacheWriteRate,
          rebuild: modelRebuildRate,
        }
      : null;

  const ratio =
    pricingSource === 'model'
      ? modelSupportsCache && modelRebuildRate !== null && modelCacheReadRate !== null
        ? modelRebuildRate / modelCacheReadRate
        : 1
      : DEFAULT_ASSUMED_CACHE_RATIO;

  const hasAnyChange = earliestChangedIndex !== null || insertedTotalTokens > 0;
  if (!hasAnyChange) {
    return {
      status: 'no-change',
      preservedPrefixTokens: totalOriginalTokens,
      invalidatedTokens: 0,
      savedTokensPerTurn: 0,
      pricingSource,
      model,
      provider,
      period,
      rates,
      rebuildToReadRatio: ratio,
      cacheMissPenaltyUsd: pricingSource === 'model' ? 0 : null,
      nextTurnNetExtraUsd: pricingSource === 'model' ? 0 : null,
      savingPerTurnUsd: pricingSource === 'model' ? 0 : null,
      nextTurnExtraCacheReadEqTokens: 0,
      breakEvenTurns: null,
    };
  }

  const savedTokensPerTurn = totalOriginalTokens - totalEffectiveTokens;
  let preservedPrefixTokens = 0;
  let invalidatedTokens = 0;

  if (earliestChangedIndex === null) {
    preservedPrefixTokens = totalOriginalTokens;
    invalidatedTokens = 0;
  } else {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      if (i < earliestChangedIndex) {
        preservedPrefixTokens += item.originalTokens;
      } else if (i === earliestChangedIndex) {
        let samePrefixTok = 0;
        if (
          item.status === 'modified' &&
          !item.reasoningStripped &&
          !(item.deletedCallIds && item.deletedCallIds.length > 0)
        ) {
          const prefixLen = commonPrefixLength(item.originalText, item.effectiveText);
          if (prefixLen > 0) {
            samePrefixTok = Math.min(
              item.originalTokens,
              item.effectiveTokens,
              approxTokens(item.originalText.slice(0, prefixLen)),
            );
          }
        }
        preservedPrefixTokens += samePrefixTok;
        invalidatedTokens += Math.max(0, item.effectiveTokens - samePrefixTok);
      } else {
        invalidatedTokens += item.effectiveTokens;
      }
    }
    invalidatedTokens += insertedInvalidatedTokens;
  }

  // Known model without prompt caching discount: every token bills full input rate each turn.
  if (pricingSource === 'model' && !modelSupportsCache && modelInputRate !== null) {
    const savingPerTurnUsd = (savedTokensPerTurn * modelInputRate) / 1_000_000;
    return {
      status: savedTokensPerTurn > 0 ? 'no-cache-loss' : 'never',
      preservedPrefixTokens: totalOriginalTokens,
      invalidatedTokens: 0,
      savedTokensPerTurn,
      pricingSource,
      model,
      provider,
      period,
      rates,
      rebuildToReadRatio: 1,
      cacheMissPenaltyUsd: 0,
      nextTurnNetExtraUsd: -savingPerTurnUsd,
      savingPerTurnUsd,
      nextTurnExtraCacheReadEqTokens: -savedTokensPerTurn,
      breakEvenTurns: savedTokensPerTurn > 0 ? 0 : null,
    };
  }

  const cacheMissPenaltyUsd =
    rates !== null ? (invalidatedTokens * (rates.rebuild - rates.cacheRead)) / 1_000_000 : null;
  const savingPerTurnUsd =
    rates !== null ? (savedTokensPerTurn * rates.cacheRead) / 1_000_000 : null;
  const nextTurnNetExtraUsd =
    cacheMissPenaltyUsd !== null && savingPerTurnUsd !== null
      ? cacheMissPenaltyUsd - savingPerTurnUsd
      : null;
  const extraReadEqExact = invalidatedTokens * (ratio - 1) - savedTokensPerTurn;
  const nextTurnExtraCacheReadEqTokens = Math.round(extraReadEqExact);

  let status: CachePaybackStatus;
  let breakEvenTurns: number | null;
  if (savedTokensPerTurn <= 0) {
    status = 'never';
    breakEvenTurns = null;
  } else if (invalidatedTokens === 0) {
    status = 'no-cache-loss';
    breakEvenTurns = 0;
  } else if (extraReadEqExact <= 1e-9) {
    status = 'instant-gain';
    breakEvenTurns = 1;
  } else {
    status = 'payback';
    const exactTurns = (invalidatedTokens * (ratio - 1)) / savedTokensPerTurn;
    breakEvenTurns = Math.max(2, Math.ceil(exactTurns - 1e-9));
  }

  return {
    status,
    preservedPrefixTokens,
    invalidatedTokens,
    savedTokensPerTurn,
    pricingSource,
    model,
    provider,
    period,
    rates,
    rebuildToReadRatio: ratio,
    cacheMissPenaltyUsd,
    nextTurnNetExtraUsd,
    savingPerTurnUsd,
    nextTurnExtraCacheReadEqTokens,
    breakEvenTurns,
  };
}

/**
 * Rewrite an outgoing OpenAI Chat Completions, Anthropic Messages, or OpenAI Responses request
 * according to the session's active ContextEditPlan and presets. Never mutates `payload`.
 */
export function rewriteRequestPayload(
  payload: Record<string, unknown>,
  plan: ContextEditPlan,
  options: {
    appliedRevision: number;
    settings?: LoomSettings;
    presets?: readonly ContextPreset[];
    baselineSource?: ContextBaseline;
  },
): ContextRewriteResult {
  const settings = options.settings ?? defaultLoomSettings();
  const presets = options.presets ?? builtinContextPresets();
  const protocol = detectProtocol(payload);
  const baselineSource = resolveEditBaselineSource(plan, options.baselineSource);
  const rules = resolveActiveRules(plan, presets);
  const baseSummary: AppliedContextEditSummary = {
    appliedRevision: options.appliedRevision,
    protocol,
    changed: false,
    matchedOps: 0,
    unmatchedOps: 0,
    deletedCount: 0,
    modifiedCount: 0,
    placeholderCount: 0,
    strippedReasoningCount: 0,
    insertedCount: 0,
    earliestChangedIndex: null,
    presetIds: [...plan.presetIds],
  };

  if (plan.ops.length === 0 && rules.length === 0) {
    return { payload, changed: false, summary: baseSummary };
  }
  if (protocol === 'unsupported') {
    return {
      payload,
      changed: false,
      summary: { ...baseSummary, skippedReason: 'Unsupported request protocol' },
    };
  }
  if (
    protocol === 'openai-responses' &&
    typeof payload.previous_response_id === 'string' &&
    payload.previous_response_id
  ) {
    return {
      payload,
      changed: false,
      summary: {
        ...baseSummary,
        skippedReason:
          'Stateful Responses request with previous_response_id cannot rewrite server history',
      },
    };
  }
  if (protocol === 'openai-chat') {
    return rewriteOpenAiChat(payload, plan, rules, settings, baseSummary);
  }
  if (protocol === 'anthropic') {
    return rewriteAnthropic(payload, plan, rules, settings, baseSummary, baselineSource);
  }
  return rewriteOpenAiResponses(payload, plan, rules, settings, baseSummary, baselineSource);
}

function rewriteOpenAiChat(
  payload: Record<string, unknown>,
  plan: ContextEditPlan,
  rules: readonly ContextPresetRule[],
  settings: LoomSettings,
  base: AppliedContextEditSummary,
): ContextRewriteResult {
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
  const messages = rawMessages.map((m) => ({ ...object(m) }));
  const { byAnchor, inserts } = indexManualOps(plan.ops);

  const toolNameByCallId = new Map<string, string>();
  for (const msg of messages) {
    for (const call of extractToolCallIds(msg)) {
      if (call.name) toolNameByCallId.set(call.id, call.name);
    }
  }

  const seen = new Map<string, number>();
  let leadingSystem = true;
  let systemAnchorUsed = false;
  const anchors: ContextAnchor[] = [];
  const roles: string[] = [];
  for (const msg of messages) {
    const role = String(msg.role ?? 'assistant');
    const isSystemRole = role === 'system' || role === 'developer';
    const isLeadingSystem = leadingSystem && isSystemRole && !systemAnchorUsed;
    if (isLeadingSystem) systemAnchorUsed = true;
    if (leadingSystem && !isSystemRole) leadingSystem = false;
    roles.push(role);
    anchors.push(canonicalMessageAnchor(msg, isLeadingSystem, seen, toolNameByCallId));
  }
  const { turnOf, totalTurns } = computeTurnNumbers(roles);

  const matchedOpIds = new Set<string>();
  const deletedIndices = new Set<number>();
  const dropCallIds = new Set<string>();
  let earliestChangedIndex: number | null = null;
  let insertedCount = 0;
  const messagePlaceholder = new Map<number, number>();
  const messageModified = new Map<number, number>();
  const messageStripped = new Map<number, number>();
  const addPlaceholder = (i: number, count: number) => {
    if (count > 0) messagePlaceholder.set(i, (messagePlaceholder.get(i) ?? 0) + count);
  };
  const addModified = (i: number, count: number) => {
    if (count > 0) messageModified.set(i, (messageModified.get(i) ?? 0) + count);
  };
  const addStripped = (i: number, count: number) => {
    if (count > 0) messageStripped.set(i, (messageStripped.get(i) ?? 0) + count);
  };
  const markChange = (index: number) => {
    if (earliestChangedIndex === null || index < earliestChangedIndex) earliestChangedIndex = index;
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as Record<string, unknown>;
    const anchor = anchors[i] as ContextAnchor;
    const manualList = byAnchor.get(anchorKey(anchor)) ?? [];
    const kept = manualList.some((op) => op.op === 'keep');
    if (kept) {
      for (const op of manualList) if (op.op === 'keep') matchedOpIds.add(op.id);
    }
    let systemContentEdited = false;

    // Presets first (unless manually exempted or overridden).
    if (!kept && rules.length > 0) {
      const turn = turnOf[i] ?? -1;
      const age = turn < 0 ? 0 : totalTurns - 1 - turn;
      for (const rule of rules) {
        if (
          rule.kind === 'placeholder_old_tool_outputs' &&
          anchor.kind === 'tool_result' &&
          age >= rule.keepRecentTurns &&
          !manualList.some(
            (op) => op.op === 'delete' || op.op === 'placeholder' || op.op === 'replace_text',
          )
        ) {
          const text = extractVisibleText(msg.content);
          const tokens = approxTokens(text);
          if (tokens >= (rule.minTokens ?? 1000)) {
            const tpl = rule.placeholderTemplate || settings.edit.toolPlaceholderTemplate;
            msg.content = formatPlaceholderText(tpl, { name: anchor.toolName, tokens });
            addPlaceholder(i, 1);
            markChange(i);
          }
        } else if (
          rule.kind === 'strip_old_reasoning' &&
          hasReasoningBlock(msg) &&
          age >= rule.keepRecentTurns &&
          !manualList.some((op) => op.op === 'delete' || op.op === 'strip_reasoning')
        ) {
          delete msg.reasoning;
          delete msg.reasoning_content;
          delete msg.reasoning_text;
          delete msg.reasoning_details;
          addStripped(i, 1);
          if (isEmptyMessageContent(msg.content) && extractToolCallIds(msg).length === 0) {
            deletedIndices.add(i);
            if (anchor.kind === 'tool_result') dropCallIds.add(anchor.callId);
          }
          markChange(i);
        }
      }
    }

    // Manual ops.
    for (const op of manualList) {
      matchedOpIds.add(op.id);
      if (op.op === 'keep') continue;
      if (op.op === 'delete') {
        deletedIndices.add(i);
        if (anchor.kind === 'tool_result') dropCallIds.add(anchor.callId);
        for (const call of extractToolCallIds(msg)) dropCallIds.add(call.id);
        markChange(i);
      } else if (op.op === 'placeholder') {
        const replaced = placeholderMessageContent(
          msg.content,
          op.text,
          settings.edit.toolPlaceholderTemplate,
          toolNameByCallId,
          anchor.kind === 'tool_result' ? anchor.toolName : undefined,
          'text',
        );
        msg.content = replaced.content;
        deletedIndices.delete(i);
        addPlaceholder(i, replaced.placeholderCount);
        markChange(i);
      } else if (op.op === 'replace_text') {
        const priorResultCallIds = toolResultBlockIds(msg.content);
        const systemLike =
          anchor.kind === 'system' || msg.role === 'system' || msg.role === 'developer';
        msg.content = systemLike
          ? replaceSystemContent(msg.content, op.text, op.partIndex)
          : replaceTextInContent(msg.content, op.text, 'text');
        if (systemLike) systemContentEdited = true;
        if (isEmptyMessageContent(msg.content)) {
          const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
          if (hasToolCalls) {
            addModified(i, 1);
            markChange(i);
          } else {
            deletedIndices.add(i);
            if (anchor.kind === 'tool_result') dropCallIds.add(anchor.callId);
            for (const callId of priorResultCallIds) dropCallIds.add(callId);
            for (const call of extractToolCallIds(msg)) dropCallIds.add(call.id);
            markChange(i);
          }
        } else {
          deletedIndices.delete(i);
          addModified(i, 1);
          markChange(i);
        }
      } else if (op.op === 'strip_reasoning') {
        if (hasReasoningBlock(msg)) {
          delete msg.reasoning;
          delete msg.reasoning_content;
          delete msg.reasoning_text;
          delete msg.reasoning_details;
          addStripped(i, 1);
          if (isEmptyMessageContent(msg.content) && extractToolCallIds(msg).length === 0) {
            deletedIndices.add(i);
            if (anchor.kind === 'tool_result') dropCallIds.add(anchor.callId);
          }
          markChange(i);
        }
      }
    }
    if (systemContentEdited && Array.isArray(msg.content)) {
      msg.content = compactSystemContent(msg.content);
    }
    // Sub-block tool_call deletions on assistant messages that also have text.
    if (!deletedIndices.has(i)) {
      for (const call of extractToolCallIds(msg)) {
        const callKeys = [`tool_call:${call.id}:block`];
        const legacyKey = `tool_call:${call.id}`;
        if (legacyKey !== anchorKey(anchor)) callKeys.push(legacyKey);
        for (const key of callKeys) {
          for (const op of byAnchor.get(key) ?? []) {
            if (op.op === 'delete') {
              matchedOpIds.add(op.id);
              dropCallIds.add(call.id);
              markChange(i);
            }
          }
        }
      }
    }
  }

  // Propagate paired tool_call <-> tool_result deletions so upstream never rejects with 400.
  if (dropCallIds.size > 0) {
    for (let i = 0; i < messages.length; i++) {
      if (deletedIndices.has(i)) continue;
      const msg = messages[i] as Record<string, unknown>;
      const anchor = anchors[i] as ContextAnchor;
      if (anchor.kind === 'tool_result' && dropCallIds.has(anchor.callId)) {
        deletedIndices.add(i);
        markChange(i);
        continue;
      }
      if (Array.isArray(msg.tool_calls)) {
        const remaining = msg.tool_calls.filter(
          (call) => !dropCallIds.has(String(object(call).id ?? '')),
        );
        if (remaining.length !== msg.tool_calls.length) {
          markChange(i);
          if (remaining.length > 0) {
            msg.tool_calls = remaining;
            addModified(i, 1);
          } else {
            delete msg.tool_calls;
            if (!extractVisibleText(msg.content).trim()) {
              deletedIndices.add(i);
            } else {
              addModified(i, 1);
            }
          }
        }
      }
    }
  }

  // Insert following an assistant tool call must land after the consecutive tool results so
  // Chat's tool_calls -> tool adjacency stays valid.
  const resolvedInserts = new Map<number, Extract<ContextEditOp, { op: 'insert_after' }>[]>();
  for (let i = 0; i < messages.length; i++) {
    const anchor = anchors[i] as ContextAnchor;
    if (anchor.kind === 'system') continue;
    const afterList = inserts.get(anchorKey(anchor));
    if (!afterList) continue;
    let target = i;
    const current = messages[i] as Record<string, unknown>;
    if (extractToolCallIds(current).length > 0 || isToolResultOnlyMessage(current)) {
      while (
        target + 1 < messages.length &&
        isToolResultOnlyMessage(messages[target + 1] as Record<string, unknown>)
      ) {
        target++;
      }
    }
    const list = resolvedInserts.get(target);
    if (list) list.push(...afterList);
    else resolvedInserts.set(target, [...afterList]);
  }
  const nextMessages: Record<string, unknown>[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (!deletedIndices.has(i)) nextMessages.push(messages[i] as Record<string, unknown>);
    const afterInserts = resolvedInserts.get(i);
    if (afterInserts) {
      for (const ins of afterInserts) {
        matchedOpIds.add(ins.id);
        nextMessages.push({ role: ins.role, content: ins.text });
        insertedCount++;
        markChange(i + 1);
      }
    }
  }
  const tailInserts = inserts.get('tail');
  if (tailInserts) {
    for (const ins of tailInserts) {
      matchedOpIds.add(ins.id);
      nextMessages.push({ role: ins.role, content: ins.text });
      insertedCount++;
      markChange(messages.length);
    }
  }

  const deletedCount = deletedIndices.size;
  let modifiedCount = 0;
  let placeholderCount = 0;
  let strippedReasoningCount = 0;
  for (let i = 0; i < messages.length; i++) {
    if (deletedIndices.has(i)) continue;
    modifiedCount += messageModified.get(i) ?? 0;
    placeholderCount += messagePlaceholder.get(i) ?? 0;
    strippedReasoningCount += messageStripped.get(i) ?? 0;
  }
  const changed =
    deletedCount > 0 ||
    modifiedCount > 0 ||
    placeholderCount > 0 ||
    strippedReasoningCount > 0 ||
    insertedCount > 0;
  const unmatchedOps = plan.ops.filter((op) => !matchedOpIds.has(op.id)).length;
  const summary: AppliedContextEditSummary = {
    ...base,
    changed,
    matchedOps: matchedOpIds.size,
    unmatchedOps,
    deletedCount,
    modifiedCount,
    placeholderCount,
    strippedReasoningCount,
    insertedCount,
    earliestChangedIndex,
  };
  return {
    payload: changed ? { ...payload, messages: nextMessages } : payload,
    changed,
    summary,
  };
}

function rewriteAnthropic(
  payload: Record<string, unknown>,
  plan: ContextEditPlan,
  rules: readonly ContextPresetRule[],
  settings: LoomSettings,
  base: AppliedContextEditSummary,
  baselineSource: ContextBaseline | undefined,
): ContextRewriteResult {
  const { byAnchor, inserts } = indexManualOps(plan.ops);
  const matchedOpIds = new Set<string>();
  let earliestChangedIndex: number | null = null;
  let insertedCount = 0;
  let systemDeletedCount = 0;
  let systemModifiedCount = 0;
  let systemPlaceholderCount = 0;
  const messagePlaceholder = new Map<number, number>();
  const messageModified = new Map<number, number>();
  const messageStripped = new Map<number, number>();
  const blockPlaceholderCounts = new Map<number, Map<string, number>>();
  const addPlaceholder = (i: number, count: number) => {
    if (count > 0) messagePlaceholder.set(i, (messagePlaceholder.get(i) ?? 0) + count);
  };
  const recordBlockPlaceholder = (i: number, callId: string) => {
    let byCall = blockPlaceholderCounts.get(i);
    if (!byCall) {
      byCall = new Map();
      blockPlaceholderCounts.set(i, byCall);
    }
    byCall.set(callId, (byCall.get(callId) ?? 0) + 1);
  };
  const dropBlockPlaceholder = (i: number, callId: string) => {
    const byCall = blockPlaceholderCounts.get(i);
    const prev = byCall?.get(callId) ?? 0;
    if (prev <= 0) return;
    byCall?.delete(callId);
    const next = Math.max(0, (messagePlaceholder.get(i) ?? 0) - prev);
    if (next > 0) messagePlaceholder.set(i, next);
    else messagePlaceholder.delete(i);
  };
  const addModified = (i: number, count: number) => {
    if (count > 0) messageModified.set(i, (messageModified.get(i) ?? 0) + count);
  };
  const addStripped = (i: number, count: number) => {
    if (count > 0) messageStripped.set(i, (messageStripped.get(i) ?? 0) + count);
  };
  const markChange = (index: number) => {
    if (earliestChangedIndex === null || index < earliestChangedIndex) earliestChangedIndex = index;
  };

  const hasSystem =
    payload.system !== undefined &&
    payload.system !== null &&
    payload.system !== '' &&
    !(Array.isArray(payload.system) && payload.system.length === 0);
  const indexOffset = hasSystem ? 1 : 0;

  let nextSystem = payload.system;
  let systemChanged = false;
  const systemOps = hasSystem ? (byAnchor.get('system') ?? []) : [];
  for (const op of systemOps) {
    matchedOpIds.add(op.id);
    if (op.op === 'replace_text') {
      nextSystem = replaceSystemContent(nextSystem, op.text, op.partIndex);
      systemChanged = true;
      if (isEmptyMessageContent(nextSystem)) {
        nextSystem = undefined;
        systemDeletedCount++;
      } else {
        systemModifiedCount++;
      }
      markChange(0);
    } else if (op.op === 'delete') {
      nextSystem = undefined;
      systemChanged = true;
      systemDeletedCount++;
      markChange(0);
    } else if (op.op === 'placeholder') {
      const text =
        op.text !== undefined
          ? op.text
          : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
              tokens: approxTokens(extractVisibleText(payload.system)),
            });
      nextSystem = replaceTextInContent(nextSystem, text, 'text');
      systemChanged = true;
      systemPlaceholderCount++;
      markChange(0);
    }
  }
  if (systemChanged && Array.isArray(nextSystem)) {
    nextSystem = compactSystemContent(nextSystem);
  }

  const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
  const messages: Record<string, unknown>[] = rawMessages.map((m) => {
    const obj = object(m);
    return {
      ...obj,
      ...(Array.isArray(obj.content)
        ? {
            content: obj.content.map((b) =>
              typeof b === 'object' && b !== null ? { ...object(b) } : b,
            ),
          }
        : {}),
    };
  });

  const originalToolResultIds = messages.map((msg) => {
    if (!Array.isArray(msg.content)) return [] as string[];
    const ids: string[] = [];
    for (const block of msg.content) {
      const entry = object(block);
      if (
        entry.type === 'tool_result' &&
        typeof entry.tool_use_id === 'string' &&
        entry.tool_use_id
      ) {
        ids.push(entry.tool_use_id);
      }
    }
    return ids;
  });
  const originalHasToolCalls = messages.map((msg) => extractToolCallIds(msg).length > 0);
  const originalToolResultOnly = messages.map((msg) => isToolResultOnlyMessage(msg));

  const toolNameByCallId = new Map<string, string>();
  for (const msg of messages) {
    for (const call of extractToolCallIds(msg)) {
      if (call.name) toolNameByCallId.set(call.id, call.name);
    }
  }

  const seen = new Map<string, number>();
  const msgAnchors: ContextAnchor[] = [];
  const logicalRoles: string[] = [];
  for (const msg of messages) {
    const role = String(msg.role ?? 'assistant');
    const isToolOnlyUser =
      role === 'user' &&
      Array.isArray(msg.content) &&
      msg.content.length > 0 &&
      msg.content.every((b) => object(b).type === 'tool_result');
    logicalRoles.push(isToolOnlyUser ? 'tool' : role);
    msgAnchors.push(canonicalMessageAnchor(msg, false, seen, toolNameByCallId));
  }
  const { turnOf, totalTurns } = computeTurnNumbers(logicalRoles);
  const piCurrent = baselineSource === 'pi-current';
  const piCurrentIndexing = piCurrent;
  const canonicalStartIndex = (wireIndex: number): number => {
    if (!piCurrentIndexing) return wireIndex + indexOffset;
    let index = indexOffset;
    for (let j = 0; j < wireIndex; j++) {
      index += Math.max(1, originalToolResultIds[j]?.length ?? 0);
    }
    return index;
  };
  const canonicalBlockIndex = (wireIndex: number, callId: string): number => {
    const base = canonicalStartIndex(wireIndex);
    if (!piCurrentIndexing) return base;
    const offset = (originalToolResultIds[wireIndex] ?? []).indexOf(callId);
    return offset >= 0 ? base + offset : base;
  };

  const deletedMessages = new Set<number>();
  const piCurrentCollapsedMessages = new Set<number>();
  let piCurrentDeletedBlocks = 0;
  const dropCallIds = new Set<string>();
  const piCurrentDroppedCallIds = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as Record<string, unknown>;
    const anchor = msgAnchors[i] as ContextAnchor;
    const turn = turnOf[i] ?? -1;
    const age = turn < 0 ? 0 : totalTurns - 1 - turn;
    let systemContentEdited = false;
    const messageManualList =
      anchor.kind === 'tool_result' ? [] : (byAnchor.get(anchorKey(anchor)) ?? []);
    const messageOverridesBlockPreset = messageManualList.some(
      (op) =>
        op.op === 'keep' ||
        op.op === 'delete' ||
        op.op === 'placeholder' ||
        op.op === 'replace_text',
    );

    // 1. Block-level tool_result handling inside Anthropic user messages.
    if (Array.isArray(msg.content)) {
      const nextBlocks: unknown[] = [];
      let blocksChanged = false;
      let removedBlocks = 0;
      let removedPiCurrentBlocks = 0;
      for (const block of msg.content) {
        const entry = object(block);
        if (
          entry.type === 'tool_result' &&
          typeof entry.tool_use_id === 'string' &&
          entry.tool_use_id
        ) {
          const callId = entry.tool_use_id;
          const toolName = toolNameByCallId.get(callId);
          const blockAnchor: ContextAnchor = {
            kind: 'tool_result',
            callId,
            ...(toolName ? { toolName } : {}),
          };
          const blockOps = byAnchor.get(anchorKey(blockAnchor)) ?? [];
          const kept = blockOps.some((op) => op.op === 'keep');
          let removed = false;
          let blockHandled = false;
          for (const op of blockOps) {
            matchedOpIds.add(op.id);
            if (op.op === 'keep') {
              blockHandled = true;
            } else if (op.op === 'delete') {
              dropCallIds.add(callId);
              removed = true;
              if (piCurrent) {
                removedPiCurrentBlocks++;
              } else {
                removedBlocks++;
              }
              blocksChanged = true;
              blockHandled = true;
              markChange(canonicalBlockIndex(i, callId));
            } else if (op.op === 'placeholder') {
              const text = extractVisibleText(entry.content);
              const tokens = approxTokens(text);
              entry.content =
                op.text !== undefined
                  ? op.text
                  : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                      name: toolName,
                      tokens,
                    });
              recordBlockPlaceholder(i, callId);
              addPlaceholder(i, 1);
              blocksChanged = true;
              blockHandled = true;
              markChange(canonicalBlockIndex(i, callId));
            } else if (op.op === 'replace_text') {
              entry.content = replaceTextInContent(entry.content, op.text, 'text');
              if (isEmptyMessageContent(entry.content)) {
                dropCallIds.add(callId);
                removed = true;
                if (piCurrent) {
                  removedPiCurrentBlocks++;
                } else {
                  removedBlocks++;
                }
                blocksChanged = true;
                blockHandled = true;
                markChange(canonicalBlockIndex(i, callId));
              } else {
                addModified(i, 1);
                blocksChanged = true;
                blockHandled = true;
                markChange(canonicalBlockIndex(i, callId));
              }
            }
          }
          if (!kept && !blockHandled && !messageOverridesBlockPreset) {
            for (const rule of rules) {
              if (rule.kind === 'placeholder_old_tool_outputs' && age >= rule.keepRecentTurns) {
                const text = extractVisibleText(entry.content);
                const tokens = approxTokens(text);
                if (tokens >= (rule.minTokens ?? 1000)) {
                  const tpl = rule.placeholderTemplate || settings.edit.toolPlaceholderTemplate;
                  entry.content = formatPlaceholderText(tpl, { name: toolName, tokens });
                  recordBlockPlaceholder(i, callId);
                  addPlaceholder(i, 1);
                  blocksChanged = true;
                  markChange(canonicalBlockIndex(i, callId));
                }
              }
            }
          }
          if (!removed) nextBlocks.push(entry);
          continue;
        }
        nextBlocks.push(block);
      }
      if (blocksChanged) {
        piCurrentDeletedBlocks += removedPiCurrentBlocks;
        msg.content = nextBlocks;
        if (nextBlocks.length === 0) {
          deletedMessages.add(i);
          if (removedPiCurrentBlocks > 0 && removedBlocks === 0) {
            piCurrentCollapsedMessages.add(i);
          }
          continue;
        }
        if (removedBlocks > 0) addModified(i, 1);
      }
    }

    // 2. Message-level ops (skip if anchor was already handled as single tool_result block).
    const manualList = messageManualList;
    const kept = manualList.some((op) => op.op === 'keep');
    if (kept) {
      for (const op of manualList) if (op.op === 'keep') matchedOpIds.add(op.id);
    }

    if (!kept) {
      for (const rule of rules) {
        if (
          rule.kind === 'strip_old_reasoning' &&
          hasReasoningBlock(msg) &&
          age >= rule.keepRecentTurns &&
          !manualList.some((op) => op.op === 'delete' || op.op === 'strip_reasoning')
        ) {
          stripAnthropicReasoning(msg);
          addStripped(i, 1);
          markChange(canonicalStartIndex(i));
          if (isEmptyMessageContent(msg.content) && extractToolCallIds(msg).length === 0) {
            deletedMessages.add(i);
          }
        }
      }
    }

    for (const op of manualList) {
      matchedOpIds.add(op.id);
      if (op.op === 'keep') continue;
      if (op.op === 'delete') {
        deletedMessages.add(i);
        for (const callId of toolResultBlockIds(msg.content)) dropCallIds.add(callId);
        for (const call of extractToolCallIds(msg)) {
          dropCallIds.add(call.id);
          if (piCurrent) piCurrentDroppedCallIds.add(call.id);
        }
        markChange(canonicalStartIndex(i));
      } else if (op.op === 'replace_text') {
        const resultCallIds = toolResultBlockIds(msg.content);
        const systemLike =
          anchor.kind === 'system' || msg.role === 'system' || msg.role === 'developer';
        msg.content = systemLike
          ? replaceSystemContent(msg.content, op.text, op.partIndex)
          : replaceTextInContent(msg.content, op.text, 'text');
        if (systemLike) systemContentEdited = true;
        if (
          isEmptyMessageContent(msg.content) ||
          (piCurrent && hasOnlyReasoningBlocks(msg.content))
        ) {
          deletedMessages.add(i);
          if (anchor.kind === 'tool_result') dropCallIds.add(anchor.callId);
          for (const callId of resultCallIds) dropCallIds.add(callId);
          for (const call of extractToolCallIds(msg)) dropCallIds.add(call.id);
          markChange(canonicalStartIndex(i));
        } else {
          deletedMessages.delete(i);
          addModified(i, 1);
          markChange(canonicalStartIndex(i));
        }
      } else if (op.op === 'placeholder') {
        if (hasToolResultContent(msg.content)) {
          const res = placeholderToolResultBlocks(
            msg.content as readonly unknown[],
            op.text,
            settings.edit.toolPlaceholderTemplate,
            toolNameByCallId,
          );
          msg.content = res.content;
          addPlaceholder(i, res.placeholderCount);
        } else {
          const text =
            op.text !== undefined
              ? op.text
              : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                  name: anchor.kind === 'tool_result' ? anchor.toolName : undefined,
                  tokens: approxTokens(extractVisibleText(msg.content)),
                });
          msg.content = replaceTextInContent(msg.content, text, 'text');
          addPlaceholder(i, 1);
        }
        deletedMessages.delete(i);
        markChange(canonicalStartIndex(i));
      } else if (op.op === 'strip_reasoning') {
        if (hasReasoningBlock(msg)) {
          stripAnthropicReasoning(msg);
          addStripped(i, 1);
          markChange(canonicalStartIndex(i));
          if (isEmptyMessageContent(msg.content) && extractToolCallIds(msg).length === 0) {
            deletedMessages.add(i);
          }
        }
      }
    }
    if (systemContentEdited && Array.isArray(msg.content)) {
      msg.content = compactSystemContent(msg.content);
    }
    // Sub-block tool_use deletions on assistant messages that also contain text blocks.
    if (!deletedMessages.has(i)) {
      for (const call of extractToolCallIds(msg)) {
        const callKeys = [`tool_call:${call.id}:block`];
        const legacyKey = `tool_call:${call.id}`;
        if (legacyKey !== anchorKey(anchor)) callKeys.push(legacyKey);
        for (const key of callKeys) {
          for (const op of byAnchor.get(key) ?? []) {
            if (op.op === 'delete') {
              matchedOpIds.add(op.id);
              dropCallIds.add(call.id);
              if (piCurrent) {
                piCurrentDroppedCallIds.add(call.id);
              }
              markChange(canonicalStartIndex(i));
            }
          }
        }
      }
    }
  }

  // Paired tool_use <-> tool_result cleanup across Anthropic messages.
  if (dropCallIds.size > 0) {
    for (let i = 0; i < messages.length; i++) {
      if (deletedMessages.has(i)) continue;
      const msg = messages[i] as Record<string, unknown>;
      if (!Array.isArray(msg.content)) continue;
      const before = msg.content.length;
      const removedResultIds: string[] = [];
      const remaining = msg.content.filter((b) => {
        const entry = object(b);
        if (entry.type === 'tool_use' && typeof entry.id === 'string' && dropCallIds.has(entry.id))
          return false;
        if (
          entry.type === 'tool_result' &&
          typeof entry.tool_use_id === 'string' &&
          dropCallIds.has(entry.tool_use_id)
        ) {
          removedResultIds.push(entry.tool_use_id);
          return false;
        }
        return true;
      });
      if (remaining.length !== before) {
        let piCurrentResultBlocks = 0;
        for (const callId of removedResultIds) {
          dropBlockPlaceholder(i, callId);
          if (piCurrentDroppedCallIds.has(callId)) piCurrentResultBlocks++;
        }
        piCurrentDeletedBlocks += piCurrentResultBlocks;
        markChange(canonicalStartIndex(i));
        const hasNonThinking = remaining.some((b) => {
          const type = object(b).type;
          return type !== 'thinking' && type !== 'redacted_thinking';
        });
        if (remaining.length === 0 || !hasNonThinking) {
          deletedMessages.add(i);
          if (piCurrentResultBlocks > 0) piCurrentCollapsedMessages.add(i);
        } else {
          msg.content = remaining;
          if (piCurrentResultBlocks === 0 || piCurrentResultBlocks < removedResultIds.length) {
            addModified(i, 1);
          }
        }
      }
    }
  }

  // Inserts after a tool call/result run must move past the remaining results so
  // Anthropic's tool_use -> tool_result adjacency is preserved.
  const resolvedInserts = new Map<number, Extract<ContextEditOp, { op: 'insert_after' }>[]>();
  for (let i = 0; i < messages.length; i++) {
    const anchor = msgAnchors[i] as ContextAnchor;
    const afterLists: Extract<ContextEditOp, { op: 'insert_after' }>[] = [];
    if (anchor.kind !== 'system') {
      const afterList = inserts.get(anchorKey(anchor));
      if (afterList) afterLists.push(...afterList);
    }
    for (const callId of originalToolResultIds[i] ?? []) {
      const blockKey = `tool_result:${callId}`;
      if (blockKey === anchorKey(anchor)) continue;
      const afterList = inserts.get(blockKey);
      if (afterList) afterLists.push(...afterList);
    }
    if (afterLists.length === 0) continue;
    let target = i;
    if (originalHasToolCalls[i] || originalToolResultOnly[i]) {
      while (target + 1 < messages.length && originalToolResultOnly[target + 1]) {
        target++;
      }
    }
    const list = resolvedInserts.get(target);
    if (list) list.push(...afterLists);
    else resolvedInserts.set(target, [...afterLists]);
  }
  const mergedToolResultExtra = (index: number): number => {
    const blocks = originalToolResultIds[index]?.length ?? 0;
    return Math.max(0, blocks - 1);
  };

  // Build final message list with inserts + Anthropic adjacent same-role merge guard.
  const rawFinal: Record<string, unknown>[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as Record<string, unknown>;
    if (!deletedMessages.has(i)) {
      if (Array.isArray(msg.content) && msg.content.length === 0) {
        // Never emit an empty content array to Anthropic; keep original edit counts intact.
      } else {
        rawFinal.push(msg);
      }
    }
    const afterInserts = resolvedInserts.get(i);
    if (afterInserts) {
      const extra = mergedToolResultExtra(i);
      for (const ins of afterInserts) {
        matchedOpIds.add(ins.id);
        rawFinal.push({ role: ins.role === 'system' ? 'user' : ins.role, content: ins.text });
        insertedCount++;
        markChange(piCurrent ? canonicalStartIndex(i) + extra + 1 : i + 1 + indexOffset);
      }
    }
  }
  const tailInserts = inserts.get('tail');
  if (tailInserts) {
    for (const ins of tailInserts) {
      matchedOpIds.add(ins.id);
      rawFinal.push({ role: ins.role === 'system' ? 'user' : ins.role, content: ins.text });
      insertedCount++;
      markChange(canonicalStartIndex(messages.length));
    }
  }

  // Merge adjacent same-role Anthropic messages (e.g. after deleting an intermediate assistant turn).
  const toBlocks = (content: unknown): unknown[] => {
    if (Array.isArray(content)) return content;
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    return [];
  };
  const isLeadingConstrained = (block: unknown): boolean => {
    const type = String(object(block).type ?? '');
    return type === 'thinking' || type === 'redacted_thinking' || type === 'tool_result';
  };
  const mergedFinal: Record<string, unknown>[] = [];
  for (const msg of rawFinal) {
    const prev = mergedFinal.at(-1);
    if (prev && prev.role === msg.role) {
      const combined = [...toBlocks(prev.content), ...toBlocks(msg.content)];
      const leading: unknown[] = [];
      const rest: unknown[] = [];
      for (const block of combined) {
        if (isLeadingConstrained(block)) leading.push(block);
        else rest.push(block);
      }
      prev.content = [...leading, ...rest];
    } else {
      mergedFinal.push(msg);
    }
  }

  const systemDeleted = systemDeletedCount > 0;
  let deletedCount = systemDeletedCount;
  let modifiedCount = systemDeleted ? 0 : systemModifiedCount;
  let placeholderCount = systemDeleted ? 0 : systemPlaceholderCount;
  let strippedReasoningCount = 0;
  for (let i = 0; i < messages.length; i++) {
    if (deletedMessages.has(i)) {
      if (!piCurrentCollapsedMessages.has(i)) deletedCount++;
      continue;
    }
    modifiedCount += messageModified.get(i) ?? 0;
    placeholderCount += messagePlaceholder.get(i) ?? 0;
    strippedReasoningCount += messageStripped.get(i) ?? 0;
  }
  deletedCount += piCurrentDeletedBlocks;

  const changed =
    systemChanged ||
    deletedCount > 0 ||
    modifiedCount > 0 ||
    placeholderCount > 0 ||
    strippedReasoningCount > 0 ||
    insertedCount > 0;
  const unmatchedOps = plan.ops.filter((op) => !matchedOpIds.has(op.id)).length;
  const nextPayload: Record<string, unknown> = { ...payload, messages: mergedFinal };
  if (systemChanged) {
    if (nextSystem === undefined) delete nextPayload.system;
    else nextPayload.system = nextSystem;
  }
  return {
    payload: changed ? nextPayload : payload,
    changed,
    summary: {
      ...base,
      changed,
      matchedOps: matchedOpIds.size,
      unmatchedOps,
      deletedCount,
      modifiedCount,
      placeholderCount,
      strippedReasoningCount,
      insertedCount,
      earliestChangedIndex,
    },
  };
}

interface ResponsesRewriteGroup {
  kind: 'assistant' | 'tool_result' | 'other';
  indexes: number[];
  anchor: ContextAnchor;
  aliasKeys: Set<string>;
  calls: Array<{
    cid: string;
    shortId: string;
    index: number;
    name?: string;
  }>;
  messageIndexes: number[];
  reasoningIndexes: number[];
  hasReasoning: boolean;
  toolName?: string;
  cid?: string;
  shortCid?: string;
  deleted: boolean;
  deletedByStrip: boolean;
  deletedItems: Set<number>;
  deletedCalls: Set<string>;
  modifiedContrib: number;
  placeholderContrib: number;
  stripped: boolean;
  extraAssistantText?: string;
}

function isAssistantResponsesItem(item: Record<string, unknown>): boolean {
  if (item.type === 'reasoning' || item.type === 'function_call') return true;
  return (item.type === 'message' || item.type === undefined) && item.role === 'assistant';
}

function responsesReasoningText(item: Record<string, unknown>): string {
  const extractParts = (parts: unknown) =>
    Array.isArray(parts)
      ? parts
          .map((s) => object(s).text)
          .filter((text): text is string => typeof text === 'string' && text.length > 0)
          .join('\n')
      : '';
  const summaryText = extractParts(item.summary);
  const contentText = extractParts(item.content);
  return summaryText && contentText && summaryText !== contentText
    ? `${summaryText}\n${contentText}`
    : summaryText || contentText;
}

function hasCompositePiAnchor(plan: ContextEditPlan): boolean {
  return plan.ops.some(
    (op) =>
      (op.anchor.kind === 'tool_call' || op.anchor.kind === 'tool_result') &&
      op.anchor.callId.includes('|'),
  );
}

function shouldUseGroupedResponsesRewrite(
  plan: ContextEditPlan,
  baselineSource: ContextBaseline | undefined,
): boolean {
  if (baselineSource === 'pi-current') return true;
  if (baselineSource === 'latest-request') return false;
  // Legacy drafts without baseline metadata are ambiguous: message/tool anchors can match
  // both the merged Pi-current turn and a latest-request item. Composite Pi call ids
  // (shortId|itemId) only exist in the Pi-current canonical baseline, so they remain a
  // structural signal; everything else stays on the per-item path to avoid over-deletion.
  return hasCompositePiAnchor(plan);
}

export function usesGroupedResponsesDraft(plan: ContextEditPlan): boolean {
  return shouldUseGroupedResponsesRewrite(plan, resolveEditBaselineSource(plan));
}

export type ResponsesToolCallAliasResolver = {
  resolveCallId(callId: string): string;
  aliasIds(callId: string, preferred?: string): string[];
};

function responsesAliasRawItems(rawInput: unknown): readonly unknown[] {
  if (Array.isArray(rawInput)) return rawInput;
  if (typeof rawInput !== 'object' || rawInput === null) return [];
  const input = object(rawInput).input;
  return Array.isArray(input) ? input : [];
}

/**
 * Resolve Responses function-call aliases exactly as grouped forwarding does. Plan composite
 * anchors and raw function_call item ids both contribute short/long aliases.
 */
export function createResponsesToolCallAliasResolver(
  plan: Pick<ContextEditPlan, 'ops'>,
  rawInput: unknown,
): ResponsesToolCallAliasResolver {
  const compositeByShort = new Map<string, string>();
  const shortByComposite = new Map<string, string>();
  const candidateIdsByShort = new Map<string, Set<string>>();
  const registerComposite = (shortId: string, cid: string) => {
    if (!shortId || !cid) return;
    let candidates = candidateIdsByShort.get(shortId);
    if (!candidates) {
      candidates = new Set();
      candidateIdsByShort.set(shortId, candidates);
    }
    candidates.add(cid);
    shortByComposite.set(cid, shortId);
    if (!compositeByShort.has(shortId)) compositeByShort.set(shortId, cid);
  };
  for (const op of plan.ops) {
    if (op.anchor.kind !== 'tool_call' && op.anchor.kind !== 'tool_result') continue;
    const callId = op.anchor.callId;
    const separator = callId.indexOf('|');
    if (separator <= 0) continue;
    registerComposite(callId.slice(0, separator), callId);
  }
  for (const raw of responsesAliasRawItems(rawInput)) {
    const item = object(raw);
    if (item.type !== 'function_call') continue;
    if (typeof item.call_id !== 'string' || item.call_id.length === 0) continue;
    const shortId = item.call_id;
    const cid =
      typeof item.id === 'string' && item.id.length > 0 && !shortId.includes('|')
        ? `${shortId}|${item.id}`
        : shortId;
    registerComposite(shortId, cid);
  }
  const resolveCallId = (callId: string): string => {
    const composite = compositeByShort.get(callId);
    if (composite) return composite;
    const separator = callId.indexOf('|');
    if (separator > 0) {
      const canonical = compositeByShort.get(callId.slice(0, separator));
      if (canonical) return canonical;
    }
    return callId;
  };
  const aliasIds = (callId: string, preferred?: string): string[] => {
    if (!callId) return [];
    const canonical = resolveCallId(callId);
    const shortId = shortByComposite.get(canonical) ?? callId;
    return Array.from(
      new Set(
        [preferred ?? canonical, shortId, ...(candidateIdsByShort.get(shortId) ?? [])].filter(
          Boolean,
        ),
      ),
    );
  };
  return { resolveCallId, aliasIds };
}

function rewriteOpenAiResponsesGrouped(
  payload: Record<string, unknown>,
  rawItems: readonly Record<string, unknown>[],
  plan: ContextEditPlan,
  rules: readonly ContextPresetRule[],
  settings: LoomSettings,
  base: AppliedContextEditSummary,
  baselineSource: ContextBaseline | undefined,
): ContextRewriteResult {
  const { byAnchor } = indexManualOps(plan.ops);
  const items = rawItems.map((item) => ({ ...item }));
  const matchedOpIds = new Set<string>();
  let earliestChangedIndex: number | null = null;
  let insertedCount = 0;
  const markChange = (index: number) => {
    if (earliestChangedIndex === null || index < earliestChangedIndex) earliestChangedIndex = index;
  };

  const hasInstructions =
    typeof payload.instructions === 'string' && payload.instructions.length > 0;
  const indexOffset = hasInstructions ? 1 : 0;
  let nextInstructions = payload.instructions;
  let instructionsChanged = false;
  let systemDeletedCount = 0;
  let systemModifiedCount = 0;
  let systemPlaceholderCount = 0;
  for (const op of hasInstructions ? (byAnchor.get('system') ?? []) : []) {
    matchedOpIds.add(op.id);
    if (op.op === 'replace_text') {
      if (isEmptyMessageContent(op.text)) {
        nextInstructions = undefined;
        systemDeletedCount++;
      } else {
        nextInstructions = op.text;
        systemModifiedCount++;
      }
      instructionsChanged = true;
      markChange(0);
    } else if (op.op === 'delete') {
      nextInstructions = undefined;
      instructionsChanged = true;
      systemDeletedCount++;
      markChange(0);
    } else if (op.op === 'placeholder') {
      nextInstructions =
        op.text !== undefined
          ? op.text
          : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
              tokens: approxTokens(extractVisibleText(payload.instructions)),
            });
      instructionsChanged = true;
      systemPlaceholderCount++;
      markChange(0);
    }
  }

  const { resolveCallId, aliasIds } = createResponsesToolCallAliasResolver(plan, payload);
  const toolNameByCallKey = new Map<string, string>();
  for (const item of items) {
    if (
      item.type === 'function_call' &&
      typeof item.call_id === 'string' &&
      item.call_id.length > 0 &&
      typeof item.name === 'string' &&
      item.name.length > 0
    ) {
      for (const id of aliasIds(item.call_id)) toolNameByCallKey.set(id, item.name);
    }
  }

  const seen = new Map<string, number>();
  const groups: ResponsesRewriteGroup[] = [];
  let cursor = 0;
  while (cursor < items.length) {
    const item = items[cursor] as Record<string, unknown>;
    const type = typeof item.type === 'string' ? item.type : '';
    if (isAssistantResponsesItem(item)) {
      const indexes: number[] = [];
      while (
        cursor < items.length &&
        isAssistantResponsesItem(items[cursor] as Record<string, unknown>)
      ) {
        indexes.push(cursor);
        cursor++;
      }
      const textParts: unknown[] = [];
      const calls: ResponsesRewriteGroup['calls'] = [];
      const messageIndexes: number[] = [];
      const reasoningIndexes: number[] = [];
      let reasoningText = '';
      for (const idx of indexes) {
        const cur = items[idx] as Record<string, unknown>;
        if (cur.type === 'reasoning') {
          reasoningIndexes.push(idx);
          const text = responsesReasoningText(cur);
          if (text) reasoningText = reasoningText ? `${reasoningText}\n${text}` : text;
        } else if (cur.type === 'function_call') {
          const shortId = typeof cur.call_id === 'string' ? cur.call_id : '';
          calls.push({
            cid: resolveCallId(shortId),
            shortId,
            index: idx,
            ...(typeof cur.name === 'string' && cur.name ? { name: cur.name } : {}),
          });
        } else {
          messageIndexes.push(idx);
          const text = extractVisibleText(cur.content);
          if (text) textParts.push({ type: 'output_text', text });
        }
      }
      const synth: Record<string, unknown> = {
        role: 'assistant',
        content: textParts,
        ...(calls.length > 0
          ? {
              tool_calls: calls.map((c) => ({
                id: c.cid,
                type: 'function',
                function: { name: c.name ?? '' },
              })),
            }
          : {}),
        ...(reasoningText ? { reasoning_content: reasoningText } : {}),
      };
      const anchor = canonicalMessageAnchor(synth, false, seen, toolNameByCallKey);
      const aliasKeys = new Set<string>([anchorKey(anchor)]);
      if (anchor.kind === 'tool_call') {
        for (const id of aliasIds(anchor.callId)) {
          aliasKeys.add(`tool_call:${id}`);
        }
      }
      groups.push({
        kind: 'assistant',
        indexes,
        anchor,
        aliasKeys,
        calls,
        messageIndexes,
        reasoningIndexes,
        hasReasoning: reasoningIndexes.length > 0,
        deleted: false,
        deletedByStrip: false,
        deletedItems: new Set<number>(),
        deletedCalls: new Set<string>(),
        modifiedContrib: 0,
        placeholderContrib: 0,
        stripped: false,
      });
      continue;
    }
    if (
      type === 'function_call_output' &&
      typeof item.call_id === 'string' &&
      item.call_id.length > 0
    ) {
      const shortCid = item.call_id;
      const cid = resolveCallId(shortCid);
      const toolName = toolNameByCallKey.get(cid) ?? toolNameByCallKey.get(shortCid);
      const anchor: ContextAnchor = {
        kind: 'tool_result',
        callId: cid,
        ...(toolName ? { toolName } : {}),
      };
      const aliasKeys = new Set<string>([anchorKey(anchor)]);
      for (const id of aliasIds(shortCid, cid)) aliasKeys.add(`tool_result:${id}`);
      groups.push({
        kind: 'tool_result',
        indexes: [cursor],
        anchor,
        aliasKeys,
        calls: [],
        messageIndexes: [],
        reasoningIndexes: [],
        hasReasoning: false,
        ...(toolName ? { toolName } : {}),
        cid,
        shortCid,
        deleted: false,
        deletedByStrip: false,
        deletedItems: new Set<number>(),
        deletedCalls: new Set<string>(),
        modifiedContrib: 0,
        placeholderContrib: 0,
        stripped: false,
      });
      cursor++;
      continue;
    }
    const role = typeof item.role === 'string' ? item.role : 'assistant';
    let anchor: ContextAnchor;
    if (!hasInstructions && groups.length === 0 && (role === 'system' || role === 'developer')) {
      anchor = { kind: 'system' };
    } else {
      anchor = canonicalMessageAnchor({ ...item, role }, false, seen, toolNameByCallKey);
    }
    groups.push({
      kind: 'other',
      indexes: [cursor],
      anchor,
      aliasKeys: new Set<string>([anchorKey(anchor)]),
      calls: [],
      messageIndexes: [],
      reasoningIndexes: [],
      hasReasoning: hasReasoningBlock(item),
      deleted: false,
      deletedByStrip: false,
      deletedItems: new Set<number>(),
      deletedCalls: new Set<string>(),
      modifiedContrib: 0,
      placeholderContrib: 0,
      stripped: false,
    });
    cursor++;
  }

  const logicalRoles = groups.map((g) => {
    if (g.kind === 'assistant') return 'assistant';
    if (g.kind === 'tool_result') return 'tool';
    const item = items[g.indexes[0] as number] as Record<string, unknown>;
    const role = typeof item.role === 'string' ? item.role : 'assistant';
    if (role === 'tool') return 'tool';
    if (role === 'user' && Array.isArray(item.content)) {
      const allTool =
        item.content.length > 0 && item.content.every((b) => object(b).type === 'tool_result');
      if (allTool) return 'tool';
    }
    return role;
  });
  const { turnOf, totalTurns } = computeTurnNumbers(logicalRoles);

  const assistantVisibleText = (g: ResponsesRewriteGroup): string => {
    const parts: string[] = [];
    for (const idx of g.messageIndexes) {
      if (g.deletedItems.has(idx)) continue;
      const item = items[idx] as Record<string, unknown>;
      const text = extractVisibleText(item.content);
      if (text) parts.push(text);
    }
    if (g.extraAssistantText) parts.push(g.extraAssistantText);
    return parts.join('\n');
  };
  const assistantHasContent = (g: ResponsesRewriteGroup): boolean => {
    if (g.extraAssistantText !== undefined) return true;
    return g.messageIndexes.some((idx) => !g.deletedItems.has(idx));
  };
  const applyAssistantText = (g: ResponsesRewriteGroup, newText: string) => {
    let placed = false;
    for (const idx of g.messageIndexes) {
      if (g.deletedItems.has(idx)) continue;
      const item = items[idx] as Record<string, unknown>;
      const content =
        !placed && newText.length > 0
          ? replaceTextInContent(item.content, newText, 'output_text')
          : replaceTextInContent(item.content, '', 'output_text');
      if (!placed && newText.length > 0) placed = true;
      item.content = content;
      if (isEmptyMessageContent(content)) g.deletedItems.add(idx);
    }
    if (!placed && newText.length > 0) g.extraAssistantText = newText;
    else delete g.extraAssistantText;
  };

  const pairedCallIds = new Set<string>();
  const markGroupStripped = (g: ResponsesRewriteGroup) => {
    if (!g.hasReasoning) return;
    g.stripped = true;
    const hasRemainingCalls = g.calls.some(
      (call) =>
        !g.deletedItems.has(call.index) &&
        !g.deletedCalls.has(call.cid) &&
        !pairedCallIds.has(call.cid),
    );
    if (!assistantHasContent(g) && !hasRemainingCalls) {
      g.deleted = true;
      g.deletedByStrip = true;
      for (const call of g.calls) pairedCallIds.add(call.cid);
    }
  };
  const groupManualOps = (g: ResponsesRewriteGroup) =>
    plan.ops.filter(
      (op): op is Exclude<ContextEditOp, { op: 'insert_after' }> =>
        op.op !== 'insert_after' && g.aliasKeys.has(anchorKey(op.anchor)),
    );

  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi] as ResponsesRewriteGroup;
    const manualList = groupManualOps(g);
    const kept = manualList.some((op) => op.op === 'keep');
    let systemContentEdited = false;
    const turn = turnOf[gi] ?? -1;
    const age = turn < 0 ? 0 : totalTurns - 1 - turn;
    if (!kept) {
      for (const rule of rules) {
        if (rule.kind === 'placeholder_old_tool_outputs' && g.kind === 'tool_result') {
          const item = items[g.indexes[0] as number] as Record<string, unknown>;
          if (
            age >= rule.keepRecentTurns &&
            !manualList.some(
              (op) => op.op === 'delete' || op.op === 'placeholder' || op.op === 'replace_text',
            )
          ) {
            const text =
              typeof item.output === 'string' ? item.output : extractVisibleText(item.output);
            const tokens = approxTokens(text);
            if (tokens >= (rule.minTokens ?? 1000)) {
              const tpl = rule.placeholderTemplate || settings.edit.toolPlaceholderTemplate;
              item.output = formatPlaceholderText(tpl, { name: g.toolName, tokens });
              g.placeholderContrib += 1;
              markChange(gi + indexOffset);
            }
          }
        } else if (
          rule.kind === 'strip_old_reasoning' &&
          g.hasReasoning &&
          age >= rule.keepRecentTurns &&
          !manualList.some((op) => op.op === 'delete' || op.op === 'strip_reasoning')
        ) {
          markGroupStripped(g);
          markChange(gi + indexOffset);
        }
      }
    }

    for (const op of manualList) {
      matchedOpIds.add(op.id);
      if (op.op === 'keep') continue;
      if (
        g.deleted &&
        !(g.kind === 'assistant' && (op.op === 'replace_text' || op.op === 'placeholder'))
      ) {
        if (op.op === 'delete' || (op.op === 'replace_text' && isEmptyMessageContent(op.text)))
          g.deletedByStrip = false;
        continue;
      }
      if (g.kind === 'assistant') {
        if (op.op === 'delete') {
          g.deleted = true;
          g.deletedByStrip = false;
          for (const call of g.calls) pairedCallIds.add(call.cid);
          markChange(gi + indexOffset);
        } else if (op.op === 'placeholder') {
          const visibleText = assistantVisibleText(g);
          const text =
            op.text !== undefined
              ? op.text
              : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                  tokens: approxTokens(visibleText),
                });
          applyAssistantText(g, text);
          g.deleted = false;
          g.deletedByStrip = false;
          g.placeholderContrib += 1;
          markChange(gi + indexOffset);
        } else if (op.op === 'replace_text') {
          applyAssistantText(g, op.text);
          const hasRemainingCalls = g.calls.some(
            (call) =>
              !g.deletedItems.has(call.index) &&
              !g.deletedCalls.has(call.cid) &&
              !pairedCallIds.has(call.cid),
          );
          if (!assistantHasContent(g) && !hasRemainingCalls) {
            g.deleted = true;
            g.deletedByStrip = false;
            for (const call of g.calls) pairedCallIds.add(call.cid);
          } else {
            g.deleted = false;
            g.deletedByStrip = false;
            g.modifiedContrib += 1;
          }
          markChange(gi + indexOffset);
        } else if (op.op === 'strip_reasoning') {
          if (g.hasReasoning) {
            markGroupStripped(g);
            markChange(gi + indexOffset);
          }
        }
      } else if (g.kind === 'tool_result') {
        const item = items[g.indexes[0] as number] as Record<string, unknown>;
        if (op.op === 'delete') {
          g.deleted = true;
          g.deletedByStrip = false;
          if (g.cid) pairedCallIds.add(g.cid);
          markChange(gi + indexOffset);
        } else if (op.op === 'placeholder') {
          const replaced = placeholderMessageContent(
            item.output,
            op.text,
            settings.edit.toolPlaceholderTemplate,
            toolNameByCallKey,
            g.toolName,
            'input_text',
          );
          item.output = replaced.content;
          g.placeholderContrib += replaced.placeholderCount;
          markChange(gi + indexOffset);
        } else if (op.op === 'replace_text') {
          item.output = replaceTextInContent(item.output, op.text, 'input_text');
          if (isEmptyMessageContent(item.output)) {
            g.deleted = true;
            g.deletedByStrip = false;
            if (g.cid) pairedCallIds.add(g.cid);
          } else {
            g.modifiedContrib += 1;
          }
          markChange(gi + indexOffset);
        }
      } else {
        const item = items[g.indexes[0] as number] as Record<string, unknown>;
        const partType = item.role === 'assistant' ? 'output_text' : 'input_text';
        if (
          (op.op === 'replace_text' || op.op === 'placeholder') &&
          isResponsesUnknownInputItem(item)
        )
          continue;
        if (op.op === 'delete') {
          g.deleted = true;
          g.deletedByStrip = false;
          for (const call of extractToolCallIds(item)) pairedCallIds.add(call.id);
          markChange(gi + indexOffset);
        } else if (op.op === 'placeholder') {
          const replaced = placeholderMessageContent(
            item.content,
            op.text,
            settings.edit.toolPlaceholderTemplate,
            toolNameByCallKey,
            g.anchor.kind === 'tool_result' ? g.anchor.toolName : undefined,
            partType,
          );
          item.content = replaced.content;
          g.placeholderContrib += replaced.placeholderCount;
          markChange(gi + indexOffset);
        } else if (op.op === 'replace_text') {
          const systemLike =
            g.anchor.kind === 'system' || item.role === 'system' || item.role === 'developer';
          item.content = systemLike
            ? replaceSystemContent(item.content, op.text, op.partIndex)
            : replaceTextInContent(item.content, op.text, partType);
          if (systemLike) systemContentEdited = true;
          if (isEmptyMessageContent(item.content)) {
            g.deleted = true;
            g.deletedByStrip = false;
          } else g.modifiedContrib += 1;
          markChange(gi + indexOffset);
        } else if (op.op === 'strip_reasoning') {
          if (hasReasoningBlock(item)) {
            if (Array.isArray(item.content)) {
              item.content = item.content.filter((b) => {
                const type = object(b).type;
                return type !== 'thinking' && type !== 'redacted_thinking';
              });
            }
            g.stripped = true;
            markChange(gi + indexOffset);
          }
        }
      }
    }

    if (systemContentEdited) {
      const item = items[g.indexes[0] as number] as Record<string, unknown>;
      if (Array.isArray(item.content)) item.content = compactSystemContent(item.content);
    }
    if (g.kind === 'assistant' && !g.deleted) {
      for (const call of g.calls) {
        if (g.deleted) break;
        if (g.deletedCalls.has(call.cid)) continue;
        const ids = aliasIds(call.shortId, call.cid);
        const keys: string[] = [];
        for (const id of ids) keys.push(`tool_call:${id}:block`);
        for (const id of ids) {
          const legacyKey = `tool_call:${id}`;
          if (!g.aliasKeys.has(legacyKey)) keys.push(legacyKey);
        }
        for (const key of keys) {
          for (const op of byAnchor.get(key) ?? []) {
            if (op.op !== 'delete') continue;
            matchedOpIds.add(op.id);
            g.deletedCalls.add(call.cid);
            pairedCallIds.add(call.cid);
            g.deletedItems.add(call.index);
            markChange(gi + indexOffset);
          }
        }
      }
    }
  }

  // Paired function_call <-> function_call_output propagation.
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi] as ResponsesRewriteGroup;
    if (g.deleted) continue;
    if (g.kind === 'tool_result' && g.cid && pairedCallIds.has(g.cid)) {
      g.deleted = true;
      g.deletedByStrip = false;
      markChange(gi + indexOffset);
      continue;
    }
    if (g.kind === 'assistant') {
      const dropped = g.calls.filter(
        (call) => pairedCallIds.has(call.cid) || g.deletedCalls.has(call.cid),
      );
      if (dropped.length > 0) {
        for (const call of dropped) {
          g.deletedCalls.add(call.cid);
          g.deletedItems.add(call.index);
        }
        const visible = assistantVisibleText(g);
        if (dropped.length === g.calls.length && !visible.trim()) {
          g.deleted = true;
          g.deletedByStrip = false;
        } else {
          g.modifiedContrib += 1;
        }
        markChange(gi + indexOffset);
      }
    }
  }

  const resolvedInserts = new Map<number, Extract<ContextEditOp, { op: 'insert_after' }>[]>();
  const tailInserts: Extract<ContextEditOp, { op: 'insert_after' }>[] = [];
  for (const op of plan.ops) {
    if (op.op !== 'insert_after') continue;
    const key = anchorKey(op.anchor);
    if (key === 'tail') {
      tailInserts.push(op);
      continue;
    }
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi] as ResponsesRewriteGroup;
      if (g.anchor.kind === 'system' || !g.aliasKeys.has(key)) continue;
      let target = gi;
      if ((g.kind === 'assistant' && g.calls.length > 0) || g.kind === 'tool_result') {
        while (target + 1 < groups.length && groups[target + 1]?.kind === 'tool_result') target++;
      }
      const list = resolvedInserts.get(target);
      if (list) list.push(op);
      else resolvedInserts.set(target, [op]);
    }
  }

  const nextInput: Record<string, unknown>[] = [];
  const emitInserts = (gi: number) => {
    const list = resolvedInserts.get(gi);
    if (!list) return;
    for (const ins of list) {
      matchedOpIds.add(ins.id);
      nextInput.push({ type: 'message', role: ins.role, content: ins.text });
      insertedCount++;
      markChange(gi + 1 + indexOffset);
    }
  };
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi] as ResponsesRewriteGroup;
    if (!g.deleted) {
      if (g.kind === 'assistant') {
        for (const idx of g.reasoningIndexes) {
          if (g.stripped || g.deletedItems.has(idx)) continue;
          nextInput.push(items[idx] as Record<string, unknown>);
        }
        for (const idx of g.messageIndexes) {
          if (g.deletedItems.has(idx)) continue;
          nextInput.push(items[idx] as Record<string, unknown>);
        }
        if (g.extraAssistantText !== undefined && g.extraAssistantText.length > 0) {
          nextInput.push({ type: 'message', role: 'assistant', content: g.extraAssistantText });
        }
        for (const call of g.calls) {
          if (
            g.deletedItems.has(call.index) ||
            g.deletedCalls.has(call.cid) ||
            pairedCallIds.has(call.cid)
          )
            continue;
          nextInput.push(items[call.index] as Record<string, unknown>);
        }
      } else {
        const idx = g.indexes[0] as number;
        if (!g.deletedItems.has(idx)) nextInput.push(items[idx] as Record<string, unknown>);
      }
    }
    emitInserts(gi);
  }
  for (const ins of tailInserts) {
    matchedOpIds.add(ins.id);
    nextInput.push({ type: 'message', role: ins.role, content: ins.text });
    insertedCount++;
    markChange(groups.length + indexOffset);
  }

  const systemDeleted = systemDeletedCount > 0;
  let deletedCount = systemDeletedCount;
  let modifiedCount = systemDeleted ? 0 : systemModifiedCount;
  let placeholderCount = systemDeleted ? 0 : systemPlaceholderCount;
  let strippedReasoningCount = 0;
  for (const g of groups) {
    if (g.deleted) {
      if (g.deletedByStrip && baselineSource !== 'pi-current') strippedReasoningCount++;
      else deletedCount++;
      continue;
    }
    modifiedCount += g.modifiedContrib;
    placeholderCount += g.placeholderContrib;
    if (g.stripped) strippedReasoningCount += 1;
  }

  const changed =
    instructionsChanged ||
    deletedCount > 0 ||
    modifiedCount > 0 ||
    placeholderCount > 0 ||
    strippedReasoningCount > 0 ||
    insertedCount > 0;
  const unmatchedOps = plan.ops.filter((op) => !matchedOpIds.has(op.id)).length;
  const nextPayload: Record<string, unknown> = { ...payload, input: nextInput };
  if (instructionsChanged) {
    if (nextInstructions === undefined) delete nextPayload.instructions;
    else nextPayload.instructions = nextInstructions;
  }
  return {
    payload: changed ? nextPayload : payload,
    changed,
    summary: {
      ...base,
      changed,
      matchedOps: matchedOpIds.size,
      unmatchedOps,
      deletedCount,
      modifiedCount,
      placeholderCount,
      strippedReasoningCount,
      insertedCount,
      earliestChangedIndex,
    },
  };
}

function rewriteOpenAiResponses(
  payload: Record<string, unknown>,
  plan: ContextEditPlan,
  rules: readonly ContextPresetRule[],
  settings: LoomSettings,
  base: AppliedContextEditSummary,
  baselineSource: ContextBaseline | undefined,
): ContextRewriteResult {
  const rawInput = Array.isArray(payload.input)
    ? payload.input
    : typeof payload.input === 'string'
      ? [{ type: 'message', role: 'user', content: payload.input }]
      : [];
  const initialItems = rawInput.map((item) => ({ ...object(item) }));
  if (shouldUseGroupedResponsesRewrite(plan, baselineSource)) {
    return rewriteOpenAiResponsesGrouped(
      payload,
      initialItems,
      plan,
      rules,
      settings,
      base,
      baselineSource,
    );
  }

  const { byAnchor, inserts } = indexManualOps(plan.ops);
  const matchedOpIds = new Set<string>();
  let earliestChangedIndex: number | null = null;
  let insertedCount = 0;
  let systemDeletedCount = 0;
  let systemModifiedCount = 0;
  let systemPlaceholderCount = 0;
  const messagePlaceholder = new Map<number, number>();
  const messageModified = new Map<number, number>();
  const messageStripped = new Map<number, number>();
  const addPlaceholder = (i: number, count: number) => {
    if (count > 0) messagePlaceholder.set(i, (messagePlaceholder.get(i) ?? 0) + count);
  };
  const addModified = (i: number, count: number) => {
    if (count > 0) messageModified.set(i, (messageModified.get(i) ?? 0) + count);
  };
  const addStripped = (i: number, count: number) => {
    if (count > 0) messageStripped.set(i, (messageStripped.get(i) ?? 0) + count);
  };
  const markChange = (index: number) => {
    if (earliestChangedIndex === null || index < earliestChangedIndex) earliestChangedIndex = index;
  };

  const hasInstructions =
    typeof payload.instructions === 'string' && payload.instructions.length > 0;
  const indexOffset = hasInstructions ? 1 : 0;

  let nextInstructions = payload.instructions;
  let instructionsChanged = false;
  for (const op of hasInstructions ? (byAnchor.get('system') ?? []) : []) {
    matchedOpIds.add(op.id);
    if (op.op === 'replace_text') {
      nextInstructions = op.text;
      instructionsChanged = true;
      if (isEmptyMessageContent(nextInstructions)) {
        nextInstructions = undefined;
        systemDeletedCount++;
      } else {
        systemModifiedCount++;
      }
      markChange(0);
    } else if (op.op === 'delete') {
      nextInstructions = undefined;
      instructionsChanged = true;
      systemDeletedCount++;
      markChange(0);
    } else if (op.op === 'placeholder') {
      nextInstructions =
        op.text !== undefined
          ? op.text
          : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
              tokens: approxTokens(extractVisibleText(payload.instructions)),
            });
      instructionsChanged = true;
      systemPlaceholderCount++;
      markChange(0);
    }
  }

  const items = initialItems;

  const toolNameByCallId = new Map<string, string>();
  for (const item of items) {
    if (
      item.type === 'function_call' &&
      typeof item.call_id === 'string' &&
      typeof item.name === 'string'
    ) {
      toolNameByCallId.set(item.call_id, item.name);
    }
  }

  const seen = new Map<string, number>();
  const anchors: ContextAnchor[] = [];
  const logicalRoles: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Record<string, unknown>;
    if (item.type === 'function_call_output' && typeof item.call_id === 'string') {
      const toolName = toolNameByCallId.get(item.call_id);
      anchors.push({
        kind: 'tool_result',
        callId: item.call_id,
        ...(toolName ? { toolName } : {}),
      });
      logicalRoles.push('tool');
    } else if (item.type === 'function_call' && typeof item.call_id === 'string') {
      const toolName = typeof item.name === 'string' ? item.name : undefined;
      anchors.push({
        kind: 'tool_call',
        callId: item.call_id,
        ...(toolName ? { toolName } : {}),
      });
      logicalRoles.push('assistant');
    } else if (item.type === 'reasoning') {
      const extractParts = (parts: unknown) =>
        Array.isArray(parts)
          ? parts
              .map((s) => object(s).text)
              .filter((text): text is string => typeof text === 'string' && text.length > 0)
              .join('\n')
          : '';
      const summaryText = extractParts(item.summary);
      const contentText = extractParts(item.content);
      const reasoningText =
        summaryText && contentText && summaryText !== contentText
          ? `${summaryText}\n${contentText}`
          : summaryText || contentText;
      const contentHash = hashCanonicalText(reasoningText);
      const key = `assistant:${contentHash}`;
      const occurrence = seen.get(key) ?? 0;
      seen.set(key, occurrence + 1);
      anchors.push({ kind: 'message', role: 'assistant', contentHash, occurrence });
      logicalRoles.push('assistant');
    } else {
      const role = typeof item.role === 'string' ? item.role : 'assistant';
      if (!hasInstructions && i === 0 && (role === 'system' || role === 'developer')) {
        anchors.push({ kind: 'system' });
      } else {
        const text = extractVisibleText(item.content);
        const contentHash = hashCanonicalText(text);
        const key = `${role}:${contentHash}`;
        const occurrence = seen.get(key) ?? 0;
        seen.set(key, occurrence + 1);
        anchors.push({ kind: 'message', role, contentHash, occurrence });
      }
      logicalRoles.push(role);
    }
  }
  const { turnOf, totalTurns } = computeTurnNumbers(logicalRoles);

  const deletedIndices = new Set<number>();
  const strippedIndices = new Set<number>();
  const dropCallIds = new Set<string>();
  const placeholderMessages = new Map<number, string>();
  const systemContentEdited = new Set<number>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Record<string, unknown>;
    const anchor = anchors[i] as ContextAnchor;
    const manualList = [...(byAnchor.get(anchorKey(anchor)) ?? [])];
    if (item.type === 'function_call' && typeof item.call_id === 'string' && item.call_id) {
      for (const op of byAnchor.get(`tool_call:${item.call_id}:block`) ?? []) {
        if (op.op === 'delete') manualList.push(op);
      }
    }
    const kept = manualList.some((op) => op.op === 'keep');
    if (kept) {
      for (const op of manualList) if (op.op === 'keep') matchedOpIds.add(op.id);
    }
    const turn = turnOf[i] ?? -1;
    const age = turn < 0 ? 0 : totalTurns - 1 - turn;

    if (!kept) {
      for (const rule of rules) {
        if (
          rule.kind === 'placeholder_old_tool_outputs' &&
          item.type === 'function_call_output' &&
          anchor.kind === 'tool_result' &&
          age >= rule.keepRecentTurns &&
          !manualList.some(
            (op) => op.op === 'delete' || op.op === 'placeholder' || op.op === 'replace_text',
          )
        ) {
          const text =
            typeof item.output === 'string' ? item.output : extractVisibleText(item.output);
          const tokens = approxTokens(text);
          if (tokens >= (rule.minTokens ?? 1000)) {
            const tpl = rule.placeholderTemplate || settings.edit.toolPlaceholderTemplate;
            item.output = formatPlaceholderText(tpl, { name: anchor.toolName, tokens });
            addPlaceholder(i, 1);
            markChange(i + indexOffset);
          }
        } else if (
          rule.kind === 'strip_old_reasoning' &&
          item.type === 'reasoning' &&
          age >= rule.keepRecentTurns &&
          !strippedIndices.has(i) &&
          !manualList.some((op) => op.op === 'delete' || op.op === 'strip_reasoning')
        ) {
          strippedIndices.add(i);
          addStripped(i, 1);
          markChange(i + indexOffset);
        }
      }
    }

    for (const op of manualList) {
      matchedOpIds.add(op.id);
      if (op.op === 'keep') continue;
      if (op.op === 'delete') {
        deletedIndices.add(i);
        if (anchor.kind === 'tool_result' || anchor.kind === 'tool_call')
          dropCallIds.add(anchor.callId);
        markChange(i + indexOffset);
      } else if (op.op === 'placeholder') {
        if (isResponsesUnknownInputItem(item)) continue;
        let count = 1;
        if (item.type === 'function_call_output') {
          const replaced = placeholderMessageContent(
            item.output,
            op.text,
            settings.edit.toolPlaceholderTemplate,
            toolNameByCallId,
            anchor.kind === 'tool_result' ? anchor.toolName : undefined,
            'input_text',
          );
          item.output = replaced.content;
          count = replaced.placeholderCount;
        } else if (item.type === 'reasoning' || item.type === 'function_call') {
          const text =
            op.text !== undefined
              ? op.text
              : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                  name: anchor.kind === 'tool_result' ? anchor.toolName : undefined,
                  tokens: approxTokens(extractVisibleText(item.content)),
                });
          placeholderMessages.set(i, text);
        } else {
          const partType = item.role === 'assistant' ? 'output_text' : 'input_text';
          const replaced = placeholderMessageContent(
            item.content,
            op.text,
            settings.edit.toolPlaceholderTemplate,
            toolNameByCallId,
            anchor.kind === 'tool_result' ? anchor.toolName : undefined,
            partType,
          );
          item.content = replaced.content;
          count = replaced.placeholderCount;
        }
        addPlaceholder(i, count);
        markChange(i + indexOffset);
      } else if (op.op === 'replace_text') {
        if (isResponsesUnknownInputItem(item)) continue;
        if (item.type === 'function_call_output') {
          item.output = replaceTextInContent(item.output, op.text, 'input_text');
          if (isEmptyMessageContent(item.output)) {
            deletedIndices.add(i);
            if (anchor.kind === 'tool_result') dropCallIds.add(anchor.callId);
            if (typeof item.call_id === 'string') dropCallIds.add(item.call_id);
            markChange(i + indexOffset);
            continue;
          }
        } else if (item.type === 'reasoning') {
          if (isEmptyMessageContent(op.text)) {
            deletedIndices.add(i);
            markChange(i + indexOffset);
            continue;
          }
          placeholderMessages.set(i, op.text);
        } else if (item.type === 'function_call') {
          placeholderMessages.set(i, op.text);
        } else if (item.type === 'message' || typeof item.role === 'string') {
          const partType = item.role === 'assistant' ? 'output_text' : 'input_text';
          const systemLike =
            anchor.kind === 'system' || item.role === 'system' || item.role === 'developer';
          item.content = systemLike
            ? replaceSystemContent(item.content, op.text, op.partIndex)
            : replaceTextInContent(item.content, op.text, partType);
          if (systemLike) systemContentEdited.add(i);
          if (isEmptyMessageContent(item.content)) {
            deletedIndices.add(i);
            markChange(i + indexOffset);
            continue;
          }
        }
        addModified(i, 1);
        markChange(i + indexOffset);
      } else if (op.op === 'strip_reasoning' && item.type === 'reasoning') {
        if (!strippedIndices.has(i)) {
          strippedIndices.add(i);
          addStripped(i, 1);
          markChange(i + indexOffset);
        }
      }
    }
  }

  for (const i of systemContentEdited) {
    if (deletedIndices.has(i)) continue;
    const item = items[i] as Record<string, unknown>;
    if (Array.isArray(item.content)) item.content = compactSystemContent(item.content);
  }

  // Paired function_call <-> function_call_output cleanup.
  if (dropCallIds.size > 0) {
    for (let i = 0; i < items.length; i++) {
      if (deletedIndices.has(i) || strippedIndices.has(i)) continue;
      const item = items[i] as Record<string, unknown>;
      if (
        (item.type === 'function_call' || item.type === 'function_call_output') &&
        typeof item.call_id === 'string' &&
        dropCallIds.has(item.call_id)
      ) {
        if (item.type === 'function_call' && (placeholderMessages.get(i)?.length ?? 0) > 0) {
          strippedIndices.add(i);
          addModified(i, 1);
        } else {
          deletedIndices.add(i);
        }
        markChange(i + indexOffset);
      }
    }
  }

  const resolvedInserts = new Map<number, Extract<ContextEditOp, { op: 'insert_after' }>[]>();
  for (let i = 0; i < items.length; i++) {
    const anchor = anchors[i] as ContextAnchor;
    if (anchor.kind === 'system') continue;
    const afterList = inserts.get(anchorKey(anchor));
    if (!afterList) continue;
    let target = i;
    if (items[i]?.type === 'function_call' || items[i]?.type === 'function_call_output') {
      while (target + 1 < items.length && items[target + 1]?.type === 'function_call_output') {
        target++;
      }
    }
    const list = resolvedInserts.get(target);
    if (list) list.push(...afterList);
    else resolvedInserts.set(target, [...afterList]);
  }
  const nextInput: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i++) {
    if (!deletedIndices.has(i)) {
      if (!strippedIndices.has(i)) {
        nextInput.push(items[i] as Record<string, unknown>);
      }
      const placeholderMessage = placeholderMessages.get(i);
      if (placeholderMessage !== undefined && placeholderMessage.length > 0) {
        nextInput.push({ type: 'message', role: 'assistant', content: placeholderMessage });
      }
    }
    const afterInserts = resolvedInserts.get(i);
    if (afterInserts) {
      for (const ins of afterInserts) {
        matchedOpIds.add(ins.id);
        nextInput.push({ type: 'message', role: ins.role, content: ins.text });
        insertedCount++;
        markChange(i + 1 + indexOffset);
      }
    }
  }
  const tailInserts = inserts.get('tail');
  if (tailInserts) {
    for (const ins of tailInserts) {
      matchedOpIds.add(ins.id);
      nextInput.push({ type: 'message', role: ins.role, content: ins.text });
      insertedCount++;
      markChange(items.length + indexOffset);
    }
  }

  const systemDeleted = systemDeletedCount > 0;
  const deletedCount = systemDeletedCount + deletedIndices.size;
  let modifiedCount = systemDeleted ? 0 : systemModifiedCount;
  let placeholderCount = systemDeleted ? 0 : systemPlaceholderCount;
  let strippedReasoningCount = 0;
  for (let i = 0; i < items.length; i++) {
    if (deletedIndices.has(i)) continue;
    modifiedCount += messageModified.get(i) ?? 0;
    placeholderCount += messagePlaceholder.get(i) ?? 0;
    strippedReasoningCount += messageStripped.get(i) ?? 0;
  }

  const changed =
    instructionsChanged ||
    deletedCount > 0 ||
    modifiedCount > 0 ||
    placeholderCount > 0 ||
    strippedReasoningCount > 0 ||
    insertedCount > 0;
  const unmatchedOps = plan.ops.filter((op) => !matchedOpIds.has(op.id)).length;
  const nextPayload: Record<string, unknown> = { ...payload, input: nextInput };
  if (instructionsChanged) {
    if (nextInstructions === undefined) delete nextPayload.instructions;
    else nextPayload.instructions = nextInstructions;
  }
  return {
    payload: changed ? nextPayload : payload,
    changed,
    summary: {
      ...base,
      changed,
      matchedOps: matchedOpIds.size,
      unmatchedOps,
      deletedCount,
      modifiedCount,
      placeholderCount,
      strippedReasoningCount,
      insertedCount,
      earliestChangedIndex,
    },
  };
}
