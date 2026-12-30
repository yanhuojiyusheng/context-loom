import { addClass, api, confirmDialog, node, removeClass, showToast } from './dom.js';
import { formatTokens, object } from './format.js';
import { t } from './i18n.js';
import type {
  AppliedContextEditSummary,
  BlockSelectUnit,
  CachePaybackStatus,
  ContextAnchor,
  ContextCacheImpact,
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
/** Whether the rendered messages can be safely mapped onto the edit preview by index. */
let editAlignmentMismatch = false;

/** Currently checked selectable units (rounds/messages/sub-blocks). */
const selectedUnits = new Map<string, BlockSelectUnit>();
/** All selectable units indexed by message index for the active baseline. */
let messageUnitIndex = new Map<number, BlockSelectUnit[]>();
/** Top-level inline-editable text per message index (excludes tool_result inner text). */
let inlineBaselineTextByIndex = new Map<number, string>();
/** Top-level structured text parts per message index, keyed by array position. */
let inlineBaselinePartTextByIndex = new Map<number, Map<number, string>>();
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
  onRedraw: (_options?: { force?: boolean; synced?: boolean }): void => {},
  onExitToConversation: (): void => {},
};

const SYSTEM_MARKER_RE =
  /<(skills|available_skills|project_context|project_instructions|mcp|mcp_servers|mcp_instructions|plugin|plugins|plugin_message|plugin_reference)(?:\s+[^<>]*?)?>[\s\S]*?<\/\1>/g;

function topLevelInlineText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const segments: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.length > 0) segments.push(item);
      continue;
    }
    const part = object(item);
    const type = String(part?.type ?? '');
    if (
      part &&
      (type === 'text' || type === 'input_text' || type === 'output_text') &&
      typeof part.text === 'string'
    ) {
      segments.push(part.text);
    }
  }
  return segments.join('\n');
}

function topLevelInlinePartTexts(value: unknown): Map<number, string> {
  const texts = new Map<number, string>();
  if (!Array.isArray(value)) return texts;
  value.forEach((item, index) => {
    if (typeof item === 'string') {
      texts.set(index, item);
      return;
    }
    const part = object(item);
    const type = String(part?.type ?? '');
    if (
      part &&
      (type === 'text' || type === 'input_text' || type === 'output_text') &&
      typeof part.text === 'string'
    ) {
      texts.set(index, part.text);
    }
  });
  return texts;
}

function shortToolCallId(callId: string): string {
  const sep = callId.indexOf('|');
  return sep > 0 ? callId.slice(0, sep) : callId;
}

