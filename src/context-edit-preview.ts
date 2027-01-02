import {
  approxTokens,
  canonicalMessageAnchor,
  cloneContent,
  computeTurnNumbers,
  extractReasoningText,
  extractToolCallIds,
  extractVisibleText,
  formatPlaceholderText,
  hasCompositePiAnchor,
  hasOnlyReasoningBlocks,
  hasReasoningBlock,
  hasToolResultContent,
  indexManualOps,
  isEmptyMessageContent,
  isToolResultBlock,
  isToolResultOnlyMessage,
  placeholderToolResultBlocks,
  replaceSystemContent,
  replaceTextInContent,
  resolveActiveRules,
  resolveEditBaselineSource,
  toolResultBlockIds,
} from './context-edit-anchors.ts';
import { shouldUseGroupedResponsesRewrite } from './context-edit-responses.ts';
import {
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
  defaultLoomSettings,
  type LoomSettings,
} from './context-edit-types.ts';
import { resolveEffectiveRates } from './cost.ts';
import { object } from './protocol.ts';
import { isResponsesReasoningMessage, isResponsesUnknownInputMessage } from './responses.ts';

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
