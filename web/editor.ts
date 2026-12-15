import { addClass, api, confirmDialog, node, removeClass, showToast } from './dom.js';
import { formatTokens, object } from './format.js';
import type {
  AppliedContextEditSummary,
  BlockSelectUnit,
  ContextAnchor,
  ContextEditCardAction,
  ContextEditOp,
  ContextEditPlan,
  ContextEditPreviewItem,
  ContextEditRenderHooks,
  RequestEditDiffResponse,
  SessionContextEditResponse,
} from './types.js';

let currentSessionId: string | null = null;
let editorData: SessionContextEditResponse | null = null;
let previewOnly = false;
let busy = false;
let loadSeq = 0;
let activeInlineEditors = 0;

/** Currently checked selectable units (rounds/messages/sub-blocks). */
const selectedUnits = new Map<string, BlockSelectUnit>();
/** All selectable units indexed by message index for the active baseline. */
let messageUnitIndex = new Map<number, BlockSelectUnit[]>();
/** Registered checkbox bindings on screen for 0ms tri-state sync without DOM rebuilds. */
let checkboxBindings: Array<{
  unitIds: string[];
  checkbox: HTMLInputElement;
  host?: HTMLElement | undefined;
}> = [];
/** Live references inside the sticky selection bar for instant count updates. */
let selectionSummaryEl: HTMLElement | null = null;
let deleteSelectedBtnEl: HTMLButtonElement | null = null;
let clearSelectionBtnEl: HTMLButtonElement | null = null;

export const editorEnv = {
  onBadgeUpdate: (_info: { enabled: boolean; activeOps: number; draftDirty: boolean }): void => {},
  onRedraw: (): void => {},
  onExitToConversation: (): void => {},
};

const SYSTEM_MARKER_RE =
  /<(skills|available_skills|project_context|project_instructions|mcp|mcp_servers|mcp_instructions|plugin|plugins|plugin_message|plugin_reference)(?:\s+[^<>]*?)?>[\s\S]*?<\/\1>/g;

function anchorKey(anchor: ContextAnchor | { kind: 'tail' }): string {
  switch (anchor.kind) {
    case 'system':
      return 'system';
    case 'tail':
      return 'tail';
    case 'tool_result':
      return `tool_result:${anchor.callId}`;
    case 'tool_call':
      return `tool_call:${anchor.callId}`;
    case 'message':
      return `message:${anchor.role}:${anchor.contentHash}:${anchor.occurrence}`;
  }
}