function anchorKey(anchor: ContextAnchor | { kind: 'tail' }): string {
  switch (anchor.kind) {
    case 'system':
      return 'system';
    case 'tail':
      return 'tail';
    case 'tool_result':
      return `tool_result:${shortToolCallId(anchor.callId)}`;
    case 'tool_call':
      return `tool_call:${shortToolCallId(anchor.callId)}${anchor.block ? ':block' : ''}`;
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

/** True only while an inline text editor with unsaved changes is currently open. */
export function hasActiveInlineEditor(): boolean {
  return activeInlineEditors > 0;
}

export function clearEditSelection(): void {
  selectedUnits.clear();
  activeInlineEditors = 0;
  previewOnly = false;
}

export function getSessionEditData(): SessionContextEditResponse | null {
  return editorData;
}

/** Edit state is only usable while it belongs to the session currently on screen. */
function editStateMatchesCurrentSession(): boolean {
  return Boolean(editorData && currentSessionId && editorData.state.sessionId === currentSessionId);
}

export async function loadSessionEditState(
  sessionId: string,
  options: { silent?: boolean; redraw?: boolean } = {},
): Promise<void> {
  const sessionChanged = currentSessionId !== sessionId;
  currentSessionId = sessionId;
  // Never keep the previous session's state around while the new request is in flight:
  // a failed load must not leave A's anchors usable in B's edit UI.
  editorData = null;
  if (sessionChanged) {
    selectedUnits.clear();
    activeInlineEditors = 0;
  }
  notifyBadge(null);
  const seq = ++loadSeq;
  if (options.redraw !== false) editorEnv.onRedraw();
  try {
    const data = await api<SessionContextEditResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/context-edit`,
    );
    if (seq !== loadSeq || currentSessionId !== sessionId) return;
    if (!data?.state || data.state.sessionId !== sessionId) {
      throw new Error(
        t(
          '返回的编辑状态与当前会话不一致',
          'Returned edit state does not match the current session',
        ),
      );
    }
    editorData = data;
    notifyBadge(data);
    if (options.redraw !== false) editorEnv.onRedraw();
  } catch (error) {
    if (seq !== loadSeq || currentSessionId !== sessionId) return;
    editorData = null;
    notifyBadge(null);
    if (options.redraw !== false) editorEnv.onRedraw();
    // Load failures make edit mode silently unusable, so surface them even for
    // background ("silent") loads instead of leaving stale/absent state.
    const msg = error instanceof Error ? error.message : String(error);
    showToast(t(`读取编辑状态失败：${msg}`, `Failed to load edit state: ${msg}`));
  }
}

function notifyBusyMutation(): void {
  showToast(t('正在保存上一次编辑操作，请稍候', 'Saving previous edit, please wait'));
}

async function mutateDraft(nextPlan: ContextEditPlan, toastText?: string): Promise<boolean> {
  if (busy) {
    notifyBusyMutation();
    return false;
  }
  const sessionId = currentSessionId;
  if (!sessionId) return false;
  const query = editorData?.preview?.baselineSource === 'latest-request' ? '?source=latest' : '';
  busy = true;
  try {
    const data = await api<SessionContextEditResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/context-edit${query}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plan: nextPlan }),
      },
    );
    if (currentSessionId !== sessionId) return false;
    loadSeq++;
    editorData = data;
    selectedUnits.clear();
    activeInlineEditors = 0;
    notifyBadge(data);
    editorEnv.onRedraw({ force: true, synced: true });
    if (toastText) showToast(toastText);
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    showToast(t(`保存草稿失败：${msg}`, `Failed to save draft: ${msg}`));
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
  if (busy) {
    notifyBusyMutation();
    return;
  }
  const sessionId = currentSessionId;
  if (!sessionId) return;
  busy = true;
  try {
    const data = await api<SessionContextEditResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/context-edit/${action}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      },
    );
    if (currentSessionId !== sessionId) return;
    loadSeq++;
    editorData = data;
    selectedUnits.clear();
    activeInlineEditors = 0;
    notifyBadge(data);
    editorEnv.onRedraw({ force: true, synced: true });
    if (toastText) showToast(toastText);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    showToast(t(`操作失败：${msg}`, `Action failed: ${msg}`));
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

function normalizedEditRole(value: unknown): string {
  const role = String(value ?? 'assistant').toLowerCase();
  if (role === 'toolresult' || role === 'tool_result') return 'tool';
  if (role === 'developer') return 'system';
  return role;
}

/** Length/index/role alignment between displayed messages and preview items. */
function previewAlignsWithMessages(messages: readonly Record<string, unknown>[]): boolean {
  if (!editorData || editorData.preview.items.length !== messages.length) return false;
  return editorData.preview.items.every((item, i) => {
    if (item.index !== i) return false;
    return normalizedEditRole(item.role) === normalizedEditRole(messages[i]?.role);
  });
}

function editIndexWriteAllowed(notify = false): boolean {
  if (!editAlignmentMismatch) return true;
  if (notify) {
    showToast(
      t(
        '当前展示的消息与编辑基线不一致，已禁用勾选和删除操作',
        'Displayed messages do not match the edit baseline; selection and deletion are disabled',
      ),
    );
  }
  return false;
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
              label: t('系统提示词', 'System Prompt'),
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
          label: t('系统提示词', 'System Prompt'),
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
        label: t('思考', 'Thinking'),
        tokens: perPartEst,
      });
    }
    if (hasActiveText) {
      units.push({
        id: `m:${index}:text`,
        kind: 'text',
        messageIndex: index,
        label: t('文本', 'Text'),
        tokens: perPartEst,
      });
    }
    for (const call of activeCalls) {
      units.push({
        id: `m:${index}:call:${call.id}`,
        kind: 'call',
        messageIndex: index,
        callId: call.id,
        label: t(`工具调用 ${call.name}`, `Tool Call ${call.name}`),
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
        ? `${t('工具结果', 'Tool Result')} ${preview.toolName ?? ''}`.trim()
        : role === 'user'
          ? t('用户消息', 'User Message')
          : role === 'system' || role === 'developer'
            ? t('系统指令', 'System Prompt')
            : t('助手消息', 'Assistant Message'),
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

function formatUsdShort(amount: number): string {
  const abs = Math.abs(amount);
  if (abs === 0) return '$0';
  if (abs < 0.0001) return '<$0.0001';
  if (abs < 0.01) return `$${abs.toFixed(4)}`;
  return `$${abs.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`;
}

function formatRatio(ratio: number): string {
  return Number.isInteger(ratio) ? `${ratio}×` : `${ratio.toFixed(1)}×`;
}

function commonPrefixLen(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function approxTokensClient(text: string): number {
  return text.length ? Math.max(1, Math.round(text.length / 4)) : 0;
}

function textTokenDensity(codePoint: number): number {
  if (codePoint <= 0x7f) return 0.19;
  if (
    (codePoint >= 0x3000 && codePoint <= 0x30ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7af) ||
    (codePoint >= 0xff00 && codePoint <= 0xffef) ||
    (codePoint >= 0x20000 && codePoint <= 0x2ffff)
  ) {
    return 0.75;
  }
  return 0.5;
}

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let weight = 0;
  for (const ch of text) {
    weight += textTokenDensity(ch.codePointAt(0) ?? 0);
  }
  return Math.max(1, Math.ceil(weight));
}

function averageTextTokenDensity(text: string): number | null {
  if (!text.length) return null;
  let weight = 0;
  let count = 0;
  for (const ch of text) {
    weight += textTokenDensity(ch.codePointAt(0) ?? 0);
    count++;
  }
  return weight / count;
}

function isSignificantDensityChange(originalText: string, nextText: string): boolean {
  const originalDensity = averageTextTokenDensity(originalText);
  const nextDensity = averageTextTokenDensity(nextText);
  if (originalDensity === null || nextDensity === null) return false;
  return Math.abs(originalDensity - nextDensity) >= 0.2;
}

interface SimulatedCacheResult {
  status: CachePaybackStatus;
  invalidatedTokens: number;
  savedTokensPerTurn: number;
  nextTurnNetExtraUsd: number | null;
  savingPerTurnUsd: number | null;
  breakEvenTurns: number | null;
}

function evaluateCacheFormula(
  baseImpact: ContextCacheImpact | undefined,
  invalidatedTokens: number,
  savedTokensPerTurn: number,
  hasChange: boolean,
): SimulatedCacheResult {
  if (!hasChange) {
    return {
      status: 'no-change',
      invalidatedTokens: 0,
      savedTokensPerTurn: 0,
      nextTurnNetExtraUsd: null,
      savingPerTurnUsd: null,
      breakEvenTurns: null,
    };
  }
  const rates = baseImpact?.rates ?? null;
  const ratio = baseImpact?.rebuildToReadRatio ?? 10;
  const noCacheModel = baseImpact?.pricingSource === 'model' && ratio <= 1;
  if (noCacheModel && rates) {
    const savingPerTurnUsd = (savedTokensPerTurn * rates.input) / 1_000_000;
    return {
      status: savedTokensPerTurn > 0 ? 'no-cache-loss' : 'never',
      invalidatedTokens: 0,
      savedTokensPerTurn,
      nextTurnNetExtraUsd: -savingPerTurnUsd,
      savingPerTurnUsd,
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
  const extraReadEq = invalidatedTokens * (ratio - 1) - savedTokensPerTurn;

  if (savedTokensPerTurn <= 0) {
    return {
      status: 'never',
      invalidatedTokens,
      savedTokensPerTurn,
      nextTurnNetExtraUsd,
      savingPerTurnUsd,
      breakEvenTurns: null,
    };
  }
  if (invalidatedTokens === 0) {
    return {
      status: 'no-cache-loss',
      invalidatedTokens: 0,
      savedTokensPerTurn,
      nextTurnNetExtraUsd,
      savingPerTurnUsd,
      breakEvenTurns: 0,
    };
  }
  if (extraReadEq <= 1e-9) {
    return {
      status: 'instant-gain',
      invalidatedTokens,
      savedTokensPerTurn,
      nextTurnNetExtraUsd,
      savingPerTurnUsd,
      breakEvenTurns: 1,
    };
  }
  const exactTurns = (invalidatedTokens * (ratio - 1)) / savedTokensPerTurn;
  return {
    status: 'payback',
    invalidatedTokens,
    savedTokensPerTurn,
    nextTurnNetExtraUsd,
    savingPerTurnUsd,
    breakEvenTurns: Math.max(2, Math.ceil(exactTurns - 1e-9)),
  };
}

function formatCompactSimulation(sim: SimulatedCacheResult): string {
  if (sim.status === 'no-change') return '';
  if (sim.status === 'no-cache-loss') {
    const savePart =
      sim.savingPerTurnUsd !== null && sim.savingPerTurnUsd > 0
        ? t(
            `（每轮省 ${formatUsdShort(sim.savingPerTurnUsd)}）`,
            ` (saves ${formatUsdShort(sim.savingPerTurnUsd)}/turn)`,
          )
        : '';
    return t(`无缓存损失，下轮即省钱${savePart}`, `No cache loss, saves next turn${savePart}`);
  }
  if (sim.status === 'instant-gain') {
    const netPart =
      sim.nextTurnNetExtraUsd !== null && sim.nextTurnNetExtraUsd < 0
        ? t(
            `下轮净省 ${formatUsdShort(sim.nextTurnNetExtraUsd)}`,
            `net save ${formatUsdShort(sim.nextTurnNetExtraUsd)} next turn`,
          )
        : t('下 1 轮即赚回', 'breaks even in 1 turn');
    return t(
      `缓存失效 ≈${formatTokens(sim.invalidatedTokens)} tok · ${netPart}`,
      `Cache miss ≈${formatTokens(sim.invalidatedTokens)} tok · ${netPart}`,
    );
  }
  if (sim.status === 'payback' && sim.breakEvenTurns !== null) {
    const lossPart =
      sim.nextTurnNetExtraUsd !== null && sim.nextTurnNetExtraUsd > 0
        ? t(
            `（下轮多花 ${formatUsdShort(sim.nextTurnNetExtraUsd)}）`,
            ` (+${formatUsdShort(sim.nextTurnNetExtraUsd)} next turn)`,
          )
        : '';
    return t(
      `缓存失效 ≈${formatTokens(sim.invalidatedTokens)} tok${lossPart} · 约 ${sim.breakEvenTurns} 轮赚回`,
      `Cache miss ≈${formatTokens(sim.invalidatedTokens)} tok${lossPart} · Breaks even in ~${sim.breakEvenTurns} turns`,
    );
  }
  const lossPart =
    sim.nextTurnNetExtraUsd !== null && sim.nextTurnNetExtraUsd > 0
      ? t(
          `（下轮多花 ${formatUsdShort(sim.nextTurnNetExtraUsd)}）`,
          ` (+${formatUsdShort(sim.nextTurnNetExtraUsd)} next turn)`,
        )
      : '';
  return t(
    `缓存失效 ≈${formatTokens(sim.invalidatedTokens)} tok${lossPart} · 净增体积，无法通过轮次回本`,
    `Cache miss ≈${formatTokens(sim.invalidatedTokens)} tok${lossPart} · Net size increase, will not break even`,
  );
}

function simulateSelectionCacheImpact(): SimulatedCacheResult | null {
  if (!editorData || selectedUnits.size === 0 || !editIndexWriteAllowed()) return null;
  const { preview } = editorData;
  const items = preview.items;
  if (!items.length) return null;

  const byMsg = new Map<number, BlockSelectUnit[]>();
  const pairedCallIds = new Set<string>();
  for (const unit of selectedUnits.values()) {
    const list = byMsg.get(unit.messageIndex) ?? [];
    list.push(unit);
    byMsg.set(unit.messageIndex, list);
    const item = items[unit.messageIndex];
    if (unit.kind === 'call') pairedCallIds.add(shortToolCallId(unit.callId));
    else if (unit.kind === 'message' && item) {
      if (item.callId) pairedCallIds.add(shortToolCallId(item.callId));
      for (const cid of item.pairedWithCallIds ?? []) pairedCallIds.add(shortToolCallId(cid));
    }
  }

  let earliest: number | null = preview.earliestChangedIndex;
  let totalOrig = 0;
  let totalEff = 0;
  const effByIndex: number[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) {
      effByIndex.push(0);
      continue;
    }
    totalOrig += item.originalTokens;
    let eff = item.effectiveTokens;
    let changedHere = item.status !== 'unchanged';
    const chosen = byMsg.get(i) ?? [];
    const allUnits = messageUnitIndex.get(i) ?? [];
    const wholeMsg =
      chosen.some((u) => u.kind === 'message') ||
      (allUnits.length > 0 &&
        chosen.length > 0 &&
        allUnits.every((u) => chosen.some((c) => c.id === u.id)));
    const pairedDropped =
      Boolean(item.callId && pairedCallIds.has(shortToolCallId(item.callId))) ||
      (item.pairedWithCallIds !== undefined &&
        item.pairedWithCallIds.length > 0 &&
        !item.effectiveText.trim() &&
        item.pairedWithCallIds.every((cid) => pairedCallIds.has(shortToolCallId(cid))));

    if (wholeMsg || pairedDropped) {
      eff = 0;
      changedHere = true;
    } else if (chosen.length > 0) {
      const removedTok = chosen.reduce((sum, u) => sum + u.tokens, 0);
      eff = Math.max(0, eff - removedTok);
      changedHere = true;
    }
    if (changedHere && (earliest === null || i < earliest)) earliest = i;
    effByIndex.push(eff);
    totalEff += eff;
  }

  let invalidated = 0;
  if (earliest !== null) {
    for (let i = earliest; i < effByIndex.length; i++) {
      invalidated += effByIndex[i] ?? 0;
    }
  }
  const saved = totalOrig - totalEff;
  return evaluateCacheFormula(preview.cacheImpact, invalidated, saved, earliest !== null);
}

function simulateInlineCacheForText(
  messageIndex: number,
  target: ContextEditPreviewItem,
  items: readonly (ContextEditPreviewItem | undefined)[],
  nextFullText: string,
  estimateText: (text: string) => number,
  baseImpact: ContextCacheImpact | undefined,
): SimulatedCacheResult | null {
  const nextTargetEff = nextFullText.length
    ? Math.max(
        0,
        target.originalTokens + estimateText(nextFullText) - estimateText(target.originalText),
      )
    : 0;
  const targetChanged = nextFullText !== target.originalText;
  let earliest: number | null = null;
  let totalOrig = 0;
  let totalEff = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    totalOrig += item.originalTokens;
    const isTarget = i === messageIndex;
    const eff = isTarget ? nextTargetEff : item.effectiveTokens;
    const changed = isTarget ? targetChanged : item.status !== 'unchanged';
    if (changed && earliest === null) earliest = i;
    totalEff += eff;
  }
  if (earliest === null) return null;
  let invalidated = 0;
  for (let i = earliest; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    const isTarget = i === messageIndex;
    const eff = isTarget ? nextTargetEff : item.effectiveTokens;
    if (i === earliest) {
      const effText = isTarget ? nextFullText : item.effectiveText;
      const prefixLen = commonPrefixLen(item.originalText, effText);
      const samePrefixTok =
        prefixLen > 0
          ? Math.min(item.originalTokens, eff, estimateText(item.originalText.slice(0, prefixLen)))
          : 0;
      invalidated += Math.max(0, eff - samePrefixTok);
    } else {
      invalidated += eff;
    }
  }
  return evaluateCacheFormula(baseImpact, invalidated, totalOrig - totalEff, true);
}

function cacheOutcomeClass(sim: SimulatedCacheResult): 'no-change' | 'never' | 'gain' {
  if (sim.status === 'no-change') return 'no-change';
  if (sim.status === 'never') return 'never';
  return 'gain';
}

function formatUncertainSimulation(sim: SimulatedCacheResult): string {
  return t(
    `缓存失效 ≈${formatTokens(sim.invalidatedTokens)} tok · 估算偏差较大，暂不判断回本`,
    `Cache miss ≈${formatTokens(sim.invalidatedTokens)} tok · High estimation uncertainty; payback not judged`,
  );
}

function estimateInlineCacheHint(
  messageIndex: number,
  nextBlockText: string,
  sectionRange?: { start: number; end: number },
): string {
  if (!editorData || !editIndexWriteAllowed()) return '';
  const { state, preview } = editorData;
  const items = preview.items;
  const target = items[messageIndex];
  if (!target) return '';

  let nextFullText = nextBlockText;
  if (sectionRange) {
    const baseText = target.status === 'modified' ? target.effectiveText : target.originalText;
    const s = Math.max(0, Math.min(sectionRange.start, baseText.length));
    const e = Math.max(s, Math.min(sectionRange.end, baseText.length));
    nextFullText = baseText.slice(0, s) + nextBlockText + baseText.slice(e);
  }

  // The client simulation only mirrors the server's prefix reuse for an ordinary
  // modified item. Insertions are outside preview.items, and stripped reasoning,
  // deleted calls, or placeholders at the changed prefix make the server refuse
  // prefix reuse that this client-side simulation would otherwise still claim.
  const hasInsertOp = [...state.draft.ops, ...state.active.ops].some(
    (op) => op.op === 'insert_after',
  );
  const itemOriginalSum = items.reduce((sum, item) => sum + (item?.originalTokens ?? 0), 0);
  const itemEffectiveSum = items.reduce((sum, item) => sum + (item?.effectiveTokens ?? 0), 0);
  const hasUnreflectedPreviewTokens =
    preview.totalOriginalTokens !== itemOriginalSum ||
    preview.totalEffectiveTokens !== itemEffectiveSum;
  const isUnreliablePrefixItem = (item: ContextEditPreviewItem): boolean =>
    item.status === 'placeholder' ||
    item.status === 'reasoning-stripped' ||
    Boolean(item.reasoningStripped) ||
    Boolean(item.deletedCallIds?.length);
  let earliestChangedItem: ContextEditPreviewItem | undefined;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    const changed =
      i === messageIndex ? nextFullText !== target.originalText : item.status !== 'unchanged';
    if (changed) {
      earliestChangedItem = item;
      break;
    }
  }
  if (
    hasInsertOp ||
    hasUnreflectedPreviewTokens ||
    isUnreliablePrefixItem(target) ||
    (earliestChangedItem !== undefined && isUnreliablePrefixItem(earliestChangedItem))
  ) {
    return '';
  }

  const primary = simulateInlineCacheForText(
    messageIndex,
    target,
    items,
    nextFullText,
    estimateTextTokens,
    preview.cacheImpact,
  );
  if (!primary) return '';
  const secondary = simulateInlineCacheForText(
    messageIndex,
    target,
    items,
    nextFullText,
    approxTokensClient,
    preview.cacheImpact,
  );
  if (
    !secondary ||
    cacheOutcomeClass(primary) !== cacheOutcomeClass(secondary) ||
    isSignificantDensityChange(target.originalText, nextFullText)
  ) {
    return formatUncertainSimulation(primary);
  }
  return formatCompactSimulation(primary);
}

function buildCacheImpactRow(
  impact: ContextCacheImpact | undefined,
  earliestChangedIndex: number | null,
): HTMLElement | null {
  if (!impact || impact.status === 'no-change') return null;
  const row = node('div', undefined, 'editor-cache-row');

  const main = node('div', undefined, 'editor-cache-main');
  let badgeText = '';
  let badgeCls = 'editor-pill is-accent';
  let detailText = '';

  const invTok = formatTokens(impact.invalidatedTokens);
  const saveTok = formatTokens(Math.abs(impact.savedTokensPerTurn));
  const startLabel =
    earliestChangedIndex !== null
      ? t(
          ` · 改动起点：第 ${earliestChangedIndex + 1} 条`,
          ` · First edit: #${earliestChangedIndex + 1}`,
        )
      : '';

  if (impact.status === 'no-cache-loss') {
    badgeText = t('无缓存损失 · 立即省钱', 'No Cache Loss · Instant Savings');
    badgeCls = 'editor-pill is-ok';
    const saveUsd =
      impact.savingPerTurnUsd !== null && impact.savingPerTurnUsd > 0
        ? t(
            `（每轮省 ${formatUsdShort(impact.savingPerTurnUsd)}）`,
            ` (${formatUsdShort(impact.savingPerTurnUsd)}/turn)`,
          )
        : '';
    detailText = t(
      `保留前缀 ≈${formatTokens(impact.preservedPrefixTokens)} tok · 此后每轮省 ≈${saveTok} tok${saveUsd}`,
      `Preserved prefix ≈${formatTokens(impact.preservedPrefixTokens)} tok · Saves ≈${saveTok} tok/turn${saveUsd}`,
    );
  } else if (impact.status === 'instant-gain') {
    badgeText = t('下 1 轮即赚回', 'Breaks even in 1 turn');
    badgeCls = 'editor-pill is-ok';
    const netUsd =
      impact.nextTurnNetExtraUsd !== null && impact.nextTurnNetExtraUsd < 0
        ? t(
            `，下轮即净省 ${formatUsdShort(impact.nextTurnNetExtraUsd)}`,
            `, net save ${formatUsdShort(impact.nextTurnNetExtraUsd)} next turn`,
          )
        : '';
    const turnUsd =
      impact.savingPerTurnUsd !== null && impact.savingPerTurnUsd > 0
        ? t(
            ` · 此后每轮省 ${formatUsdShort(impact.savingPerTurnUsd)}`,
            ` · Then saves ${formatUsdShort(impact.savingPerTurnUsd)}/turn`,
          )
        : t(` · 此后每轮省 ≈${saveTok} tok`, ` · Then saves ≈${saveTok} tok/turn`);
    detailText = t(
      `预计下轮缓存失效 ≈${invTok} tok${netUsd}${turnUsd}${startLabel}`,
      `Est. next-turn cache miss ≈${invTok} tok${netUsd}${turnUsd}${startLabel}`,
    );
  } else if (impact.status === 'payback' && impact.breakEvenTurns !== null) {
    badgeText = t(
      `约 ${impact.breakEvenTurns} 轮赚回`,
      `Breaks even in ~${impact.breakEvenTurns} turns`,
    );
    badgeCls =
      impact.breakEvenTurns <= 5
        ? 'editor-pill is-ok'
        : impact.breakEvenTurns <= 20
          ? 'editor-pill is-warn'
          : 'editor-pill is-danger';
    const lossUsd =
      impact.nextTurnNetExtraUsd !== null && impact.nextTurnNetExtraUsd > 0
        ? t(
            `（下轮净多花 ${formatUsdShort(impact.nextTurnNetExtraUsd)}）`,
            ` (net +${formatUsdShort(impact.nextTurnNetExtraUsd)} next turn)`,
          )
        : '';
    const turnSave =
      impact.savingPerTurnUsd !== null && impact.savingPerTurnUsd > 0
        ? t(
            `此后每轮省 ${formatUsdShort(impact.savingPerTurnUsd)}（≈${saveTok} tok）`,
            `Then saves ${formatUsdShort(impact.savingPerTurnUsd)}/turn (≈${saveTok} tok)`,
          )
        : t(`此后每轮省 ≈${saveTok} tok`, `Then saves ≈${saveTok} tok/turn`);
    detailText = t(
      `预计下轮缓存失效 ≈${invTok} tok${lossUsd} · ${turnSave}${startLabel}`,
      `Est. next-turn cache miss ≈${invTok} tok${lossUsd} · ${turnSave}${startLabel}`,
    );
  } else {
    badgeText = t('无法通过轮次回本', 'Will Not Break Even');
    badgeCls = 'editor-pill is-warn';
    const lossUsd =
      impact.nextTurnNetExtraUsd !== null && impact.nextTurnNetExtraUsd > 0
        ? t(
            `（下轮多花 ${formatUsdShort(impact.nextTurnNetExtraUsd)}）`,
            ` (+${formatUsdShort(impact.nextTurnNetExtraUsd)} next turn)`,
          )
        : '';
    const growPart =
      impact.savedTokensPerTurn < 0
        ? t(`正文净增 +${saveTok} tok`, `Net size +${saveTok} tok`)
        : t('正文体积未缩减', 'No size reduction');
    detailText = t(
      `预计下轮缓存失效 ≈${invTok} tok${lossUsd} · ${growPart}，仅用于改善上下文质量${startLabel}`,
      `Est. next-turn cache miss ≈${invTok} tok${lossUsd} · ${growPart}, for context quality only${startLabel}`,
    );
  }

  main.append(node('span', badgeText, badgeCls), node('span', detailText, 'editor-cache-detail'));

  const modelLabel = impact.model ?? t('当前模型', 'Current model');
  const basisLabel =
    impact.pricingSource === 'model' && impact.rates
      ? impact.rebuildToReadRatio <= 1
        ? t(`${modelLabel} · 无缓存折扣`, `${modelLabel} · No cache discount`)
        : t(
            `${modelLabel}${impact.period === 'off-peak' ? '（闲时）' : ''} · ${impact.rates.cacheWrite > 0 ? '写入' : '重算'}/命中 ${formatRatio(impact.rebuildToReadRatio)}`,
            `${modelLabel}${impact.period === 'off-peak' ? ' (Off-peak)' : ''} · ${impact.rates.cacheWrite > 0 ? 'Write' : 'Rebuild'}/Hit ${formatRatio(impact.rebuildToReadRatio)}`,
          )
      : t(
          `${impact.model ? `${impact.model} · ` : ''}参考 90% 缓存折扣估算`,
          `${impact.model ? `${impact.model} · ` : ''}Est. at 90% cache discount`,
        );

  const tooltipLines: string[] = [];
  if (impact.pricingSource === 'model' && impact.rates) {
    tooltipLines.push(
      t(
        `模型单价：输入 $${impact.rates.input}/M · 缓存读 $${impact.rates.cacheRead}/M · ${impact.rates.cacheWrite > 0 ? `缓存写 $${impact.rates.cacheWrite}/M` : `未命中重算 $${impact.rates.rebuild}/M`}`,
        `Model rates: Input $${impact.rates.input}/M · Cache Read $${impact.rates.cacheRead}/M · ${impact.rates.cacheWrite > 0 ? `Cache Write $${impact.rates.cacheWrite}/M` : `Miss Rebuild $${impact.rates.rebuild}/M`}`,
      ),
    );
  } else {
    tooltipLines.push(
      t(
        '未匹配官方单价表，按常见 90% 缓存折扣（重算/命中 = 10×）估算回本轮次',
        'No official rate matched; estimating payback using a typical 90% cache discount (Rebuild/Hit = 10×)',
      ),
    );
  }
  tooltipLines.push(
    t(
      `保留命中前缀：≈${formatTokens(impact.preservedPrefixTokens)} tok`,
      `Preserved cached prefix: ≈${formatTokens(impact.preservedPrefixTokens)} tok`,
    ),
  );
  tooltipLines.push(t(`预计失效重算：≈${invTok} tok`, `Est. invalidated rebuild: ≈${invTok} tok`));
  if (impact.cacheMissPenaltyUsd !== null && impact.savingPerTurnUsd !== null) {
    tooltipLines.push(
      t(
        `下 1 轮纯重算额外成本：${formatUsdShort(impact.cacheMissPenaltyUsd)}，扣除本轮少发节省 ${formatUsdShort(Math.max(0, impact.savingPerTurnUsd))}`,
        `Next-turn rebuild overhead: ${formatUsdShort(impact.cacheMissPenaltyUsd)}, minus ${formatUsdShort(Math.max(0, impact.savingPerTurnUsd))} saved this turn`,
      ),
    );
  }
  tooltipLines.push(
    t(
      '注：按当前上下文前缀处于缓存命中态估算；若上游缓存已过期，则无额外缓存损失。',
      'Note: assumes the current prefix is warm in cache; if upstream cache has expired, there is no extra cache penalty.',
    ),
  );

  const basis = node('span', basisLabel, 'editor-cache-basis muted');
  basis.title = tooltipLines.join('\n');
  row.title = tooltipLines.join('\n');
  row.append(main, basis);
  return row;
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
    if (count === 0) {
      selectionSummaryEl.textContent = t(
        '勾选「轮次 / 消息 / 子块」批量删除，或双击任意文本块进入行内编辑',
        'Select turns, messages, or blocks to batch-delete, or double-click any text block to edit inline',
      );
    } else {
      const sim = simulateSelectionCacheImpact();
      const simHint = sim ? formatCompactSimulation(sim) : '';
      selectionSummaryEl.textContent = simHint
        ? t(
            `已选中 ${count} 个块（涉及 ${affectedMessages.size} 条消息，预计可删 ≈ ${formatTokens(estTokens)} tok） · 删后预计：${simHint}`,
            `${count} ${count === 1 ? 'block' : 'blocks'} selected (${affectedMessages.size} ${affectedMessages.size === 1 ? 'message' : 'messages'}, est. −≈${formatTokens(estTokens)} tok) · After delete: ${simHint}`,
          )
        : t(
            `已选中 ${count} 个块（涉及 ${affectedMessages.size} 条消息，预计可删 ≈ ${formatTokens(estTokens)} tok）`,
            `${count} ${count === 1 ? 'block' : 'blocks'} selected (${affectedMessages.size} ${affectedMessages.size === 1 ? 'message' : 'messages'}, est. −≈${formatTokens(estTokens)} tok)`,
          );
    }
  }
  if (deleteSelectedBtnEl) {
    deleteSelectedBtnEl.disabled = count === 0;
    deleteSelectedBtnEl.textContent =
      count > 0
        ? t(`删除所选 (${count})`, `Delete Selected (${count})`)
        : t('删除所选', 'Delete Selected');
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
  if (!editorData || selectedUnits.size === 0 || !editIndexWriteAllowed(true)) return;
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
        const baseline = (preview.anchor as ContextAnchor & { baseline?: 'pi-current' }).baseline;
        const callAnchor: ContextAnchor & { baseline?: 'pi-current' } = {
          kind: 'tool_call',
          callId: unit.callId,
          block: true,
          ...(baseline ? { baseline } : {}),
        };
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
    t(
      `已删除所选 ${totalSelected} 个块（草稿已保存）`,
      `Deleted ${totalSelected} selected ${totalSelected === 1 ? 'block' : 'blocks'} (draft saved)`,
    ),
  );
}

function handleCardAction(action: ContextEditCardAction): Promise<boolean> {
  if (!editorData || !editIndexWriteAllowed(true)) return Promise.resolve(false);
  const previewByIndex = new Map(editorData.preview.items.map((item) => [item.index, item]));
  const draft = editorData.state.draft;

  if (action.kind === 'revert_round') {
    const keysToDrop = new Set<string>();
    const callIdsToDrop = new Set<string>();
    for (const idx of action.messageIndexes) {
      const p = previewByIndex.get(idx);
      if (!p) continue;
      keysToDrop.add(anchorKey(p.anchor));
      if (p.callId) callIdsToDrop.add(shortToolCallId(p.callId));
      for (const cid of p.pairedWithCallIds ?? []) callIdsToDrop.add(shortToolCallId(cid));
    }
    const relatedOpIds = new Set<string>();
    for (const item of editorData.preview.items) {
      if (!item.opId || (item.status !== 'deleted' && item.status !== 'paired-deleted')) continue;
      if (
        (item.callId && callIdsToDrop.has(shortToolCallId(item.callId))) ||
        item.pairedWithCallIds?.some((callId) => callIdsToDrop.has(shortToolCallId(callId)))
      ) {
        relatedOpIds.add(item.opId);
      }
    }
    const nextOps = draft.ops.filter((op) => {
      if (relatedOpIds.has(op.id)) return false;
      if (keysToDrop.has(anchorKey(op.anchor))) return false;
      if (
        (op.anchor.kind === 'tool_call' || op.anchor.kind === 'tool_result') &&
        callIdsToDrop.has(shortToolCallId(op.anchor.callId))
      )
        return false;
      return true;
    });
    return mutateDraft(
      { ...draft, ops: nextOps },
      t('已撤销该轮的手动改动', 'Reverted manual edits in this turn'),
    );
  }

  const preview = previewByIndex.get(action.messageIndex);
  if (!preview) return Promise.resolve(false);
  const aKey = anchorKey(preview.anchor);

  if (action.kind === 'revert_message') {
    const callIds = new Set<string>([
      ...(preview.callId ? [shortToolCallId(preview.callId)] : []),
      ...(preview.pairedWithCallIds ?? []).map(shortToolCallId),
    ]);
    // Undoing a paired-deleted result card must also drop the parent message delete op that
    // triggered the paired deletion, otherwise the draft keeps the whole group deleted.
    const relatedOpIds = new Set<string>();
    for (const item of editorData.preview.items) {
      if (!item.opId || (item.status !== 'deleted' && item.status !== 'paired-deleted')) continue;
      if (
        (item.callId && callIds.has(shortToolCallId(item.callId))) ||
        item.pairedWithCallIds?.some((callId) => callIds.has(shortToolCallId(callId)))
      ) {
        relatedOpIds.add(item.opId);
      }
    }
    const nextOps = draft.ops.filter((op) => {
      if (relatedOpIds.has(op.id)) return false;
      if (anchorKey(op.anchor) === aKey) return false;
      if (
        (op.anchor.kind === 'tool_call' || op.anchor.kind === 'tool_result') &&
        callIds.has(shortToolCallId(op.anchor.callId))
      )
        return false;
      return true;
    });
    return mutateDraft({ ...draft, ops: nextOps }, t('已恢复该消息', 'Message reverted'));
  }

  if (action.kind === 'revert_thinking') {
    const nextOps = draft.ops.filter(
      (op) => !(op.op === 'strip_reasoning' && anchorKey(op.anchor) === aKey),
    );
    return mutateDraft({ ...draft, ops: nextOps }, t('已恢复思考块', 'Thinking block restored'));
  }

  if (action.kind === 'revert_call') {
    const targetCallId = shortToolCallId(action.callId);
    const relatedOpIds = new Set<string>();
    for (const item of editorData.preview.items) {
      if (!item.opId || (item.status !== 'deleted' && item.status !== 'paired-deleted')) continue;
      if (
        (item.callId && shortToolCallId(item.callId) === targetCallId) ||
        item.pairedWithCallIds?.some((cid) => shortToolCallId(cid) === targetCallId)
      ) {
        relatedOpIds.add(item.opId);
      }
    }
    const nextOps = draft.ops.filter(
      (op) =>
        !relatedOpIds.has(op.id) &&
        !(
          (op.anchor.kind === 'tool_call' || op.anchor.kind === 'tool_result') &&
          shortToolCallId(op.anchor.callId) === targetCallId
        ),
    );
    return mutateDraft({ ...draft, ops: nextOps }, t('已恢复工具调用块', 'Tool call restored'));
  }

  if (action.kind === 'revert_text') {
    const nextOps = draft.ops.filter(
      (op) =>
        !(
          op.op === 'replace_text' &&
          anchorKey(op.anchor) === aKey &&
          (op.partIndex === action.partIndex ||
            (action.partIndex === 0 && op.partIndex === undefined))
        ),
    );
    return mutateDraft({ ...draft, ops: nextOps }, t('已恢复文本块', 'Text block restored'));
  }

  if (action.kind === 'placeholder') {
    const nextOps = draft.ops.filter(
      (op) =>
        !(anchorKey(op.anchor) === aKey && (op.op === 'placeholder' || op.op === 'replace_text')),
    );
    if (
      nextOps.length === draft.ops.length &&
      preview.source === 'preset' &&
      action.text === preview.effectiveText
    ) {
      return Promise.resolve(true);
    }
    nextOps.push({
      id: makeOpId(),
      op: 'placeholder',
      anchor: preview.anchor,
      text: action.text,
    });
    return mutateDraft(
      { ...draft, ops: nextOps },
      t('已保存占位文本（草稿已保存）', 'Placeholder text updated (draft saved)'),
    );
  }

  if (action.kind === 'replace_text') {
    const nextOps = draft.ops.filter((op) => {
      if (anchorKey(op.anchor) !== aKey) return true;
      if (action.partIndex !== undefined) {
        return !(
          op.op === 'placeholder' ||
          (op.op === 'replace_text' &&
            (op.partIndex === action.partIndex ||
              (action.partIndex === 0 && op.partIndex === undefined)))
        );
      }
      return !(op.op === 'replace_text' || op.op === 'placeholder');
    });
    const inlineBaseline =
      action.partIndex === undefined
        ? (inlineBaselineTextByIndex.get(action.messageIndex) ?? preview.originalText)
        : inlineBaselinePartTextByIndex.get(action.messageIndex)?.get(action.partIndex);
    if (inlineBaseline !== undefined && action.text === inlineBaseline) {
      return mutateDraft({ ...draft, ops: nextOps }, t('已恢复原内容', 'Reverted to original'));
    }
    nextOps.push({
      id: makeOpId(),
      op: 'replace_text',
      anchor: preview.anchor,
      text: action.text,
      ...(action.partIndex !== undefined ? { partIndex: action.partIndex } : {}),
    });
    return mutateDraft(
      { ...draft, ops: nextOps },
      t('已保存内容修改（草稿已保存）', 'Content updated (draft saved)'),
    );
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
      return mutateDraft({ ...draft, ops: nextOps }, t('已恢复原内容', 'Reverted to original'));
    }
    if (!nextText.trim()) {
      nextOps = nextOps.filter((op) => op.op === 'insert_after' || anchorKey(op.anchor) !== aKey);
      nextOps.push({ id: makeOpId(), op: 'delete', anchor: preview.anchor });
      return mutateDraft(
        { ...draft, ops: nextOps },
        t('已清空并删除该指令（草稿已保存）', 'Cleared and deleted instruction (draft saved)'),
      );
    }
    nextOps.push({ id: makeOpId(), op: 'replace_text', anchor: preview.anchor, text: nextText });
    return mutateDraft(
      { ...draft, ops: nextOps },
      t('已保存内容修改（草稿已保存）', 'Content updated (draft saved)'),
    );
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
  inlineBaselineTextByIndex = new Map();
  inlineBaselinePartTextByIndex = new Map();
  activeInlineEditors = 0;
  editAlignmentMismatch = false;
  if (!editorData || !editStateMatchesCurrentSession()) return undefined;
  const { state, preview } = editorData;
  const itemsByIndex = new Map<number, ContextEditPreviewItem>();
  if (previewAlignsWithMessages(messages)) {
    for (const item of preview.items) itemsByIndex.set(item.index, item);
  } else {
    editAlignmentMismatch = true;
  }
  const validUnitIds = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i] ?? {};
    const inlineContent = message.content !== undefined ? message.content : message.output;
    inlineBaselineTextByIndex.set(i, topLevelInlineText(inlineContent));
    inlineBaselinePartTextByIndex.set(i, topLevelInlinePartTexts(inlineContent));
    const units = selectableUnitsForMessage(message, i, itemsByIndex.get(i));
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
    estimateInlineCacheHint,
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

  if (!editorData || !editStateMatchesCurrentSession()) return null;
  const { state, preview } = editorData;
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
      ? t('草稿未应用', 'Draft Unapplied')
      : t('编辑模式', 'Edit Mode')
    : state.enabled
      ? draftDirty
        ? t(
            `已启用 v${state.activeRevision} · 有未应用草稿`,
            `Active v${state.activeRevision} · Unapplied Draft`,
          )
        : t(
            `已启用 v${state.activeRevision}（下次请求生效）`,
            `Active v${state.activeRevision} (applies to next request)`,
          )
      : t(`已暂停 v${state.activeRevision}`, `Paused v${state.activeRevision}`);
  const statusCls = state.enabled
    ? draftDirty
      ? 'editor-pill is-warn'
      : 'editor-pill is-ok'
    : hasDraftEdits
      ? 'editor-pill is-warn'
      : 'editor-pill is-accent';
  statusGroup.append(node('span', statusText, statusCls));
  if (editAlignmentMismatch) {
    statusGroup.append(
      node(
        'span',
        t(
          '展示消息与编辑基线不一致，已禁用勾选/删除',
          'Displayed messages mismatch edit baseline; select/delete disabled',
        ),
        'editor-pill is-warn',
      ),
    );
  }
  if (preview.unmatchedOps > 0) {
    statusGroup.append(
      node(
        'span',
        t(
          `当前预览有 ${preview.unmatchedOps} 条编辑操作未匹配当前基线，不会生效`,
          `Current preview has ${preview.unmatchedOps} edit operation(s) that did not match the current baseline and will not apply`,
        ),
        'editor-pill is-warn',
      ),
    );
  }

  if (preview.protocolUncertain) {
    statusGroup.append(
      node(
        'span',
        t(
          '无法确认当前请求协议，预览按逐项保守语义估算',
          'Request protocol is uncertain; preview uses conservative per-item semantics',
        ),
        'editor-pill is-warn',
      ),
    );
  }

  const deltaSign = preview.tokenDelta > 0 ? '+' : '';
  const deltaCls =
    preview.tokenDelta < 0
      ? 'editor-metric-delta is-save'
      : preview.tokenDelta > 0
        ? 'editor-metric-delta is-grow'
        : 'editor-metric-delta';
  const tokenMetric = node('span', undefined, 'editor-metric');
  tokenMetric.append(
    t(
      `正文 Token：${formatTokens(preview.totalOriginalTokens)} → ${formatTokens(preview.totalEffectiveTokens)} `,
      `Body Tokens: ${formatTokens(preview.totalOriginalTokens)} → ${formatTokens(preview.totalEffectiveTokens)} `,
    ),
    node(
      'strong',
      preview.tokenDelta === 0
        ? ''
        : t(
            `（≈ ${deltaSign}${formatTokens(preview.tokenDelta)}）`,
            `(≈ ${deltaSign}${formatTokens(preview.tokenDelta)})`,
          ),
      deltaCls,
    ),
  );
  statusGroup.append(tokenMetric);

  const actions = node('div', undefined, 'editor-actions');
  const applyBtn = node(
    'button',
    draftDirty || !state.enabled
      ? t('应用到下一次请求', 'Apply to Next Request')
      : t('已同步生效', 'Applied'),
    'btn-primary',
  ) as HTMLButtonElement;
  applyBtn.type = 'button';
  applyBtn.disabled = (!draftDirty && state.enabled) || (!hasDraftEdits && !hasActiveEdits);
  applyBtn.addEventListener('click', () => {
    void runEditAction(
      'apply',
      {},
      t('已应用，将从下一次模型请求生效', 'Applied; takes effect on the next model request'),
    );
  });

  const toggleBtn = node(
    'button',
    state.enabled ? t('暂停生效', 'Pause') : t('恢复生效', 'Resume'),
  ) as HTMLButtonElement;
  toggleBtn.type = 'button';
  toggleBtn.hidden = !hasActiveEdits;
  toggleBtn.addEventListener('click', () => {
    void runEditAction(
      'toggle',
      { enabled: !state.enabled },
      state.enabled
        ? t('已暂停编辑生效', 'Context edits paused')
        : t('已恢复编辑生效', 'Context edits resumed'),
    );
  });

  const resetBtn = node('button', t('恢复全部', 'Reset All')) as HTMLButtonElement;
  resetBtn.type = 'button';
  resetBtn.disabled = !hasDraftEdits && !hasActiveEdits;
  resetBtn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: t('恢复本会话全部上下文', 'Reset All Context Edits'),
      message: t(
        '确定撤销当前会话的所有删除与编辑吗？',
        'Discard all deletions and edits in this session?',
      ),
      details: [
        t(
          '恢复后下一次请求将按原始上下文原样转发。',
          'After resetting, the next request will forward the original context unchanged.',
        ),
      ],
      confirmLabel: t('恢复全部', 'Reset All'),
      tone: 'danger',
    });
    if (!ok) return;
    void runEditAction(
      'reset',
      { target: 'empty' },
      t('已恢复全部上下文', 'All context edits reset'),
    );
  });

  actions.append(applyBtn, toggleBtn, resetBtn);
  const exitBtn = node('button', t('返回上下文', 'Back to Context')) as HTMLButtonElement;
  exitBtn.type = 'button';
  exitBtn.addEventListener('click', () => {
    editorEnv.onExitToConversation();
  });
  actions.append(exitBtn);
  topRow.append(statusGroup, actions);
  bar.append(topRow);

  // Row 1.5: Live Prompt-Cache Invalidation & Payback Estimate
  const cacheRow = buildCacheImpactRow(preview.cacheImpact, preview.earliestChangedIndex);
  if (cacheRow) bar.append(cacheRow);

  // Row 2: Dedicated Selection & Batch Delete bar
  const selectRow = node('div', undefined, 'editor-select-row');
  selectionSummaryEl = node(
    'span',
    t(
      '勾选「轮次 / 消息 / 子块」批量删除，或双击任意文本块进入行内编辑',
      'Select turns, messages, or blocks to batch-delete, or double-click any text block to edit inline',
    ),
    'editor-select-summary',
  );

  const selectActions = node('div', undefined, 'editor-view-controls');
  deleteSelectedBtnEl = node(
    'button',
    t('删除所选', 'Delete Selected'),
    'danger editor-delete-selected',
  ) as HTMLButtonElement;
  deleteSelectedBtnEl.type = 'button';
  deleteSelectedBtnEl.disabled = true;
  deleteSelectedBtnEl.addEventListener('click', () => {
    deleteSelectedUnits();
  });

  clearSelectionBtnEl = node(
    'button',
    t('取消选择', 'Clear Selection'),
    'editor-view-btn',
  ) as HTMLButtonElement;
  clearSelectionBtnEl.type = 'button';
  clearSelectionBtnEl.disabled = true;
  clearSelectionBtnEl.addEventListener('click', () => {
    selectedUnits.clear();
    syncSelectionUI();
  });

  const filterBtn = node(
    'button',
    previewOnly
      ? t('显示全部（含已删）', 'Show All (incl. deleted)')
      : t('仅看保留内容', 'Kept Only'),
    previewOnly ? 'editor-view-btn is-active' : 'editor-view-btn',
  ) as HTMLButtonElement;
  filterBtn.type = 'button';
  filterBtn.addEventListener('click', () => {
    previewOnly = !previewOnly;
    editorEnv.onRedraw({ force: true });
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
  hasForwardedRequest = true,
): HTMLElement | null {
  if (!hasForwardedRequest) return null;
  if (forwardedSame !== false && !summary) return null;
  if (
    forwardedSame !== false &&
    summary &&
    !summary.error &&
    !summary.skippedReason &&
    summary.changed === false
  ) {
    return null;
  }
  const wrap = node('section', undefined, 'applied-edit-banner');
  const head = node('div', undefined, 'applied-edit-head');
  const info = node('div', undefined, 'applied-edit-info');

  if (summary?.error) {
    info.append(
      node(
        'span',
        t('编辑应用失败 · 已回退原样转发', 'Edit Failed · Forwarded Original'),
        'editor-pill is-warn',
      ),
      node('span', summary.error, 'muted'),
    );
  } else if (summary?.skippedReason) {
    info.append(
      node(
        'span',
        t(
          `编辑已跳过（v${summary.appliedRevision}）`,
          `Edits Skipped (v${summary.appliedRevision})`,
        ),
        'editor-pill is-muted',
      ),
      node('span', summary.skippedReason, 'muted'),
    );
  } else {
    const parts: string[] = [];
    if (summary?.deletedCount)
      parts.push(t(`删除 ${summary.deletedCount}`, `Deleted ${summary.deletedCount}`));
    if (summary?.placeholderCount)
      parts.push(t(`清空输出 ${summary.placeholderCount}`, `Cleared ${summary.placeholderCount}`));
    if (summary?.modifiedCount)
      parts.push(t(`修改 ${summary.modifiedCount}`, `Edited ${summary.modifiedCount}`));
    if (summary?.strippedReasoningCount)
      parts.push(
        t(
          `剥离思考 ${summary.strippedReasoningCount}`,
          `Stripped thinking ${summary.strippedReasoningCount}`,
        ),
      );
    if (summary?.insertedCount)
      parts.push(t(`插入 ${summary.insertedCount}`, `Inserted ${summary.insertedCount}`));
    info.append(
      node(
        'span',
        summary
          ? t(
              `已应用上下文编辑 v${summary.appliedRevision}`,
              `Context Edit Applied v${summary.appliedRevision}`,
            )
          : t('转发内容已被改写', 'Forwarded Request Modified'),
        'editor-pill is-ok',
      ),
      node(
        'span',
        parts.length
          ? t(
              `${parts.join(' · ')}（原始请求与实际转发均已双份保存）`,
              `${parts.join(' · ')} (both original and forwarded requests saved)`,
            )
          : t(
              '本次转发请求与收到的原始请求存在差异。',
              'The forwarded request differs from the original received request.',
            ),
        'muted',
      ),
    );
  }

  const diffBox = node('div', undefined, 'applied-edit-diff');
  diffBox.hidden = true;
  if (forwardedSame === false) {
    const toggleBtn = node(
      'button',
      t('查看原版 vs 转发版差异', 'View Original vs Forwarded Diff'),
      'editor-view-btn',
    ) as HTMLButtonElement;
    toggleBtn.type = 'button';
    let loaded = false;
    toggleBtn.addEventListener('click', async () => {
      if (!diffBox.hidden) {
        diffBox.hidden = true;
        toggleBtn.textContent = t('查看原版 vs 转发版差异', 'View Original vs Forwarded Diff');
        return;
      }
      diffBox.hidden = false;
      toggleBtn.textContent = t('收起原版 vs 转发版差异', 'Hide Original vs Forwarded Diff');
      if (loaded) return;
      diffBox.replaceChildren(node('div', t('正在加载差异…', 'Loading diff…'), 'muted'));
      try {
        const res = await api<RequestEditDiffResponse>(
          `/api/requests/${encodeURIComponent(recordId)}/edit-diff`,
        );
        loaded = true;
        if (!res.changes.length) {
          diffBox.replaceChildren(
            node(
              'div',
              t(
                '结构化文本无明显差异（可能仅结构字段变化，可在「原文」查看完整 JSON）。',
                'No visible text diff (only structural fields may have changed; check Raw for full JSON).',
              ),
              'muted',
            ),
          );
          return;
        }
        const frag = node('div', undefined, 'applied-edit-diff-body');
        frag.append(
          node(
            'p',
            t(
              '对比本次收到的原始请求 → 实际转发的修改版',
              'Comparing received original request → actual forwarded version',
            ),
            'muted',
          ),
        );
        const legend = node('p', undefined, 'request-diff-legend');
        legend.append(
          node('mark', t('新增内容', 'Added'), 'request-diff-append'),
          node('mark', t('修改后内容', 'Modified'), 'request-diff-edit'),
          node('del', t('删除或替换前的原内容', 'Removed / Original'), 'request-diff-edit'),
        );
        frag.append(legend);
        for (const change of res.changes) {
          const row = node('div', undefined, 'request-diff-row');
          row.append(node('code', change.path, 'request-diff-path'));
          if (change.before !== undefined) {
            const line = node('pre');
            line.append(
              change.prefix ?? '',
              node('del', change.before || t('“”', '""'), 'request-diff-edit'),
              change.suffix ?? '',
            );
            row.append(line);
          }
          if (change.after !== undefined) {
            const line = node('pre');
            line.append(
              change.prefix ?? '',
              node('mark', change.after || t('“”', '""'), `request-diff-${change.kind}`),
              change.suffix ?? '',
            );
            row.append(line);
          }
          frag.append(row);
        }
        diffBox.replaceChildren(frag);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        diffBox.replaceChildren(
          node('div', t(`读取差异失败：${msg}`, `Failed to load diff: ${msg}`), 'note note-warn'),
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
