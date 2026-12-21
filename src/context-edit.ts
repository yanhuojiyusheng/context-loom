import { createHash } from 'node:crypto';
import {
  type AppliedContextEditSummary,
  anchorKey,
  builtinContextPresets,
  type CachePaybackStatus,
  type ContextAnchor,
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
      parts.push(item);
      continue;
    }
    const part = object(item);
    const type = String(part.type ?? '');
    if (
      (type === 'text' || type === 'input_text' || type === 'output_text') &&
      typeof part.text === 'string'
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
  for (const key of ['reasoning', 'reasoning_content']) {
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
  if (typeof message.reasoning === 'string' && message.reasoning.length > 0) return true;
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0)
    return true;
  if (Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0) return true;
  if (Array.isArray(message.content)) {
    return message.content.some((block) => {
      const type = object(block).type;
      return type === 'thinking' || type === 'redacted_thinking';
    });
  }
  return false;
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

function replaceTextInContent(content: unknown, newText: string, textPartType = 'text'): unknown {
  if (typeof content === 'string' || content == null) return newText;
  if (!Array.isArray(content)) return newText;
  const preserved: unknown[] = [];
  let replaced = false;
  for (const item of content) {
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
  if (!replaced && (newText.length > 0 || preserved.length === 0)) {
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
    baselineRecordId?: string;
    modelCandidates?: readonly (string | null | undefined)[];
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
  const roles: string[] = [];
  const anchors: ContextAnchor[] = [];
  for (const msg of canonicalMessages) {
    const role = String(msg.role ?? 'assistant');
    if (leadingSystem && role !== 'system' && role !== 'developer') leadingSystem = false;
    const isToolOnlyUser =
      role === 'user' &&
      Array.isArray(msg.content) &&
      msg.content.length > 0 &&
      msg.content.every((b) => object(b).type === 'tool_result');
    roles.push(isToolOnlyUser ? 'tool' : role);
    anchors.push(canonicalMessageAnchor(msg, leadingSystem, seen, toolNameByCallId));
  }
  const { turnOf, totalTurns } = computeTurnNumbers(roles);

  const matchedOpIds = new Set<string>();
  const pairedDeleteCallIds = new Set<string>();
  const deletedCallsByMsg = new Map<number, Set<string>>();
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
        if (itemActions[i]?.status === 'unchanged') {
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
            pairedDeleteCallIds.add(callId);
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
            blockModifiedAdds++;
            itemActions[i] = {
              status: 'modified',
              opId: op.id,
              source: 'manual',
            };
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
      if (op.op === 'keep') {
        reasoningStrippedByMsg.delete(i);
        itemActions[i] = { status: 'unchanged', opId: op.id, source: 'manual', kept: true };
      } else if (op.op === 'delete') {
        itemActions[i] = { status: 'deleted', opId: op.id, source: 'manual', effectiveText: '' };
        if (anchor.kind === 'tool_result') pairedDeleteCallIds.add(anchor.callId);
        for (const callId of toolResultBlockIds(msg.content)) pairedDeleteCallIds.add(callId);
        for (const callId of toolResultBlockIds(workingContents[i]))
          pairedDeleteCallIds.add(callId);
        for (const call of calls) pairedDeleteCallIds.add(call.id);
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
        workingContents[i] = replaceTextInContent(workingContents[i], op.text, 'text');
        addModified(i, 1);
        blockChanged.add(i);
        itemActions[i] = {
          status: 'modified',
          opId: op.id,
          source: 'manual',
          effectiveText: extractVisibleText(workingContents[i]),
        };
      } else if (op.op === 'strip_reasoning') {
        if (hasReasoningBlock(msg)) {
          reasoningStrippedByMsg.add(i);
          if (itemActions[i]?.status === 'unchanged') {
            itemActions[i] = { status: 'reasoning-stripped', opId: op.id, source: 'manual' };
          }
        }
      }
    }
    // Check sub-block tool_call deletions on messages whose message anchor is text-based.
    if (itemActions[i]?.status !== 'deleted' && calls.length > 0) {
      for (const call of calls) {
        const callAnchor: ContextAnchor = { kind: 'tool_call', callId: call.id };
        if (anchorKey(callAnchor) === anchorKey(anchor)) continue;
        const callOps = byAnchor.get(anchorKey(callAnchor)) ?? [];
        for (const op of callOps) {
          if (op.op === 'delete') {
            matchedOpIds.add(op.id);
            pairedDeleteCallIds.add(call.id);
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
            itemActions[i] = { status: 'paired-deleted', source: 'manual', effectiveText: '' };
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
          itemActions[i] = { status: 'paired-deleted', source: 'manual', effectiveText: '' };
          continue;
        }
      } else if (anchor.kind === 'tool_result' && pairedDeleteCallIds.has(anchor.callId)) {
        itemActions[i] = { status: 'paired-deleted', source: 'manual', effectiveText: '' };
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
        if (droppedHere.length === calls.length && !effectiveTextNow.trim()) {
          itemActions[i] = { status: 'paired-deleted', source: 'manual', effectiveText: '' };
          continue;
        }
        cleanupModified = true;
      }
      if (cleanupModified) addModified(i, 1);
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
      deletedCount++;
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
      originalTokens,
      effectiveTokens,
      status: effectiveStatus,
      ...(act.opId ? { opId: act.opId } : {}),
      ...(act.source ? { source: act.source } : {}),
      ...(calls.length ? { pairedWithCallIds: calls.map((c) => c.id) } : {}),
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
    const afterList = inserts.get(anchorKey(anchor));
    if (!afterList) continue;
    for (const ins of afterList) {
      matchedOpIds.add(ins.id);
      const tok = approxTokens(ins.text);
      insertedTotalTokens += tok;
      if (i + 1 < anchors.length) {
        insertedInvalidatedTokens += tok;
      }
      const breakIndex = i + 1;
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
  },
): ContextRewriteResult {
  const settings = options.settings ?? defaultLoomSettings();
  const presets = options.presets ?? builtinContextPresets();
  const protocol = detectProtocol(payload);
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
    return rewriteAnthropic(payload, plan, rules, settings, baseSummary);
  }
  return rewriteOpenAiResponses(payload, plan, rules, settings, baseSummary);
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
  const anchors: ContextAnchor[] = [];
  const roles: string[] = [];
  for (const msg of messages) {
    const role = String(msg.role ?? 'assistant');
    if (leadingSystem && role !== 'system' && role !== 'developer') leadingSystem = false;
    roles.push(role);
    anchors.push(canonicalMessageAnchor(msg, leadingSystem, seen, toolNameByCallId));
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
          delete msg.reasoning_details;
          addStripped(i, 1);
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
        const text = extractVisibleText(msg.content);
        const tokens = approxTokens(text);
        const placeholderText =
          op.text !== undefined
            ? op.text
            : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                name: anchor.kind === 'tool_result' ? anchor.toolName : undefined,
                tokens,
              });
        msg.content = replaceTextInContent(msg.content, placeholderText, 'text');
        addPlaceholder(i, 1);
        markChange(i);
      } else if (op.op === 'replace_text') {
        msg.content = replaceTextInContent(msg.content, op.text, 'text');
        addModified(i, 1);
        markChange(i);
      } else if (op.op === 'strip_reasoning') {
        if (hasReasoningBlock(msg)) {
          delete msg.reasoning;
          delete msg.reasoning_content;
          delete msg.reasoning_details;
          addStripped(i, 1);
          markChange(i);
        }
      }
    }
    // Sub-block tool_call deletions on assistant messages that also have text.
    if (!deletedIndices.has(i)) {
      for (const call of extractToolCallIds(msg)) {
        const callAnchor: ContextAnchor = { kind: 'tool_call', callId: call.id };
        if (anchorKey(callAnchor) === anchorKey(anchor)) continue;
        for (const op of byAnchor.get(anchorKey(callAnchor)) ?? []) {
          if (op.op === 'delete') {
            matchedOpIds.add(op.id);
            dropCallIds.add(call.id);
            markChange(i);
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

  const nextMessages: Record<string, unknown>[] = [];
  for (let i = 0; i < messages.length; i++) {
    const anchor = anchors[i] as ContextAnchor;
    if (!deletedIndices.has(i)) nextMessages.push(messages[i] as Record<string, unknown>);
    // System-anchored inserts are not consumed by the protocol rewriters.
    const afterInserts = anchor.kind === 'system' ? undefined : inserts.get(anchorKey(anchor));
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
      nextSystem = replaceTextInContent(payload.system, op.text, 'text');
      systemChanged = true;
      systemModifiedCount++;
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
      nextSystem = replaceTextInContent(payload.system, text, 'text');
      systemChanged = true;
      systemPlaceholderCount++;
      markChange(0);
    }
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

  const deletedMessages = new Set<number>();
  const dropCallIds = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as Record<string, unknown>;
    const anchor = msgAnchors[i] as ContextAnchor;
    const turn = turnOf[i] ?? -1;
    const age = turn < 0 ? 0 : totalTurns - 1 - turn;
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
              removedBlocks++;
              blocksChanged = true;
              blockHandled = true;
              markChange(i + indexOffset);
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
              markChange(i + indexOffset);
            } else if (op.op === 'replace_text') {
              entry.content = replaceTextInContent(entry.content, op.text, 'text');
              addModified(i, 1);
              blocksChanged = true;
              blockHandled = true;
              markChange(i + indexOffset);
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
                  markChange(i + indexOffset);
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
        msg.content = nextBlocks;
        if (nextBlocks.length === 0) {
          deletedMessages.add(i);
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
          if (Array.isArray(msg.content)) {
            msg.content = msg.content.filter((b) => {
              const type = object(b).type;
              return type !== 'thinking' && type !== 'redacted_thinking';
            });
            addStripped(i, 1);
            markChange(i + indexOffset);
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
        for (const call of extractToolCallIds(msg)) dropCallIds.add(call.id);
        markChange(i + indexOffset);
      } else if (op.op === 'replace_text') {
        msg.content = replaceTextInContent(msg.content, op.text, 'text');
        addModified(i, 1);
        markChange(i + indexOffset);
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
        markChange(i + indexOffset);
      } else if (op.op === 'strip_reasoning') {
        if (Array.isArray(msg.content) && hasReasoningBlock(msg)) {
          msg.content = msg.content.filter((b) => {
            const type = object(b).type;
            return type !== 'thinking' && type !== 'redacted_thinking';
          });
          addStripped(i, 1);
          markChange(i + indexOffset);
        }
      }
    }
    // Sub-block tool_use deletions on assistant messages that also contain text blocks.
    if (!deletedMessages.has(i)) {
      for (const call of extractToolCallIds(msg)) {
        const callAnchor: ContextAnchor = { kind: 'tool_call', callId: call.id };
        if (anchorKey(callAnchor) === anchorKey(anchor)) continue;
        for (const op of byAnchor.get(anchorKey(callAnchor)) ?? []) {
          if (op.op === 'delete') {
            matchedOpIds.add(op.id);
            dropCallIds.add(call.id);
            markChange(i + indexOffset);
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
        for (const callId of removedResultIds) dropBlockPlaceholder(i, callId);
        markChange(i + indexOffset);
        const hasNonThinking = remaining.some((b) => {
          const type = object(b).type;
          return type !== 'thinking' && type !== 'redacted_thinking';
        });
        if (remaining.length === 0 || !hasNonThinking) {
          deletedMessages.add(i);
        } else {
          msg.content = remaining;
          addModified(i, 1);
        }
      }
    }
  }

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
    const afterInserts = inserts.get(anchorKey(msgAnchors[i] as ContextAnchor));
    if (afterInserts) {
      for (const ins of afterInserts) {
        matchedOpIds.add(ins.id);
        rawFinal.push({ role: ins.role === 'system' ? 'user' : ins.role, content: ins.text });
        insertedCount++;
        markChange(i + 1 + indexOffset);
      }
    }
  }
  const tailInserts = inserts.get('tail');
  if (tailInserts) {
    for (const ins of tailInserts) {
      matchedOpIds.add(ins.id);
      rawFinal.push({ role: ins.role === 'system' ? 'user' : ins.role, content: ins.text });
      insertedCount++;
      markChange(messages.length + indexOffset);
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
      deletedCount++;
      continue;
    }
    modifiedCount += messageModified.get(i) ?? 0;
    placeholderCount += messagePlaceholder.get(i) ?? 0;
    strippedReasoningCount += messageStripped.get(i) ?? 0;
  }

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

function rewriteOpenAiResponses(
  payload: Record<string, unknown>,
  plan: ContextEditPlan,
  rules: readonly ContextPresetRule[],
  settings: LoomSettings,
  base: AppliedContextEditSummary,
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
      systemModifiedCount++;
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

  const rawInput = Array.isArray(payload.input)
    ? payload.input
    : typeof payload.input === 'string'
      ? [{ type: 'message', role: 'user', content: payload.input }]
      : [];
  const items = rawInput.map((item) => ({ ...object(item) }));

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

  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Record<string, unknown>;
    const anchor = anchors[i] as ContextAnchor;
    const manualList = byAnchor.get(anchorKey(anchor)) ?? [];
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
        const visibleText =
          item.type === 'function_call_output'
            ? typeof item.output === 'string'
              ? item.output
              : extractVisibleText(item.output)
            : extractVisibleText(item.content);
        const text =
          op.text !== undefined
            ? op.text
            : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                name: anchor.kind === 'tool_result' ? anchor.toolName : undefined,
                tokens: approxTokens(visibleText),
              });
        if (item.type === 'function_call_output') {
          item.output = text;
        } else if (item.type === 'reasoning' || item.type === 'function_call') {
          placeholderMessages.set(i, text);
        } else {
          const partType = item.role === 'assistant' ? 'output_text' : 'input_text';
          item.content = replaceTextInContent(item.content, text, partType);
        }
        addPlaceholder(i, 1);
        markChange(i + indexOffset);
      } else if (op.op === 'replace_text') {
        if (item.type === 'function_call_output') {
          item.output = op.text;
        } else if (item.type === 'reasoning' || item.type === 'function_call') {
          placeholderMessages.set(i, op.text);
        } else {
          const partType = item.role === 'assistant' ? 'output_text' : 'input_text';
          item.content = replaceTextInContent(item.content, op.text, partType);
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
        deletedIndices.add(i);
        markChange(i + indexOffset);
      }
    }
  }

  const nextInput: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i++) {
    const anchor = anchors[i] as ContextAnchor;
    if (!deletedIndices.has(i)) {
      if (!strippedIndices.has(i)) {
        nextInput.push(items[i] as Record<string, unknown>);
      }
      const placeholderMessage = placeholderMessages.get(i);
      if (placeholderMessage !== undefined && placeholderMessage.length > 0) {
        nextInput.push({ type: 'message', role: 'assistant', content: placeholderMessage });
      }
    }
    const afterInserts = anchor.kind === 'system' ? undefined : inserts.get(anchorKey(anchor));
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
