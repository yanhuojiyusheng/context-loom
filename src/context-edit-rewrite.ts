import {
  approxTokens,
  canonicalMessageAnchor,
  compactSystemContent,
  computeTurnNumbers,
  detectProtocol,
  extractToolCallIds,
  extractVisibleText,
  formatPlaceholderText,
  hasOnlyReasoningBlocks,
  hasReasoningBlock,
  hasToolResultContent,
  indexManualOps,
  isEmptyMessageContent,
  isToolResultOnlyMessage,
  placeholderMessageContent,
  placeholderToolResultBlocks,
  replaceSystemContent,
  replaceTextInContent,
  resolveActiveRules,
  resolveEditBaselineSource,
  stripAnthropicReasoning,
  toolResultBlockIds,
} from './context-edit-anchors.ts';
import { rewriteOpenAiResponses } from './context-edit-responses.ts';
import {
  type AppliedContextEditSummary,
  anchorKey,
  builtinContextPresets,
  type ContextAnchor,
  type ContextBaseline,
  type ContextEditOp,
  type ContextEditPlan,
  type ContextPreset,
  type ContextPresetRule,
  type ContextRewriteResult,
  defaultLoomSettings,
  type LoomSettings,
} from './context-edit-types.ts';
import { object } from './protocol.ts';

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