function makeOpId(): string {
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function plansEqual(a: ContextEditPlan, b: ContextEditPlan): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function notifyBadge(data: SessionContextEditResponse | null): void {
  if (!data) {
    editorEnv.onBadgeUpdate({ enabled: false, activeOps: 0, draftDirty: false });
    return;
  }
  const { state } = data;
  const activeOps = state.active.ops.length + state.active.presetIds.length;
  const draftDirty = !plansEqual(state.draft, state.active);
  editorEnv.onBadgeUpdate({ enabled: state.enabled, activeOps, draftDirty });
}

/** Pause 2s Pi Current polling redraws while the user has active selections or an open inline editor. */
export function isInlineEditing(): boolean {
  return selectedUnits.size > 0 || activeInlineEditors > 0;
}

export function clearEditSelection(): void {
  selectedUnits.clear();
  activeInlineEditors = 0;
  previewOnly = false;
}

export function getSessionEditData(): SessionContextEditResponse | null {
  return editorData;
}

export async function loadSessionEditState(
  sessionId: string,
  options: { silent?: boolean; redraw?: boolean } = {},
): Promise<void> {
  currentSessionId = sessionId;
  const seq = ++loadSeq;
  try {
    const data = await api<SessionContextEditResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/context-edit`,
    );
    if (seq !== loadSeq || currentSessionId !== sessionId) return;
    editorData = data;
    notifyBadge(data);
    if (options.redraw !== false) editorEnv.onRedraw();
  } catch (error) {
    if (!options.silent) {
      showToast(`读取编辑状态失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

async function mutateDraft(nextPlan: ContextEditPlan, toastText?: string): Promise<boolean> {
  if (!currentSessionId || busy) return false;
  busy = true;
  try {
    const data = await api<SessionContextEditResponse>(
      `/api/sessions/${encodeURIComponent(currentSessionId)}/context-edit`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plan: nextPlan }),
      },
    );
    editorData = data;
    selectedUnits.clear();
    activeInlineEditors = 0;
    notifyBadge(data);
    editorEnv.onRedraw();
    if (toastText) showToast(toastText);
    return true;
  } catch (error) {
    showToast(`保存草稿失败：${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    busy = false;
  }
}

async function runEditAction(
  action: 'apply' | 'toggle' | 'reset',
  body?: Record<string, unknown>,
  toastText?: string,
): Promise<void> {
  if (!currentSessionId || busy) return;
  busy = true;
  try {
    const data = await api<SessionContextEditResponse>(
      `/api/sessions/${encodeURIComponent(currentSessionId)}/context-edit/${action}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      },
    );
    editorData = data;
    selectedUnits.clear();
    notifyBadge(data);
    editorEnv.onRedraw();
    if (toastText) showToast(toastText);
  } catch (error) {
    showToast(`操作失败：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    busy = false;
  }
}

function extractToolCalls(message: Record<string, unknown>): Array<{ id: string; name: string }> {
  const calls: Array<{ id: string; name: string }> = [];
  if (Array.isArray(message.tool_calls)) {
    for (const raw of message.tool_calls) {
      const obj = object(raw);
      const id = typeof obj?.id === 'string' ? obj.id : '';
      const fn = object(obj?.function);
      const name = typeof fn?.name === 'string' ? fn.name : 'tool';
      if (id) calls.push({ id, name });
    }
  }
  if (Array.isArray(message.content)) {
    for (const raw of message.content) {
      const obj = object(raw);
      if (obj?.type === 'tool_use' && typeof obj.id === 'string' && obj.id) {
        calls.push({ id: obj.id, name: typeof obj.name === 'string' ? obj.name : 'tool' });
      }
    }
  }
  return calls;
}

/**
 * Compute all currently selectable (non-deleted) block units for a given message.
 * Mirrors the exact visual blocks rendered by `renderMessage`.
 */
export function selectableUnitsForMessage(
  message: Record<string, unknown>,
  index: number,
  preview: ContextEditPreviewItem | undefined,
): BlockSelectUnit[] {
  if (!preview || preview.status === 'deleted' || preview.status === 'paired-deleted') return [];
  const role = String(message.role ?? 'assistant');

  // System message with explicit marker sections (<skills>, <mcp>, <project_context>, etc.)
  if ((role === 'system' || role === 'developer') && typeof message.content === 'string') {
    const text = preview.status === 'modified' ? preview.effectiveText : message.content;
    const matches = Array.from(text.matchAll(SYSTEM_MARKER_RE));
    if (matches.length > 0) {
      const units: BlockSelectUnit[] = [];
      let offset = 0;
      for (const m of matches) {
        if (m.index > offset) {
          const span = text.slice(offset, m.index);
          if (span.trim()) {
            units.push({
              id: `m:${index}:sec:${offset}:${m.index}`,
              kind: 'system_section',
              messageIndex: index,
              start: offset,
              end: m.index,
              label: '系统提示词',
              tokens: Math.max(1, Math.round(span.length / 4)),
            });
          }
        }
        const tag = m[1] ?? 'section';
        const end = m.index + m[0].length;
        units.push({
          id: `m:${index}:sec:${m.index}:${end}`,
          kind: 'system_section',
          messageIndex: index,
          start: m.index,
          end,
          label: tag,
          tokens: Math.max(1, Math.round(m[0].length / 4)),
        });
        offset = end;
      }
      if (offset < text.length && text.slice(offset).trim()) {
        units.push({
          id: `m:${index}:sec:${offset}:${text.length}`,
          kind: 'system_section',
          messageIndex: index,
          start: offset,
          end: text.length,
          label: '系统提示词',
          tokens: Math.max(1, Math.round((text.length - offset) / 4)),
        });
      }
      if (units.length > 1) return units;
    }
  }

  // Multi-part assistant message (thinking / text / tool calls)
  const calls = extractToolCalls(message);
  const deletedCalls = new Set(preview.deletedCallIds ?? []);
  const activeCalls = calls.filter((c) => !deletedCalls.has(c.id));
  const hasActiveThinking = preview.hasReasoning && !preview.reasoningStripped;
  const hasActiveText = preview.effectiveText.trim().length > 0 && !preview.textCleared;
  const partCount = (hasActiveThinking ? 1 : 0) + (hasActiveText ? 1 : 0) + activeCalls.length;

  if (role === 'assistant' && partCount > 1) {
    const units: BlockSelectUnit[] = [];
    const perPartEst = Math.max(1, Math.round(preview.effectiveTokens / partCount));
    if (hasActiveThinking) {
      units.push({
        id: `m:${index}:thinking`,
        kind: 'thinking',
        messageIndex: index,
        label: '思考',
        tokens: perPartEst,
      });
    }
    if (hasActiveText) {
      units.push({
        id: `m:${index}:text`,
        kind: 'text',
        messageIndex: index,
        label: '文本',
        tokens: perPartEst,
      });
    }
    for (const call of activeCalls) {
      units.push({
        id: `m:${index}:call:${call.id}`,
        kind: 'call',
        messageIndex: index,
        callId: call.id,
        label: `工具调用 ${call.name}`,
        tokens: perPartEst,
      });
    }
    return units;
  }

  // Single-unit message (user, tool output, single-block assistant/system)
  return [
    {
      id: `m:${index}:whole`,
      kind: 'message',
      messageIndex: index,
      label: preview.isToolResult
        ? `工具结果 ${preview.toolName ?? ''}`.trim()
        : role === 'user'
          ? '用户消息'
          : role === 'system' || role === 'developer'
            ? '系统指令'
            : '助手消息',
      tokens: preview.effectiveTokens,
    },
  ];
}

function syncCheckboxBinding(binding: {
  unitIds: string[];
  checkbox: HTMLInputElement;
  host?: HTMLElement | undefined;
}): void {
  const { unitIds, checkbox, host } = binding;
  if (!unitIds.length) {
    checkbox.checked = false;
    checkbox.indeterminate = false;
    checkbox.disabled = true;
    if (host) removeClass(host, 'is-edit-selected');
    return;
  }
  checkbox.disabled = false;
  let checkedCount = 0;
  for (const id of unitIds) {
    if (selectedUnits.has(id)) checkedCount++;
  }
  checkbox.checked = checkedCount === unitIds.length;
  checkbox.indeterminate = checkedCount > 0 && checkedCount < unitIds.length;
  if (host) {
    if (checkedCount > 0) addClass(host, 'is-edit-selected');
    else removeClass(host, 'is-edit-selected');
  }
}

function syncSelectionUI(): void {
  for (const binding of checkboxBindings) {
    syncCheckboxBinding(binding);
  }
  const count = selectedUnits.size;
  const affectedMessages = new Set<number>();
  let estTokens = 0;
  for (const unit of selectedUnits.values()) {
    affectedMessages.add(unit.messageIndex);
    estTokens += unit.tokens;
  }
  if (selectionSummaryEl) {
    selectionSummaryEl.textContent =
      count === 0
        ? '勾选「轮次 / 消息 / 子块」批量删除，或双击任意文本块进入行内编辑'
        : `已选中 ${count} 个块（涉及 ${affectedMessages.size} 条消息，预计可删 ≈ ${formatTokens(estTokens)} tok）`;
  }
  if (deleteSelectedBtnEl) {
    deleteSelectedBtnEl.disabled = count === 0;
    deleteSelectedBtnEl.textContent = count > 0 ? `删除所选 (${count})` : '删除所选';
  }
  if (clearSelectionBtnEl) {
    clearSelectionBtnEl.disabled = count === 0;
  }
}

function toggleUnits(units: BlockSelectUnit[], select: boolean): void {
  for (const unit of units) {
    if (select) selectedUnits.set(unit.id, unit);
    else selectedUnits.delete(unit.id);
  }
  syncSelectionUI();
}

function deleteSelectedUnits(): void {
  if (!editorData || selectedUnits.size === 0) return;
  const byMessage = new Map<number, BlockSelectUnit[]>();
  for (const unit of selectedUnits.values()) {
    const list = byMessage.get(unit.messageIndex) ?? [];
    list.push(unit);
    byMessage.set(unit.messageIndex, list);
  }
  const previewByIndex = new Map(editorData.preview.items.map((item) => [item.index, item]));
  let nextOps: ContextEditOp[] = [...editorData.state.draft.ops];
  let added = 0;

  for (const [msgIndex, chosen] of byMessage.entries()) {
    const preview = previewByIndex.get(msgIndex);
    if (!preview) continue;
    const allUnits = messageUnitIndex.get(msgIndex) ?? [];
    const wholeMessageSelected =
      chosen.some((u) => u.kind === 'message') ||
      (allUnits.length > 0 && allUnits.every((u) => chosen.some((c) => c.id === u.id)));

    if (wholeMessageSelected) {
      const aKey = anchorKey(preview.anchor);
      nextOps = nextOps.filter((op) => op.op === 'insert_after' || anchorKey(op.anchor) !== aKey);
      nextOps.push({ id: makeOpId(), op: 'delete', anchor: preview.anchor });
      added++;
      continue;
    }

    // Sub-block deletions inside this message
    const sections = chosen.filter(
      (u): u is Extract<BlockSelectUnit, { kind: 'system_section' }> => u.kind === 'system_section',
    );
    if (sections.length > 0) {
      const baseText = preview.status === 'modified' ? preview.effectiveText : preview.originalText;
      const sorted = [...sections].sort((a, b) => a.start - b.start);
      let cursor = 0;
      const keptParts: string[] = [];
      for (const sec of sorted) {
        if (sec.start > cursor) keptParts.push(baseText.slice(cursor, sec.start));
        cursor = Math.max(cursor, sec.end);
      }
      if (cursor < baseText.length) keptParts.push(baseText.slice(cursor));
      const nextText = keptParts.join('').trim();
      const aKey = anchorKey(preview.anchor);
      nextOps = nextOps.filter(
        (op) => !(op.op === 'replace_text' && anchorKey(op.anchor) === aKey),
      );
      if (!nextText) {
        nextOps = nextOps.filter((op) => op.op === 'insert_after' || anchorKey(op.anchor) !== aKey);
        nextOps.push({ id: makeOpId(), op: 'delete', anchor: preview.anchor });
      } else {
        nextOps.push({
          id: makeOpId(),
          op: 'replace_text',
          anchor: preview.anchor,
          text: nextText,
        });
      }
      added += sections.length;
    }

    for (const unit of chosen) {
      if (unit.kind === 'thinking') {
        const aKey = anchorKey(preview.anchor);
        nextOps = nextOps.filter(
          (op) => !(op.op === 'strip_reasoning' && anchorKey(op.anchor) === aKey),
        );
        nextOps.push({ id: makeOpId(), op: 'strip_reasoning', anchor: preview.anchor });
        added++;
      } else if (unit.kind === 'call') {
        const callAnchor: ContextAnchor = { kind: 'tool_call', callId: unit.callId };
        const cKey = anchorKey(callAnchor);
        nextOps = nextOps.filter((op) => op.op === 'insert_after' || anchorKey(op.anchor) !== cKey);
        nextOps.push({ id: makeOpId(), op: 'delete', anchor: callAnchor });
        added++;
      } else if (unit.kind === 'text') {
        const aKey = anchorKey(preview.anchor);
        nextOps = nextOps.filter(
          (op) => !(op.op === 'replace_text' && anchorKey(op.anchor) === aKey),
        );
        nextOps.push({ id: makeOpId(), op: 'replace_text', anchor: preview.anchor, text: '' });
        added++;
      }
    }
  }

  if (added === 0) return;
  const totalSelected = selectedUnits.size;
  void mutateDraft(
    { ...editorData.state.draft, ops: nextOps },
    `已删除所选 ${totalSelected} 个块（草稿已保存）`,
  );
}

function handleCardAction(action: ContextEditCardAction): Promise<boolean> {
  if (!editorData) return Promise.resolve(false);
  const previewByIndex = new Map(editorData.preview.items.map((item) => [item.index, item]));
  const draft = editorData.state.draft;

  if (action.kind === 'revert_round') {
    const keysToDrop = new Set<string>();
    const callIdsToDrop = new Set<string>();
    for (const idx of action.messageIndexes) {
      const p = previewByIndex.get(idx);
      if (!p) continue;
      keysToDrop.add(anchorKey(p.anchor));
      if (p.callId) callIdsToDrop.add(p.callId);
      for (const cid of p.pairedWithCallIds ?? []) callIdsToDrop.add(cid);
    }
    const nextOps = draft.ops.filter((op) => {
      if (op.op === 'insert_after') return true;
      if (keysToDrop.has(anchorKey(op.anchor))) return false;
      if (
        (op.anchor.kind === 'tool_call' || op.anchor.kind === 'tool_result') &&
        callIdsToDrop.has(op.anchor.callId)
      )
        return false;
      return true;
    });
    return mutateDraft({ ...draft, ops: nextOps }, '已撤销该轮的全部改动');
  }

  const preview = previewByIndex.get(action.messageIndex);
  if (!preview) return Promise.resolve(false);
  const aKey = anchorKey(preview.anchor);

  if (action.kind === 'revert_message') {
    const callIds = new Set<string>([
      ...(preview.callId ? [preview.callId] : []),
      ...(preview.pairedWithCallIds ?? []),
    ]);
    const nextOps = draft.ops.filter((op) => {
      if (op.op === 'insert_after') return true;
      if (anchorKey(op.anchor) === aKey) return false;
      if (
        (op.anchor.kind === 'tool_call' || op.anchor.kind === 'tool_result') &&
        callIds.has(op.anchor.callId)
      )
        return false;
      return true;
    });
    return mutateDraft({ ...draft, ops: nextOps }, '已恢复该消息');
  }

  if (action.kind === 'revert_thinking') {
    const nextOps = draft.ops.filter(
      (op) => !(op.op === 'strip_reasoning' && anchorKey(op.anchor) === aKey),
    );
    return mutateDraft({ ...draft, ops: nextOps }, '已恢复思考块');
  }

  if (action.kind === 'revert_call') {
    const nextOps = draft.ops.filter((op) => {
      if (op.op === 'insert_after') return true;
      return !(
        (op.anchor.kind === 'tool_call' || op.anchor.kind === 'tool_result') &&
        op.anchor.callId === action.callId
      );
    });
    return mutateDraft({ ...draft, ops: nextOps }, '已恢复工具调用块');
  }

  if (action.kind === 'revert_text') {
    const nextOps = draft.ops.filter(
      (op) => !(op.op === 'replace_text' && anchorKey(op.anchor) === aKey),
    );
    return mutateDraft({ ...draft, ops: nextOps }, '已恢复文本块');
  }

  if (action.kind === 'replace_text') {
    const nextOps = draft.ops.filter(
      (op) =>
        !((op.op === 'replace_text' || op.op === 'placeholder') && anchorKey(op.anchor) === aKey),
    );
    if (action.text === preview.originalText) {
      return mutateDraft({ ...draft, ops: nextOps }, '已恢复原内容');
    }
    nextOps.push({ id: makeOpId(), op: 'replace_text', anchor: preview.anchor, text: action.text });
    return mutateDraft({ ...draft, ops: nextOps }, '已保存内容修改（草稿已保存）');
  }

  if (action.kind === 'replace_section') {
    const baseText = preview.status === 'modified' ? preview.effectiveText : preview.originalText;
    const s = Math.max(0, Math.min(action.start, baseText.length));
    const e = Math.max(s, Math.min(action.end, baseText.length));
    const nextText = baseText.slice(0, s) + action.text + baseText.slice(e);
    let nextOps = draft.ops.filter(
      (op) => !(op.op === 'replace_text' && anchorKey(op.anchor) === aKey),
    );
    if (nextText === preview.originalText) {
      return mutateDraft({ ...draft, ops: nextOps }, '已恢复原内容');
    }
    if (!nextText.trim()) {
      nextOps = nextOps.filter((op) => op.op === 'insert_after' || anchorKey(op.anchor) !== aKey);
      nextOps.push({ id: makeOpId(), op: 'delete', anchor: preview.anchor });
      return mutateDraft({ ...draft, ops: nextOps }, '已清空并删除该指令（草稿已保存）');
    }
    nextOps.push({ id: makeOpId(), op: 'replace_text', anchor: preview.anchor, text: nextText });
    return mutateDraft({ ...draft, ops: nextOps }, '已保存内容修改（草稿已保存）');
  }

  return Promise.resolve(false);
}

/**
 * Create render hooks passed straight into `renderContext` so Pi Current renders its native
 * rich turns and blocks with tri-state hierarchical checkboxes and batch deletion.
 */
export function createContextEditRenderHooks(
  messages: readonly Record<string, unknown>[],
): ContextEditRenderHooks | undefined {
  checkboxBindings = [];
  messageUnitIndex = new Map();
  activeInlineEditors = 0;
  if (!editorData) return undefined;
  const { state, preview } = editorData;
  const itemsByIndex = new Map<number, ContextEditPreviewItem>();
  if (preview.items.length === messages.length) {
    for (const item of preview.items) itemsByIndex.set(item.index, item);
  }
  const validUnitIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const units = selectableUnitsForMessage(messages[i] ?? {}, i, itemsByIndex.get(i));
    messageUnitIndex.set(i, units);
    for (const u of units) validUnitIds.add(u.id);
  }
  // Drop stale selections whose underlying unit was just deleted or changed.
  for (const id of [...selectedUnits.keys()]) {
    if (!validUnitIds.has(id)) selectedUnits.delete(id);
  }

  return {
    active: true,
    previewOnly,
    itemsByIndex,
    draftOps: state.draft.ops,
    isUnitSelected: (unitId) => selectedUnits.has(unitId),
    toggleUnits,
    registerCheckbox: (unitIds, checkbox, host) => {
      const binding = { unitIds, checkbox, host };
      checkboxBindings.push(binding);
      syncCheckboxBinding(binding);
    },
    setInlineEditing: (editing) => {
      activeInlineEditors = Math.max(0, activeInlineEditors + (editing ? 1 : -1));
    },
    onAction: handleCardAction,
  };
}

export function getSelectableUnitsForIndexes(indexes: readonly number[]): BlockSelectUnit[] {
  const out: BlockSelectUnit[] = [];
  for (const idx of indexes) {
    const units = messageUnitIndex.get(idx);
    if (units) out.push(...units);
  }
  return out;
}

/**
 * Build the sticky selection-and-delete toolbar rendered directly at the top of Edit Mode.
 */
export function buildPiCurrentEditPanel(): HTMLElement | null {
  selectionSummaryEl = null;
  deleteSelectedBtnEl = null;
  clearSelectionBtnEl = null;

  if (!editorData) return null;
  const { state, settings, preview } = editorData;
  const draft = state.draft;
  const draftDirty = !plansEqual(state.draft, state.active);
  const hasDraftEdits = draft.ops.length > 0 || draft.presetIds.length > 0;
  const hasActiveEdits = state.active.ops.length > 0 || state.active.presetIds.length > 0;

  const bar = node('section', undefined, 'editor-bar');

  // Row 1: Status + Token stats + Apply / Pause / Clear
  const topRow = node('div', undefined, 'editor-bar-top');
  const statusGroup = node('div', undefined, 'editor-status-group');
  const statusText = !hasActiveEdits
    ? hasDraftEdits
      ? '草稿未应用'
      : '编辑模式'
    : state.enabled
      ? draftDirty
        ? `已启用 v${state.activeRevision} · 有未应用草稿`
        : `已启用 v${state.activeRevision}（下次请求生效）`
      : `已暂停 v${state.activeRevision}`;
  const statusCls = state.enabled
    ? draftDirty
      ? 'editor-pill is-warn'
      : 'editor-pill is-ok'
    : hasDraftEdits
      ? 'editor-pill is-warn'
      : 'editor-pill is-accent';
  statusGroup.append(node('span', statusText, statusCls));

  const deltaSign = preview.tokenDelta > 0 ? '+' : '';
  const deltaCls =
    preview.tokenDelta < 0
      ? 'editor-metric-delta is-save'
      : preview.tokenDelta > 0
        ? 'editor-metric-delta is-grow'
        : 'editor-metric-delta';
  const tokenMetric = node('span', undefined, 'editor-metric');
  tokenMetric.append(
    `正文 Token：${formatTokens(preview.totalOriginalTokens)} → ${formatTokens(preview.totalEffectiveTokens)} `,
    node(
      'strong',
      preview.tokenDelta === 0 ? '' : `（≈ ${deltaSign}${formatTokens(preview.tokenDelta)}）`,
      deltaCls,
    ),
  );
  statusGroup.append(tokenMetric);

  if (preview.earliestChangedIndex !== null) {
    statusGroup.append(
      node(
        'span',
        `缓存前缀变动起点：第 ${preview.earliestChangedIndex + 1} 条`,
        'editor-metric editor-cache-hint',
      ),
    );
  }
  if (settings.pi.writebackEnabled) {
    statusGroup.append(
      node(
        'span',
        `Pi 落盘门禁已开（${settings.pi.writebackMode === 'append-edit' ? '扩展追加' : '另存分支'}）`,
        'editor-pill is-warn',
      ),
    );
  }

  const actions = node('div', undefined, 'editor-actions');
  const applyBtn = node(
    'button',
    draftDirty || !state.enabled ? '应用到下一次请求' : '已同步生效',
    'btn-primary',
  ) as HTMLButtonElement;
  applyBtn.type = 'button';
  applyBtn.disabled = (!draftDirty && state.enabled) || (!hasDraftEdits && !hasActiveEdits);
  applyBtn.addEventListener('click', () => {
    void runEditAction('apply', {}, '已应用，将从下一次模型请求生效');
  });

  const toggleBtn = node('button', state.enabled ? '暂停生效' : '恢复生效') as HTMLButtonElement;
  toggleBtn.type = 'button';
  toggleBtn.hidden = !hasActiveEdits;
  toggleBtn.addEventListener('click', () => {
    void runEditAction(
      'toggle',
      { enabled: !state.enabled },
      state.enabled ? '已暂停编辑生效' : '已恢复编辑生效',
    );
  });

  const resetBtn = node('button', '恢复全部') as HTMLButtonElement;
  resetBtn.type = 'button';
  resetBtn.disabled = !hasDraftEdits && !hasActiveEdits;
  resetBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '恢复本会话全部上下文',
      message: '确定撤销当前会话的所有删除与编辑吗？',
      details: ['恢复后下一次请求将按原始上下文原样转发。'],
      confirmLabel: '恢复全部',
      tone: 'danger',
    });
    if (!ok) return;
    void runEditAction('reset', { target: 'empty' }, '已恢复全部上下文');
  });

  actions.append(applyBtn, toggleBtn, resetBtn);
  const exitBtn = node('button', '返回上下文') as HTMLButtonElement;
  exitBtn.type = 'button';
  exitBtn.addEventListener('click', () => {
    editorEnv.onExitToConversation();
  });
  actions.append(exitBtn);
  topRow.append(statusGroup, actions);
  bar.append(topRow);

  // Row 2: Dedicated Selection & Batch Delete bar
  const selectRow = node('div', undefined, 'editor-select-row');
  selectionSummaryEl = node(
    'span',
    '勾选「轮次 / 消息 / 子块」批量删除，或双击任意文本块进入行内编辑',
    'editor-select-summary',
  );

  const selectActions = node('div', undefined, 'editor-view-controls');
  deleteSelectedBtnEl = node(
    'button',
    '删除所选',
    'danger editor-delete-selected',
  ) as HTMLButtonElement;
  deleteSelectedBtnEl.type = 'button';
  deleteSelectedBtnEl.disabled = true;
  deleteSelectedBtnEl.addEventListener('click', () => {
    deleteSelectedUnits();
  });

  clearSelectionBtnEl = node('button', '取消选择', 'editor-view-btn') as HTMLButtonElement;
  clearSelectionBtnEl.type = 'button';
  clearSelectionBtnEl.disabled = true;
  clearSelectionBtnEl.addEventListener('click', () => {
    selectedUnits.clear();
    syncSelectionUI();
  });

  const filterBtn = node(
    'button',
    previewOnly ? '显示全部（含已删）' : '仅看保留内容',
    previewOnly ? 'editor-view-btn is-active' : 'editor-view-btn',
  ) as HTMLButtonElement;
  filterBtn.type = 'button';
  filterBtn.addEventListener('click', () => {
    previewOnly = !previewOnly;
    editorEnv.onRedraw();
  });

  selectActions.append(deleteSelectedBtnEl, clearSelectionBtnEl, filterBtn);
  selectRow.append(selectionSummaryEl, selectActions);
  bar.append(selectRow);

  // Sync counts in case some selections survived across a toggle.
  syncSelectionUI();
  // Return .editor-bar directly (no wrapper div) so `position: sticky` sticks across all rounds!
  return bar;
}

/**
 * Render an inline banner + expandable Original vs Forwarded diff on captured requests
 * that were rewritten by Loom's context editor.
 */
export function buildAppliedEditBanner(
  recordId: string,
  forwardedSame: boolean | undefined,
  summary: AppliedContextEditSummary | undefined,
): HTMLElement | null {
  if (forwardedSame !== false && !summary) return null;
  const wrap = node('section', undefined, 'applied-edit-banner');
  const head = node('div', undefined, 'applied-edit-head');
  const info = node('div', undefined, 'applied-edit-info');

  if (summary?.error) {
    info.append(
      node('span', '编辑应用失败 · 已回退原样转发', 'editor-pill is-warn'),
      node('span', summary.error, 'muted'),
    );
  } else if (summary?.skippedReason) {
    info.append(
      node('span', `编辑已跳过（v${summary.appliedRevision}）`, 'editor-pill is-muted'),
      node('span', summary.skippedReason, 'muted'),
    );
  } else {
    const parts: string[] = [];
    if (summary?.deletedCount) parts.push(`删除 ${summary.deletedCount}`);
    if (summary?.placeholderCount) parts.push(`清空输出 ${summary.placeholderCount}`);
    if (summary?.modifiedCount) parts.push(`修改 ${summary.modifiedCount}`);
    if (summary?.strippedReasoningCount) parts.push(`剥离思考 ${summary.strippedReasoningCount}`);
    if (summary?.insertedCount) parts.push(`插入 ${summary.insertedCount}`);
    info.append(
      node(
        'span',
        summary ? `已应用上下文编辑 v${summary.appliedRevision}` : '转发内容已被改写',
        'editor-pill is-ok',
      ),
      node(
        'span',
        parts.length
          ? `${parts.join(' · ')}（原始请求与实际转发均已双份保存）`
          : '本次转发请求与收到的原始请求存在差异。',
        'muted',
      ),
    );
  }

  const diffBox = node('div', undefined, 'applied-edit-diff');
  diffBox.hidden = true;
  if (forwardedSame === false) {
    const toggleBtn = node(
      'button',
      '查看原版 vs 转发版差异',
      'editor-view-btn',
    ) as HTMLButtonElement;
    toggleBtn.type = 'button';
    let loaded = false;
    toggleBtn.addEventListener('click', async () => {
      if (!diffBox.hidden) {
        diffBox.hidden = true;
        toggleBtn.textContent = '查看原版 vs 转发版差异';
        return;
      }
      diffBox.hidden = false;
      toggleBtn.textContent = '收起原版 vs 转发版差异';
      if (loaded) return;
      diffBox.replaceChildren(node('div', '正在加载差异…', 'muted'));
      try {
        const res = await api<RequestEditDiffResponse>(
          `/api/requests/${encodeURIComponent(recordId)}/edit-diff`,
        );
        loaded = true;
        if (!res.changes.length) {
          diffBox.replaceChildren(
            node(
              'div',
              '结构化文本无明显差异（可能仅结构字段变化，可在「原文」查看完整 JSON）。',
              'muted',
            ),
          );
          return;
        }
        const frag = node('div', undefined, 'applied-edit-diff-body');
        frag.append(node('p', '对比本次收到的原始请求 → 实际转发的修改版', 'muted'));
        const legend = node('p', undefined, 'request-diff-legend');
        legend.append(
          node('mark', '新增内容', 'request-diff-append'),
          node('mark', '修改后内容', 'request-diff-edit'),
          node('del', '删除或替换前的原内容', 'request-diff-edit'),
        );
        frag.append(legend);
        for (const change of res.changes) {
          const row = node('div', undefined, 'request-diff-row');
          row.append(node('code', change.path, 'request-diff-path'));
          if (change.before !== undefined) {
            const line = node('pre');
            line.append(
              change.prefix ?? '',
              node('del', change.before || '“”', 'request-diff-edit'),
              change.suffix ?? '',
            );
            row.append(line);
          }
          if (change.after !== undefined) {
            const line = node('pre');
            line.append(
              change.prefix ?? '',
              node('mark', change.after || '“”', `request-diff-${change.kind}`),
              change.suffix ?? '',
            );
            row.append(line);
          }
          frag.append(row);
        }
        diffBox.replaceChildren(frag);
      } catch (error) {
        diffBox.replaceChildren(
          node(
            'div',
            `读取差异失败：${error instanceof Error ? error.message : String(error)}`,
            'note note-warn',
          ),
        );
      }
    });
    head.append(info, toggleBtn);
  } else {
    head.append(info);
  }
  wrap.append(head, diffBox);
  return wrap;
}
