import {
  approxTokens,
  canonicalMessageAnchor,
  compactSystemContent,
  computeTurnNumbers,
  extractToolCallIds,
  extractVisibleText,
  formatPlaceholderText,
  hasCompositePiAnchor,
  hashCanonicalText,
  hasReasoningBlock,
  indexManualOps,
  isEmptyMessageContent,
  placeholderMessageContent,
  replaceSystemContent,
  replaceTextInContent,
  resolveEditBaselineSource,
} from './context-edit-anchors.ts';
import {
  type AppliedContextEditSummary,
  anchorKey,
  type ContextAnchor,
  type ContextBaseline,
  type ContextEditOp,
  type ContextEditPlan,
  type ContextPresetRule,
  type ContextRewriteResult,
  type LoomSettings,
} from './context-edit-types.ts';
import { object } from './protocol.ts';
import { isResponsesUnknownInputItem } from './responses.ts';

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

export function shouldUseGroupedResponsesRewrite(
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

export function rewriteOpenAiResponsesGrouped(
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

export function rewriteOpenAiResponses(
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
