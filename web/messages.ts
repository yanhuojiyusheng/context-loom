import {
  appendBatched,
  appendState,
  blockPopulate,
  contentViewControls,
  dump,
  getPreferredJsonWrap,
  groupCovers,
  groupPopulate,
  groupStateKeys,
  jsonOrPre,
  matchingPathChanges,
  parseDeletedMessage,
  renderDiffText,
  renderedContent,
  renderInlineDiffList,
  renderMarkdownBlock,
  renderUnclaimedMessageDiff,
  revealGroups,
} from './content-render.js';
import {
  ApiResponseError,
  addClass,
  api,
  collectElements,
  el,
  findElement,
  isAbort,
  node,
  removeClass,
  setMetaText,
} from './dom.js';
import { getSelectableUnitsForIndexes } from './editor.js';
import {
  blockTokenLabel,
  callDescription,
  callPreview,
  chipValue,
  formatTokens,
  messageChars,
  messageImages,
  object,
  previewOf,
  readableReasoning,
  textOf,
} from './format.js';
import { t } from './i18n.js';
import type {
  BackendProfile,
  BlockDiffInfo,
  BlockSelectUnit,
  ContextAnchor,
  ContextDiffIndex,
  ContextEditPreviewItem,
  ContextEditRenderHooks,
  DiffJumpTarget,
  JsonWrapState,
  RequestTextChange,
} from './types.js';

// 分块 token 由服务端用本地分词器估算，再按真实后端的标定换算；只有 usage 里的总量是实测值。
export const tokenState: {
  units: Record<string, number>;
  imageUnits: Record<string, number>;
  unknownImages: string[];
  unknownReasoning: string[];
  profile: BackendProfile;
  // 旧服务只返回一个数，没有按后端标定的基线估算值与工具口径，页面据实说明而不是装作已标定。
  legacy: boolean;
  ready: boolean;
  // 各块百分比的基准：有实测输入就用实测值，请求还没结束（没有 usage）时退回分块估算合计，
  // 这样流式过程中占比不会整片消失，请求完成后刷新又换成实测口径。
  base: number | undefined;
  baseMeasured: boolean;
  // pi 侧有、这次请求没带的思考（按消息下标）。
  droppedThinking: Record<string, string>;
  // 补显示的思考的本地估算 token（按消息下标）：它们没随请求发出，不在 units 里。
  backfilledTokens: Record<number, number>;
  inferredUserTokens: { index: number; tokens: number } | undefined;
} = {
  units: {},
  imageUnits: {},
  unknownImages: [],
  unknownReasoning: [],
  profile: { hidden: null, messages: 1, tools: 1 },
  legacy: false,
  ready: false,
  base: undefined,
  baseMeasured: false,
  droppedThinking: {},
  backfilledTokens: {},
  inferredUserTokens: undefined,
};

export interface CompactImageContext {
  sessionId: string | null;
  snapshotId: string | undefined;
  version: number;
  instance: string | undefined;
}

export const contextEnv: {
  getMode: () => string;
  ensureConversationMode: () => void;
  getCompactImageContext: () => CompactImageContext;
} = {
  getMode: () => 'conversation',
  ensureConversationMode: () => {},
  getCompactImageContext: () => ({
    sessionId: null,
    snapshotId: undefined,
    version: 0,
    instance: undefined,
  }),
};

export const contextJumpState: {
  history:
    | { left: number; top: number; generation: number; key: 'ArrowLeft' | 'ArrowRight' }
    | undefined;
} = {
  history: undefined,
};

export function blockShare(tokens: number | undefined, override?: string): HTMLElement {
  const ratio =
    tokens !== undefined && tokenState.base !== undefined && tokenState.base > 0
      ? (tokens / tokenState.base) * 100
      : undefined;
  // 非零但不足 0.1% 的块不显示成 0.0%：那看起来像算错了。
  const share =
    ratio === undefined ? '' : ratio > 0 && ratio < 0.1 ? '<0.1%' : `${ratio.toFixed(1)}%`;
  const label = node('span', share, 'block-share');
  label.title = share
    ? (override ??
      (tokenState.baseMeasured
        ? t('估算占输入 token 的比例', 'Estimated share of input tokens')
        : contextEnv.getMode() === 'pi-current'
          ? t(
              '估算占当前 Pi 上下文估算合计的比例，尚无实际请求 usage',
              'Estimated share of current Pi context total (no actual request usage yet)',
            )
          : t(
              '估算占分块估算合计的比例（本次请求尚未返回 usage）',
              'Estimated share of block estimate total (usage not returned yet)',
            )))
    : '';
  return label;
}

// 分块估算只覆盖能显示和编辑的上下文；服务端模板、隐藏内容与估算误差没有对应的块，
// 单独列一行，屏幕上各块的百分比之和才等于 100%，同时不把它们伪装成上下文块。
export function contextRemainder(
  total: number | undefined,
  input: number | undefined,
): HTMLElement | null {
  if (total === undefined || input === undefined || input <= 0 || total >= input) return null;
  const missing = input - total;
  const share = (missing / input) * 100;
  return node(
    'p',
    t(
      `未归入内容块 ≈${formatTokens(missing)} token · ${share.toFixed(1)}%：服务端模板、隐藏内容与估算残差，无法归到具体块。`,
      `Unattributed ≈${formatTokens(missing)} tokens · ${share.toFixed(1)}%: server template, hidden content, and estimation residual not attributable to specific blocks.`,
    ),
    'context-remainder',
  );
}

// 内容块与 JSON 路径一一对应；拿不到路径（例如本次响应、图片）就不显示数字。
export function unitTokens(path: string | undefined): number | undefined {
  if (path === undefined || tokenState.unknownImages.includes(path)) return undefined;
  if (tokenState.imageUnits[path] !== undefined) return tokenState.imageUnits[path];
  const value = tokenState.units[path];
  if (value === undefined) return undefined;
  const factor =
    path === 'tools' || path.startsWith('tools[')
      ? tokenState.profile.tools
      : tokenState.profile.messages;
  return Math.round(value * factor);
}

// Index each unit once: collapsed rounds must not rescan every token unit for every message.
let indexedTokenUnits: Record<string, number> | undefined;
let indexedImageUnits: Record<string, number> | undefined;
let indexedUnknownImages: string[] | undefined;
let indexedUnknownReasoning: string[] | undefined;
let tokensByMessage = new Map<number, { text: number; images: number; unknown: boolean }>();

function indexMessageTokens(): void {
  if (
    indexedTokenUnits === tokenState.units &&
    indexedImageUnits === tokenState.imageUnits &&
    indexedUnknownImages === tokenState.unknownImages &&
    indexedUnknownReasoning === tokenState.unknownReasoning
  )
    return;
  indexedTokenUnits = tokenState.units;
  indexedImageUnits = tokenState.imageUnits;
  indexedUnknownImages = tokenState.unknownImages;
  indexedUnknownReasoning = tokenState.unknownReasoning;
  tokensByMessage = new Map();
  const unit = (path: string) => {
    const match = /^messages\[(\d+)\](?:\.|$)/.exec(path);
    if (!match) return undefined;
    const index = Number(match[1]);
    let value = tokensByMessage.get(index);
    if (!value) {
      value = { text: 0, images: 0, unknown: false };
      tokensByMessage.set(index, value);
    }
    return value;
  };
  for (const [path, count] of Object.entries(tokenState.units)) {
    if (/\.skills\[\d+\]$/.test(path)) continue;
    const value = unit(path);
    if (value) value.text += count;
  }
  for (const [path, count] of Object.entries(tokenState.imageUnits)) {
    const value = unit(path);
    if (value) value.images += count;
  }
  for (const path of [...tokenState.unknownImages, ...tokenState.unknownReasoning]) {
    const value = unit(path);
    if (value) value.unknown = true;
  }
}

// 一条消息的估算值 = 该消息名下所有单元之和（正文分段、思考、工具调用等）。
export function messageTokens(indexes: number[]): number | undefined {
  if (!tokenState.ready) return undefined;
  indexMessageTokens();
  let total = 0;
  let images = 0;
  for (const index of indexes) {
    const value = tokensByMessage.get(index);
    if (value?.unknown) return undefined;
    // 补显示的思考没进请求，units 里没有它，单独加上才和消息块的显示对得上。
    total += (value?.text ?? 0) + (tokenState.backfilledTokens[index] ?? 0);
    images += value?.images ?? 0;
  }
  return Math.round(total * tokenState.profile.messages) + images;
}

function blockLabel(kind: string): string {
  switch (kind) {
    case 'text':
      return t('文本', 'Text');
    case 'thinking':
      return t('思考', 'Thinking');
    case 'call':
      return t('工具调用', 'Tool Call');
    case 'result':
      return t('工具结果', 'Tool Result');
    case 'image':
      return t('图片', 'Image');
    case 'tool-change':
      return t('工具变更', 'Tool Change');
    case 'unknown':
      return t('未知内容', 'Unknown');
    case 'system':
      return t('系统提示词', 'System Prompt');
    case 'skills':
      return 'Skills';
    case 'mcp':
      return 'MCP';
    case 'plugin':
      return t('插件消息', 'Plugin');
    case 'memory':
      return t('记忆／项目指令', 'Memory / Instructions');
    case 'tools':
      return t('工具定义', 'Tool Definitions');
    default:
      return kind;
  }
}

interface InlineEditConfig {
  initialText?: string;
  canRevert?: boolean;
  onEditingChange: (editing: boolean) => void;
  onSave: (nextText: string) => Promise<boolean>;
  onRevert?: () => Promise<boolean>;
  estimateCacheHint?: (nextText: string) => string;
  onSaveSkillSlice?: (start: number, end: number, nextSkillText: string) => Promise<boolean>;
  estimateSkillCacheHint?: (start: number, end: number, nextSkillText: string) => string;
}

interface SkillInlineEditConfig {
  onEditingChange: (editing: boolean) => void;
  onSaveSlice: (start: number, end: number, nextSkillText: string) => Promise<boolean>;
  estimateSliceCacheHint?: (start: number, end: number, nextSkillText: string) => string;
}

function clearBrowserSelection(): void {
  try {
    globalThis.getSelection?.()?.removeAllRanges?.();
  } catch {
    // Non-browser test DOMs have no selection API.
  }
}

function approxEditorTokens(text: string): number {
  return text.length ? Math.max(1, Math.round(text.length / 4)) : 0;
}

function replaceMessageContentText(
  value: unknown,
  effectiveText: string,
  includeToolResult = false,
): unknown {
  if (typeof value === 'string' || value == null) return effectiveText;
  if (!Array.isArray(value)) return effectiveText;
  const out: unknown[] = [];
  let replaced = false;
  for (const part of value) {
    if (typeof part === 'string') {
      if (!replaced && effectiveText.length > 0) out.push(effectiveText);
      replaced = true;
      continue;
    }
    const obj = object(part);
    const type = String(obj?.type ?? '');
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (!replaced && effectiveText.length > 0) out.push({ ...obj, text: effectiveText });
      replaced = true;
      continue;
    }
    if (includeToolResult && type === 'tool_result' && !replaced) {
      out.push({ ...obj, content: replaceMessageContentText(obj?.content, effectiveText, true) });
      replaced = true;
      continue;
    }
    out.push(part);
  }
  if (!replaced && (effectiveText.length > 0 || out.length === 0)) {
    let insertAt = 0;
    while (insertAt < out.length) {
      const type = String(object(out[insertAt])?.type ?? '');
      if (type === 'thinking' || type === 'redacted_thinking' || type === 'tool_result') {
        insertAt++;
      } else {
        break;
      }
    }
    out.splice(insertAt, 0, { type: 'text', text: effectiveText });
  }
  return out;
}

function textSegmentsOfContent(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) return [];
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
  return segments;
}

function extractVisibleContentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.length > 0) parts.push(item);
      continue;
    }
    const part = object(item);
    const type = String(part?.type ?? '');
    if (
      (type === 'text' || type === 'input_text' || type === 'output_text') &&
      typeof part?.text === 'string' &&
      part.text.length > 0
    ) {
      parts.push(part.text);
    } else if (type === 'tool_result') {
      const inner = extractVisibleContentText(part?.content);
      if (inner) parts.push(inner);
    }
  }
  return parts.join('\n');
}

function replaceVisibleContentText(value: unknown, nextText: string): unknown {
  if (typeof value === 'string' || value == null) return nextText;
  if (!Array.isArray(value)) return nextText;
  const out: unknown[] = [];
  let replaced = false;
  for (const item of value) {
    if (typeof item === 'string') {
      if (!replaced && nextText.length > 0) out.push(nextText);
      replaced = true;
      continue;
    }
    const part = object(item);
    const type = String(part?.type ?? '');
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (!replaced && nextText.length > 0) out.push({ ...part, text: nextText });
      replaced = true;
      continue;
    }
    out.push(item);
  }
  if (!replaced && nextText.length > 0) {
    let insertAt = 0;
    while (insertAt < out.length) {
      const type = String(object(out[insertAt])?.type ?? '');
      if (type === 'thinking' || type === 'redacted_thinking' || type === 'tool_result') {
        insertAt++;
      } else {
        break;
      }
    }
    out.splice(insertAt, 0, { type: 'text', text: nextText });
  }
  return out;
}

function replaceVisibleSystemContent(
  value: unknown,
  nextText: string,
  partIndex?: number,
): unknown {
  if (typeof value === 'string' || value == null) return nextText;
  if (!Array.isArray(value)) return nextText;
  const isTextPart = (item: unknown): boolean => {
    if (typeof item === 'string') return true;
    const type = String(object(item)?.type ?? '');
    return type === 'text' || type === 'input_text' || type === 'output_text';
  };
  const partText = (item: unknown): string =>
    typeof item === 'string' ? item : String(object(item)?.text ?? '');
  const replacePart = (item: unknown, text: string): unknown =>
    typeof item === 'string' ? text : { ...object(item), text };
  const parts = value.map((item) =>
    typeof item === 'object' && item !== null ? { ...object(item) } : item,
  );
  if (
    partIndex !== undefined &&
    Number.isInteger(partIndex) &&
    partIndex >= 0 &&
    partIndex < parts.length &&
    isTextPart(parts[partIndex])
  ) {
    if (nextText.length === 0) {
      parts[partIndex] = replacePart(parts[partIndex], '');
      const hasOtherText = parts.some(
        (item, index) => index !== partIndex && isTextPart(item) && partText(item).length > 0,
      );
      if (hasOtherText) return parts;
      return parts.filter((item) => !isTextPart(item));
    }
    parts[partIndex] = replacePart(parts[partIndex], nextText);
    return parts;
  }
  if (nextText.length === 0) return parts.filter((item) => !isTextPart(item));
  const firstTextIndex = parts.findIndex(isTextPart);
  if (firstTextIndex >= 0) {
    parts[firstTextIndex] = replacePart(parts[firstTextIndex], nextText);
    return parts;
  }
  let insertAt = 0;
  while (insertAt < parts.length) {
    const type = String(object(parts[insertAt])?.type ?? '');
    if (type === 'thinking' || type === 'redacted_thinking' || type === 'tool_result') {
      insertAt++;
    } else {
      break;
    }
  }
  parts.splice(insertAt, 0, { type: 'text', text: nextText });
  return parts;
}

/** Use the exact draft replacement text for display; effectiveText also contains tool-result text. */
function editedText(
  editItem: ContextEditPreviewItem | undefined,
  edit: ContextEditRenderHooks | undefined,
): string {
  const op = editItem?.opId
    ? edit?.draftOps.find((candidate) => candidate.id === editItem.opId)
    : undefined;
  return op?.op === 'replace_text' ? op.text : (editItem?.effectiveText ?? '');
}

function buildInlineBlockEditor(options: {
  initialText: string;
  canRevert?: boolean | undefined;
  onSave: (nextText: string) => Promise<boolean>;
  onRevert?: (() => Promise<boolean>) | undefined;
  estimateCacheHint?: ((nextText: string) => string) | undefined;
  onCancel: () => void;
}): { element: HTMLElement; isDirty: () => boolean; focus: () => void } {
  const { initialText, canRevert, onSave, onRevert, estimateCacheHint, onCancel } = options;
  const wrap = node('div', undefined, 'inline-editor');
  wrap.addEventListener('dblclick', (event) => event.stopPropagation());

  const textarea = node('textarea', undefined, 'inline-edit-textarea') as HTMLTextAreaElement;
  textarea.name = 'inline-edit-content';
  textarea.value = initialText;
  textarea.spellcheck = false;
  textarea.setAttribute('aria-label', t('编辑块内容', 'Edit block content'));
  const lineCount = initialText.split('\n').length;
  textarea.rows = Math.min(22, Math.max(4, lineCount + 1));

  const autoResize = () => {
    const scrollHeight = textarea.scrollHeight;
    if (typeof scrollHeight === 'number' && scrollHeight > 0) {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight + 4, 112), 520)}px`;
    }
  };

  const origTok = approxEditorTokens(initialText);
  const meta = node('span', undefined, 'inline-edit-meta mono');
  const updateMeta = () => {
    const val = textarea.value;
    const curTok = approxEditorTokens(val);
    const diff = curTok - origTok;
    const diffPart =
      val === initialText
        ? t('未修改', 'Unchanged')
        : diff === 0
          ? t('已修改 · tok 不变', 'Modified · tok unchanged')
          : diff > 0
            ? `≈ +${formatTokens(diff)} tok`
            : `≈ ${formatTokens(diff)} tok`;
    const cacheHint = val !== initialText && estimateCacheHint ? estimateCacheHint(val) : '';
    meta.textContent = cacheHint
      ? t(
          `${val.length} 字符 · ≈${formatTokens(curTok)} tok（${diffPart} · ${cacheHint}）`,
          `${val.length} chars · ≈${formatTokens(curTok)} tok (${diffPart} · ${cacheHint})`,
        )
      : t(
          `${val.length} 字符 · ≈${formatTokens(curTok)} tok（${diffPart}）`,
          `${val.length} chars · ≈${formatTokens(curTok)} tok (${diffPart})`,
        );
  };
  updateMeta();

  textarea.addEventListener('input', () => {
    updateMeta();
    autoResize();
  });

  const bar = node('div', undefined, 'inline-edit-bar');
  const infoGroup = node('div', undefined, 'inline-edit-info');
  infoGroup.append(
    meta,
    node(
      'span',
      t('Ctrl/⌘+Enter 保存 · Esc 取消', 'Ctrl/⌘+Enter to save · Esc to cancel'),
      'inline-edit-hint muted',
    ),
  );

  const actions = node('div', undefined, 'inline-edit-actions');
  let saving = false;

  const cancelBtn = node('button', t('取消', 'Cancel'), 'inline-edit-cancel') as HTMLButtonElement;
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (saving) return;
    onCancel();
  });

  const saveBtn = node(
    'button',
    t('保存草稿', 'Save Draft'),
    'btn-primary inline-edit-save',
  ) as HTMLButtonElement;
  saveBtn.type = 'button';

  const doSave = async () => {
    if (saving) return;
    const nextText = textarea.value;
    if (nextText === initialText) {
      onCancel();
      return;
    }
    saving = true;
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
    saveBtn.textContent = t('保存中…', 'Saving…');
    const ok = await onSave(nextText);
    if (!ok) {
      saving = false;
      saveBtn.disabled = false;
      cancelBtn.disabled = false;
      saveBtn.textContent = t('保存草稿', 'Save Draft');
    }
  };

  saveBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    void doSave();
  });

  if (canRevert && onRevert) {
    const revertBtn = node(
      'button',
      t('恢复原内容', 'Revert'),
      'editor-act-btn inline-edit-revert',
    ) as HTMLButtonElement;
    revertBtn.type = 'button';
    revertBtn.addEventListener('click', async (event) => {
      event.stopPropagation();
      if (saving) return;
      saving = true;
      revertBtn.disabled = true;
      saveBtn.disabled = true;
      cancelBtn.disabled = true;
      const ok = await onRevert();
      if (!ok) {
        saving = false;
        revertBtn.disabled = false;
        saveBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    });
    actions.append(revertBtn);
  }

  actions.append(cancelBtn, saveBtn);
  bar.append(infoGroup, actions);

  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!saving) onCancel();
    } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      void doSave();
    }
  });

  wrap.append(textarea, bar);
  return {
    element: wrap,
    isDirty: () => textarea.value !== initialText,
    focus: () => {
      autoResize();
      textarea.focus?.();
    },
  };
}

export function skillsContent(
  text: string,
  path?: string,
  inlineEdit?: SkillInlineEditConfig,
): HTMLElement | null {
  const entries = Array.from(text.matchAll(/<skill>\s*<name>([^<]*)<\/name>[\s\S]*?<\/skill>/g));
  if (!entries.length) return null;
  const list = node('div', undefined, 'skill-list');
  let offset = 0;
  for (const [index, entry] of entries.entries()) {
    const between = text.slice(offset, entry.index);
    if (between.trim()) list.append(node('pre', between));
    const name = (entry[1] ?? '').replace(
      /&(amp|lt|gt|quot|apos);/g,
      (_match, entity: string) =>
        ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[entity] ?? _match,
    );
    const item = node('details', undefined, inlineEdit ? 'tool-item block-editable' : 'tool-item');
    const summary = node('summary');
    const tokens = unitTokens(path === undefined ? undefined : `${path}.skills[${index}]`);
    summary.append(
      blockShare(tokens),
      node('strong', name, 'tool-name'),
      node('span', blockTokenLabel(tokens), 'block-tokens'),
    );
    const body = node('div', undefined, 'tool-body');
    let editing = false;
    let currentEditor: { isDirty: () => boolean; focus: () => void } | null = null;
    const setEditing = (next: boolean) => {
      if (editing === next) return;
      editing = next;
      inlineEdit?.onEditingChange(next);
      render();
    };
    const render = () => {
      item.dataset.view = editing ? 'editing' : 'rendered';
      body.dataset.view = item.dataset.view;
      if (inlineEdit) {
        const hint = editing
          ? t(
              '编辑中 · Ctrl/⌘+Enter 保存 · Esc 取消',
              'Editing · Ctrl/⌘+Enter to save · Esc to cancel',
            )
          : t('双击编辑该 Skill', 'Double-click to edit this skill');
        body.title = hint;
        body.setAttribute('aria-label', hint);
        summary.title = hint;
      }
      if (editing && inlineEdit) {
        const start = entry.index;
        const end = entry.index + entry[0].length;
        const editor = buildInlineBlockEditor({
          initialText: entry[0],
          onSave: (nextSkillText) => inlineEdit.onSaveSlice(start, end, nextSkillText),
          estimateCacheHint: inlineEdit.estimateSliceCacheHint
            ? (nextSkillText) =>
                inlineEdit.estimateSliceCacheHint?.(start, end, nextSkillText) ?? ''
            : undefined,
          onCancel: () => setEditing(false),
        });
        currentEditor = editor;
        body.replaceChildren(editor.element);
        editor.focus();
      } else {
        currentEditor = null;
        const description = /<description>([\s\S]*?)<\/description>/.exec(entry[0])?.[1] ?? '';
        const location = /<location>([\s\S]*?)<\/location>/.exec(entry[0])?.[1] ?? '';
        body.replaceChildren(node('p', description, 'tool-description'), node('p', location));
      }
    };
    if (inlineEdit) {
      body.tabIndex = 0;
      item.addEventListener('toggle', () => {
        if (!item.open && editing) setEditing(false);
      });
      const enterOrToggleEdit = (event: Event) => {
        if (editing) {
          event.stopPropagation();
          if (event.currentTarget === summary && !currentEditor?.isDirty()) {
            event.preventDefault();
            setEditing(false);
          } else {
            currentEditor?.focus();
          }
          return;
        }
        event.stopPropagation();
        event.preventDefault();
        clearBrowserSelection();
        item.open = true;
        setEditing(true);
      };
      summary.addEventListener('dblclick', enterOrToggleEdit);
      body.addEventListener('dblclick', enterOrToggleEdit);
      body.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && event.target === body && !editing) {
          event.preventDefault();
          event.stopPropagation();
          item.open = true;
          setEditing(true);
        }
      });
    }
    contentViewControls.set(item, {
      key: `skill:${index}:${name}`,
      read: () => ({}),
      restore: () => {},
    });
    render();
    item.append(summary, body);
    list.append(item);
    offset = entry.index + entry[0].length;
  }
  if (offset < text.length) list.append(node('pre', text.slice(offset)));
  return list;
}

export function deletedMessageCard(
  change: RequestTextChange,
  originalIndex: number,
  calls: Map<string, string>,
): HTMLElement {
  const parsed = parseDeletedMessage(change.before);
  if (parsed) {
    // 复用正常消息的渲染管线（Markdown、分段、工具调用、双击切原文），仅标记为已删除且不计入本次 token。
    const item = renderMessage(parsed, originalIndex, calls, true, true);
    delete item.dataset.messageIndex;
    item.dataset.deletedIndex = String(originalIndex);
    addClass(item, 'message-diff-edit');
    addClass(item, 'message-diff-deleted');
    const heading = findElement(item, (el) => el.tagName.toLowerCase() === 'h3');
    if (heading) {
      heading.textContent = t(
        `已删除 · ${heading.textContent}`,
        `Deleted · ${heading.textContent}`,
      );
      heading.append(node('span', t('前文删除', 'Deleted'), 'diff-tag diff-tag-edit'));
    }
    for (const blockEl of collectElements(
      item,
      (el) => el.tagName.toLowerCase() === 'details' && el.className.includes('content-block'),
    )) {
      addClass(blockEl, 'diff-has-edit');
    }
    return item;
  }
  const item = node('article', undefined, 'message message-diff-edit message-diff-deleted');
  item.dataset.deletedIndex = String(originalIndex);
  const heading = node(
    'h3',
    t(
      `已删除的历史消息（原位置 #${originalIndex + 1}）`,
      `Deleted message (previously #${originalIndex + 1})`,
    ),
  );
  heading.append(node('span', t('前文删除', 'Deleted'), 'diff-tag diff-tag-edit'));
  item.append(heading);
  const pre = node('pre', undefined, 'context-diff-text');
  pre.append(node('del', change.before ?? '', 'context-diff-del'));
  item.append(pre);
  return item;
}

export function block(
  kind: string,
  value: unknown,
  description = '',
  rawValue: unknown = value,
  expanded = false,
  tokens?: number,
  path?: string,
  shareTitle?: string,
  diffInfo?: BlockDiffInfo,
  inlineEdit?: InlineEditConfig,
): HTMLDetailsElement {
  let shownValue = value;
  let shownRaw = rawValue;
  const box = node(
    'details',
    undefined,
    `content-block block-${kind}${inlineEdit ? ' block-editable' : ''}`,
  );
  if (path !== undefined) box.dataset.tokenPath = path;
  // Collapsed by default; only the newest answered turn is opened by render().
  box.open = expanded;
  const summary = node('summary');
  // 正文、原始 JSON 和图片标记都等到第一次展开再构造：折叠时只建标题里的预览。
  let text: string | undefined;
  const textOfValue = () => (text ??= textOf(shownValue));
  let rawText: string | undefined;
  const textOfRaw = () => (rawText ??= shownRaw === shownValue ? textOfValue() : textOf(shownRaw));
  const previewSource =
    kind === 'image' ? undefined : kind === 'call' ? callPreview(shownValue) : textOfValue();
  const preview = previewSource === undefined ? '' : previewOf(previewSource);
  const previewNode = node(
    'span',
    preview,
    kind === 'call' ? 'block-preview call-command' : 'block-preview',
  );
  // 命令可能很长，标题只显示截断后的预览，悬停仍能拿到完整命令。
  if (kind === 'call' && previewSource) previewNode.title = previewSource;
  const blockChanges = diffInfo ? [...diffInfo.textChanges, ...diffInfo.extraChanges] : [];
  const hasBlockEdit = blockChanges.some((c) => c.kind === 'edit');
  const hasBlockAppend =
    Boolean(diffInfo?.addedWhole) || blockChanges.some((c) => c.kind === 'append');
  if (hasBlockEdit) addClass(box, 'diff-has-edit');
  else if (hasBlockAppend) addClass(box, 'diff-has-new');
  summary.append(
    blockShare(tokens, shareTitle),
    node('span', blockLabel(kind), `badge badge-${kind}`),
    ...(hasBlockEdit
      ? [node('span', t('前文差异', 'Prior Diff'), 'diff-tag diff-tag-edit')]
      : hasBlockAppend
        ? [
            node(
              'span',
              diffInfo?.addedWhole ? t('新增', 'New') : t('末尾追加', 'Appended'),
              'diff-tag diff-tag-new',
            ),
          ]
        : []),
    node('span', description, 'block-description'),
    previewNode,
    node('span', blockTokenLabel(tokens), 'block-tokens'),
  );
  const body = node('div', undefined, 'block-body');
  if (inlineEdit) body.tabIndex = 0;
  const jsonState: JsonWrapState = { wrapped: getPreferredJsonWrap() };
  let editing = false;
  let currentEditor: { isDirty: () => boolean; focus: () => void } | null = null;
  let remoteImageLoaded = false;
  let populated = false;
  const setEditing = (next: boolean) => {
    if (editing === next) return;
    editing = next;
    inlineEdit?.onEditingChange(next);
    renderBody();
  };
  // Compact current-context images arrive as path-addressed stubs; fetch the exact part on first
  // expansion and leave the legacy full-payload rendering untouched.
  let compactImageLoaded = false;
  let compactImageState: 'idle' | 'loading' | 'error' = 'idle';
  let compactImageError = '';
  const loadCompactImage = async (ref: string) => {
    const ctx = contextEnv.getCompactImageContext();
    const expected = ctx.snapshotId;
    const version = ctx.version;
    const params = new URLSearchParams({
      session: ctx.sessionId ?? '',
      snapshot: expected ?? '',
      path: ref,
    });
    if (ctx.instance) params.set('instance', ctx.instance);
    try {
      const loaded = await api<{ snapshotId: string; value: unknown }>(
        `/api/pi/current/content?${params}`,
      );
      const current = contextEnv.getCompactImageContext();
      if (version !== current.version || expected !== current.snapshotId) return;
      shownValue = loaded.value;
      shownRaw = loaded.value;
      text = undefined;
      rawText = undefined;
      compactImageLoaded = true;
      compactImageState = 'idle';
      renderBody();
    } catch (error) {
      const current = contextEnv.getCompactImageContext();
      if (version !== current.version || expected !== current.snapshotId || isAbort(error)) return;
      compactImageState = 'error';
      compactImageError =
        error instanceof ApiResponseError && error.status === 409
          ? t('当前上下文已更新，请刷新页面', 'Current context updated; please refresh the page')
          : error instanceof Error
            ? error.message
            : String(error);
      renderBody();
    }
  };
  const renderBody = () => {
    populated = true;
    body.dataset.view = editing ? 'editing' : 'rendered';
    box.dataset.view = body.dataset.view;
    if (inlineEdit) {
      const hint = editing
        ? t(
            '编辑中 · Ctrl/⌘+Enter 保存 · Esc 取消',
            'Editing · Ctrl/⌘+Enter to save · Esc to cancel',
          )
        : t('双击编辑内容', 'Double-click to edit content');
      body.title = hint;
      body.setAttribute('aria-label', hint);
      summary.title = hint;
    }
    if (editing && inlineEdit) {
      const editor = buildInlineBlockEditor({
        initialText: inlineEdit.initialText ?? textOfValue(),
        canRevert: inlineEdit.canRevert,
        onSave: inlineEdit.onSave,
        onRevert: inlineEdit.onRevert,
        estimateCacheHint: inlineEdit.estimateCacheHint,
        onCancel: () => setEditing(false),
      });
      currentEditor = editor;
      body.replaceChildren(editor.element);
      editor.focus();
      return;
    }
    currentEditor = null;
    const image = kind === 'image' ? object(shownValue) : undefined;
    const loom = object(image?.loom);
    const loomRef = typeof loom?.ref === 'string' ? loom.ref : undefined;
    if (kind === 'image' && loomRef && !compactImageLoaded) {
      if (compactImageState === 'idle') {
        compactImageState = 'loading';
        void loadCompactImage(loomRef);
      }
      if (compactImageState === 'error') {
        const retry = node('button', t('重新加载图片', 'Reload Image'));
        retry.type = 'button';
        retry.addEventListener('click', () => {
          compactImageState = 'idle';
          compactImageError = '';
          renderBody();
        });
        body.replaceChildren(
          node(
            'p',
            t(
              `图片按需加载失败：${compactImageError}`,
              `Failed to load image: ${compactImageError}`,
            ),
            'note',
          ),
          retry,
        );
      } else body.replaceChildren(node('p', t('正在加载图片…', 'Loading image…'), 'muted'));
      return;
    }
    const source = object(image?.source);
    const fileId =
      source?.type === 'file' && typeof source.file_id === 'string' && source.file_id
        ? source.file_id
        : undefined;
    const url =
      typeof image?.image_url === 'string' ? image.image_url : object(image?.image_url)?.url;
    const data = image?.data ?? source?.data;
    const mime = image?.mimeType ?? image?.media_type ?? source?.media_type;
    const src =
      typeof url === 'string'
        ? url
        : typeof data === 'string' && typeof mime === 'string'
          ? `data:${mime};base64,${data}`
          : '';
    if (fileId) {
      body.replaceChildren(
        node(
          'p',
          t(`Files API 图片引用：${fileId}`, `Files API image reference: ${fileId}`),
          'muted',
        ),
      );
    } else if (/^https?:\/\//i.test(src) && !remoteImageLoaded) {
      const load = node('button', t('加载外部图片', 'Load External Image'));
      load.setAttribute('type', 'button');
      load.addEventListener('click', () => {
        remoteImageLoaded = true;
        renderBody();
      });
      const urlText = node('span', src, 'muted');
      const wrap = node('div', undefined, 'remote-image-guard');
      wrap.append(load, urlText);
      body.replaceChildren(wrap);
    } else if (/^(?:https?:\/\/|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(src)) {
      const preview = node('img', undefined, 'image-preview');
      preview.setAttribute('referrerpolicy', 'no-referrer');
      preview.setAttribute('src', src);
      preview.setAttribute('alt', t('图片', 'Image'));
      preview.addEventListener('error', () => body.replaceChildren(node('pre', textOfRaw())));
      body.replaceChildren(preview);
    } else {
      const textChanges = typeof shownValue === 'string' ? (diffInfo?.textChanges ?? []) : [];
      const extraChanges = diffInfo?.extraChanges ?? [];
      const skillEditHook =
        kind === 'skills' && inlineEdit?.onSaveSkillSlice
          ? {
              onEditingChange: inlineEdit.onEditingChange,
              onSaveSlice: inlineEdit.onSaveSkillSlice,
              ...(inlineEdit.estimateSkillCacheHint
                ? { estimateSliceCacheHint: inlineEdit.estimateSkillCacheHint }
                : {}),
            }
          : undefined;
      const main =
        textChanges.length > 0
          ? renderDiffText(textOfValue(), textChanges)
          : typeof shownValue !== 'string'
            ? jsonOrPre(textOfRaw(), false, jsonState)
            : kind === 'skills'
              ? (skillsContent(textOfValue(), path, skillEditHook) ??
                renderedContent(textOfValue(), jsonState))
              : renderedContent(textOfValue(), jsonState);
      if (extraChanges.length > 0) body.replaceChildren(renderInlineDiffList(extraChanges), main);
      else body.replaceChildren(main);
    }
  };
  blockPopulate.set(box, () => {
    if (!populated) renderBody();
  });
  box.addEventListener('toggle', () => {
    // 第一次展开才建正文；折叠时退出行内编辑，避免悬挂未保存状态阻塞轮询。
    if (box.open) {
      if (!populated) renderBody();
      return;
    }
    if (editing) setEditing(false);
  });
  if (inlineEdit) {
    const isInteractiveControl = (target: EventTarget | null) => {
      const el = target as Element | null;
      const tag = el?.tagName?.toLowerCase();
      return tag === 'input' || tag === 'button' || tag === 'textarea';
    };
    summary.addEventListener('dblclick', (event) => {
      if (isInteractiveControl(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      clearBrowserSelection();
      box.open = true;
      if (!editing) {
        setEditing(true);
      } else if (!currentEditor?.isDirty()) {
        setEditing(false);
      } else {
        currentEditor.focus();
      }
    });
    body.addEventListener('dblclick', (event) => {
      if (editing || isInteractiveControl(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      clearBrowserSelection();
      box.open = true;
      setEditing(true);
    });
    body.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.target === body && !editing) {
        event.preventDefault();
        box.open = true;
        setEditing(true);
      }
    });
    const editHint = t('双击编辑内容', 'Double-click to edit content');
    summary.title = editHint;
    body.title = editHint;
    body.setAttribute('aria-label', body.title);
  }
  body.dataset.view = 'rendered';
  box.dataset.view = 'rendered';
  contentViewControls.set(box, {
    key: `block:${kind}:${path ?? description}`,
    read: () => ({
      wrapped: jsonState.wrapped,
      ...(jsonState.foldedLines?.length ? { foldedLines: [...jsonState.foldedLines] } : {}),
    }),
    restore: (view) => {
      const wrapped = getPreferredJsonWrap();
      const prevFolded = jsonState.foldedLines?.join(',') ?? '';
      const nextFolded = view.foldedLines?.join(',') ?? '';
      const changed = jsonState.wrapped !== wrapped || prevFolded !== nextFolded;
      jsonState.wrapped = wrapped;
      jsonState.foldedLines = view.foldedLines?.length ? [...view.foldedLines] : undefined;
      if (view.open && (!populated || changed)) renderBody();
      else if (!view.open) populated = false;
    },
  });
  if (expanded) renderBody();
  box.append(summary, body);
  return box;
}

// Fields that carry context: every other request field is reported outside the context sequence.
const contextFields = new Set(['messages', 'tools']);

// Request fields that never reach the model as context: one compact line above the context.
export function requestMeta(request: object): HTMLElement | null {
  const chips: HTMLElement[] = [];
  for (const [key, value] of Object.entries(request)) {
    if (value === undefined || contextFields.has(key) || key === 'model') continue;
    const { text, full } = chipValue(value);
    const chip = node('span', undefined, 'chip');
    chip.title = `${key} = ${full}`;
    chip.append(node('span', key, 'chip-key'), node('span', text, 'chip-value'));
    chips.push(chip);
  }
  if (!chips.length) return null;
  const row = node('section', undefined, 'request-meta');
  row.append(
    node(
      'span',
      t('请求参数（不进入上下文）', 'Request Parameters (excluded from context)'),
      'request-meta-label',
    ),
    ...chips,
  );
  return row;
}

export function toolEntry(
  tool: unknown,
  index: number,
  tokens?: number,
  edits?: RequestTextChange[],
): HTMLDetailsElement {
  const call = object(tool);
  const fn = object(call?.function) ?? call;
  const name = String(fn?.name ?? call?.name ?? t(`工具 ${index + 1}`, `Tool ${index + 1}`));
  const description = typeof fn?.description === 'string' ? fn.description : '';
  const item = node('details', undefined, 'tool-item');
  item.dataset.tokenPath = `tools[${index}]`;
  const hasEdit = Boolean(edits?.length);
  if (hasEdit) addClass(item, 'diff-has-edit');
  // Collapsed by default: 18 expanded tools make the page ~14k px tall.
  item.open = false;
  const summary = node('summary');
  summary.append(
    blockShare(tokens),
    node('strong', name, 'tool-name'),
    ...(hasEdit ? [node('span', t('前文差异', 'Prior Diff'), 'diff-tag diff-tag-edit')] : []),
    node('span', blockTokenLabel(tokens), 'block-tokens'),
  );
  const body = node('div', undefined, 'tool-body');
  const jsonState: JsonWrapState = { wrapped: getPreferredJsonWrap() };
  let populated = false;
  const descPathA = `tools[${index}].function.description`;
  const descPathB = `tools[${index}].description`;
  const descChanges = (edits ?? []).filter(
    (c) => (c.path === descPathA || c.path === descPathB) && c.range !== undefined,
  );
  const otherEdits = (edits ?? []).filter((c) => !descChanges.includes(c));
  const renderBody = () => {
    populated = true;
    body.dataset.view = 'rendered';
    item.dataset.view = 'rendered';
    const parts: HTMLElement[] = [];
    if (otherEdits.length > 0) parts.push(renderInlineDiffList(otherEdits));
    if (descChanges.length > 0 && description) {
      const descWrap = node('div', undefined, 'tool-description');
      descWrap.append(renderDiffText(description, descChanges));
      parts.push(descWrap);
    } else if (description.trim()) {
      parts.push(
        renderMarkdownBlock(description, 'tool-description rendered-content', { callouts: true }),
      );
    } else {
      parts.push(node('p', t('无描述', 'No description'), 'tool-description is-empty'));
    }
    parts.push(jsonOrPre(textOf(fn?.parameters ?? {}), false, jsonState));
    body.replaceChildren(...parts);
  };
  blockPopulate.set(item, () => {
    if (!populated) renderBody();
  });
  item.addEventListener('toggle', () => {
    if (item.open && !populated) {
      // 工具定义可能很大（几十个参数）：第一次展开才序列化。
      renderBody();
    }
  });
  body.dataset.view = 'rendered';
  item.dataset.view = 'rendered';
  contentViewControls.set(item, {
    key: `tool:${index}:${name}`,
    read: () => ({
      wrapped: jsonState.wrapped,
      ...(jsonState.foldedLines?.length ? { foldedLines: [...jsonState.foldedLines] } : {}),
    }),
    restore: (view) => {
      const wrapped = getPreferredJsonWrap();
      const prevFolded = jsonState.foldedLines?.join(',') ?? '';
      const nextFolded = view.foldedLines?.join(',') ?? '';
      const changed = jsonState.wrapped !== wrapped || prevFolded !== nextFolded;
      jsonState.wrapped = wrapped;
      jsonState.foldedLines = view.foldedLines?.length ? [...view.foldedLines] : undefined;
      if (view.open && (!populated || changed)) renderBody();
      else if (!view.open) populated = false;
    },
  });
  item.append(summary, body);
  return item;
}

// Tool definitions are context too: one block in their request position, one entry per tool.
export function toolsBlock(value: unknown, diff?: ContextDiffIndex): HTMLDetailsElement {
  const tools = Array.isArray(value) ? value : [];
  const total = unitTokens('tools');
  const counts = blockTokenLabel(total);
  const box = node('details', undefined, 'content-block block-tools');
  box.dataset.tokenPath = 'tools';
  if (diff?.toolsHasEdit) addClass(box, 'diff-has-edit');
  box.open = false;
  const summary = node('summary');
  summary.append(
    blockShare(total),
    node('span', blockLabel('tools'), 'badge badge-tools'),
    ...(diff?.toolsHasEdit
      ? [node('span', t('前文差异', 'Prior Diff'), 'diff-tag diff-tag-edit')]
      : []),
    node(
      'span',
      t(
        `${tools.length} 个工具，按请求顺序`,
        `${tools.length} ${tools.length === 1 ? 'tool' : 'tools'}, in request order`,
      ),
      'block-description',
    ),
    node('span', counts, 'block-tokens'),
  );
  const body = node('div', undefined, 'tool-list');
  if (diff?.toolsWholeChanges.length) {
    body.append(renderInlineDiffList(diff.toolsWholeChanges));
  }
  tools.forEach((tool, index) => {
    body.append(toolEntry(tool, index, unitTokens(`tools[${index}]`), diff?.toolEdits.get(index)));
  });
  box.append(summary, body);
  return box;
}

// 描述由若干段拼成，个别段（如图片张数）带自己的样式，所以用文本节点而不是大段字符串。
export function descriptionSpan(description: string | (string | HTMLElement)[]): HTMLSpanElement {
  const span = node('span', undefined, 'block-description');
  if (typeof description === 'string') {
    span.textContent = description;
    return span;
  }
  for (const part of description) span.append(typeof part === 'string' ? node('span', part) : part);
  return span;
}

// A foldable group of messages: one shared shape for the leading instructions and for one turn of
// the conversation. The heading says what the group holds; the messages inside keep their own
// headings and content blocks, so nothing is flattened or reordered.
export function groupBlock(
  boxClass: string,
  badgeClass: string,
  label: string,
  // 描述可以是纯文本，也可以是分段的文本与节点（标题里某些信息要单独上色）。
  description: string | (string | HTMLElement)[],
  opened: boolean,
  fill: (body: HTMLElement) => void,
  tokens?: number,
  covers?: (key: string) => boolean,
  tags: HTMLElement[] = [],
): HTMLDetailsElement {
  const box = node('details', undefined, `content-block ${boxClass}`);
  groupStateKeys.set(box, `${boxClass}|${label}`);
  box.open = opened;
  const summary = node('summary');
  const counts = blockTokenLabel(tokens);
  summary.append(
    blockShare(tokens),
    node('span', label, `badge ${badgeClass}`),
    descriptionSpan(description),
    ...tags,
    node('span', counts, 'block-tokens'),
  );
  const body = node('div', undefined, 'fold-list');
  // 一轮旧对话可能包含几百条消息：折叠时只建标题，第一次展开才构造消息和自己的正文。
  let populated = false;
  const populate = () => {
    if (populated) return;
    populated = true;
    fill(body);
  };
  if (opened) populate();
  box.addEventListener('toggle', () => {
    if (box.open) populate();
  });
  if (covers) {
    groupCovers.set(box, covers);
    groupPopulate.set(box, populate);
  }
  if (boxClass === 'block-round') {
    box.addEventListener('dblclick', (event) => {
      const target = event.target as Element | null;
      const classes = target?.className?.split(' ') ?? [];
      // Blank padding lives on the group, its header row and the message article. Text and
      // rendered content still keep their own double-click actions, such as the raw view.
      if (
        !box.open ||
        (target !== box && target !== summary && target !== body && !classes.includes('message'))
      )
        return;
      event.preventDefault();
      box.open = false;
    });
  }
  box.append(summary, body);
  return box;
}

function makeSelectCheckbox(
  units: BlockSelectUnit[],
  ariaLabel: string,
  edit: ContextEditRenderHooks,
  host?: HTMLElement,
): HTMLInputElement {
  const cb = node('input', undefined, 'edit-select-checkbox') as HTMLInputElement;
  cb.type = 'checkbox';
  cb.setAttribute('aria-label', ariaLabel);
  cb.title = ariaLabel;
  cb.addEventListener('click', (event) => {
    event.stopPropagation();
  });
  cb.addEventListener('dblclick', (event) => {
    event.stopPropagation();
  });
  cb.addEventListener('change', (event) => {
    event.stopPropagation();
    edit.toggleUnits(units, cb.checked);
  });
  edit.registerCheckbox(
    units.map((u) => u.id),
    cb,
    host,
  );
  return cb;
}

function makeUndoButton(label: string, onClick: () => void): HTMLButtonElement {
  const btn = node('button', label, 'editor-act-btn') as HTMLButtonElement;
  btn.type = 'button';
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    event.preventDefault();
    onClick();
  });
  btn.addEventListener('dblclick', (event) => {
    event.stopPropagation();
  });
  return btn;
}

function buildGroupEditState(
  indexes: number[],
  edit?: ContextEditRenderHooks,
): {
  tag: HTMLElement | null;
  undoBtn: HTMLButtonElement | null;
  allDeleted: boolean;
  units: BlockSelectUnit[];
} {
  if (!edit?.itemsByIndex.size) {
    return { tag: null, undoBtn: null, allDeleted: false, units: [] };
  }
  let changed = 0;
  let manualChanged = 0;
  let deletedMsgs = 0;
  let delta = 0;
  for (const idx of indexes) {
    const info = edit.itemsByIndex.get(idx);
    if (!info) continue;
    if (info.status === 'deleted' || info.status === 'paired-deleted') deletedMsgs++;
    if (info.status === 'unchanged') continue;
    changed++;
    if (info.source !== 'preset') manualChanged++;
    delta += info.effectiveTokens - info.originalTokens;
  }
  const allDeleted = indexes.length > 0 && deletedMsgs === indexes.length;
  const deltaText =
    delta < 0
      ? ` · ≈${formatTokens(delta)} tok`
      : delta > 0
        ? ` · ≈+${formatTokens(delta)} tok`
        : '';
  const presetOnly = changed > 0 && manualChanged === 0;
  const hasPreset = changed > manualChanged;
  const presetSuffix = hasPreset ? t('（含预设）', ' (incl. preset)') : '';
  const tag =
    allDeleted && presetOnly
      ? node(
          'span',
          t(
            `预设已删除整轮${deltaText}（移除预设可恢复）`,
            `Preset deleted turn${deltaText} (remove preset to restore)`,
          ),
          'edit-tag is-deleted',
        )
      : allDeleted
        ? node(
            'span',
            t(`整轮已删除${deltaText}${presetSuffix}`, `Turn deleted${deltaText}${presetSuffix}`),
            'edit-tag is-deleted',
          )
        : changed > 0
          ? node(
              'span',
              presetOnly
                ? t(
                    `预设已应用 ${changed}${deltaText}（移除预设可恢复）`,
                    `Preset applied ${changed}${deltaText} (remove preset to restore)`,
                  )
                : t(
                    `已删改 ${changed}${deltaText}${presetSuffix}`,
                    `${changed} edited${deltaText}${presetSuffix}`,
                  ),
              'edit-tag',
            )
          : null;
  const undoBtn =
    edit.active && manualChanged > 0
      ? makeUndoButton(
          allDeleted ? t('撤销整轮删除', 'Undo Turn Delete') : t('撤销本轮改动', 'Undo Turn Edits'),
          () => edit.onAction({ kind: 'revert_round', messageIndexes: indexes }),
        )
      : null;
  const units = edit.active ? getSelectableUnitsForIndexes(indexes) : [];
  return { tag, undoBtn, allDeleted, units };
}

function editStatusTag(item: ContextEditPreviewItem): { text: string; cls: string } | null {
  switch (item.status) {
    case 'deleted':
      return { text: t('已删除', 'Deleted'), cls: 'is-danger' };
    case 'paired-deleted':
      return { text: t('配对联动删除', 'Paired Delete'), cls: 'is-danger' };
    case 'placeholder':
      return {
        text:
          item.source === 'preset'
            ? t('预设 · 已清空输出', 'Preset · Output Cleared')
            : t('已清空输出', 'Output Cleared'),
        cls: 'is-warn',
      };
    case 'modified': {
      const hasSubDeletes =
        item.textCleared || item.reasoningStripped || (item.deletedCallIds?.length ?? 0) > 0;
      return {
        text: hasSubDeletes ? t('已部分删改', 'Partially Edited') : t('已编辑', 'Edited'),
        cls: 'is-accent',
      };
    }
    case 'reasoning-stripped':
      return { text: t('已删思考块', 'Thinking Stripped'), cls: 'is-warn' };
    default:
      return null;
  }
}

function applyMessageEditUI(
  item: HTMLElement,
  heading: HTMLElement,
  bodyNodes: HTMLElement[],
  index: number,
  edit: ContextEditRenderHooks,
): void {
  const preview = edit.itemsByIndex.get(index);
  if (!preview) {
    for (const child of bodyNodes) item.append(child);
    return;
  }

  const msgUnits = getSelectableUnitsForIndexes([index]);
  const isDeleted = preview.status === 'deleted' || preview.status === 'paired-deleted';

  // Message-level tri-state checkbox (selects/deselects all blocks in this message).
  if (edit.active && !isDeleted && msgUnits.length > 0) {
    const cb = makeSelectCheckbox(
      msgUnits,
      t(`选择第 ${index + 1} 条消息`, `Select message #${index + 1}`),
      edit,
      item,
    );
    heading.prepend(cb);
  }

  const badge = editStatusTag(preview);
  if (badge) heading.append(node('span', badge.text, `editor-status-badge ${badge.cls}`));
  if (preview.originalTokens !== preview.effectiveTokens) {
    heading.append(
      node(
        'span',
        `≈ ${formatTokens(preview.originalTokens)} → ${formatTokens(preview.effectiveTokens)} tok`,
        'editor-token-badge mono',
      ),
    );
  }

  if (edit.active && preview.status !== 'unchanged') {
    const actions = node('span', undefined, 'message-edit-actions');
    if (preview.status === 'paired-deleted') {
      actions.append(
        node(
          'span',
          t('随配对工具调用/结果自动联动删除', 'Auto-deleted with paired tool call/result'),
          'muted editor-paired-hint',
        ),
      );
    }
    if (preview.source === 'preset') {
      actions.append(
        node(
          'span',
          t(
            '由预设规则生成，请移除对应预设后恢复',
            'Generated by a preset rule; remove the preset to restore',
          ),
          'muted editor-paired-hint',
        ),
      );
    } else {
      actions.append(
        makeUndoButton(
          isDeleted ? t('撤销删除', 'Undo Delete') : t('恢复整条', 'Revert Message'),
          () => edit.onAction({ kind: 'revert_message', messageIndex: index }),
        ),
      );
    }
    heading.append(actions);
  }

  const wrapOriginal = (summaryText: string): HTMLDetailsElement => {
    const details = node('details', undefined, 'message-edit-original');
    details.append(node('summary', summaryText));
    const inner = node('div', undefined, 'message-edit-original-body');
    for (const child of bodyNodes) inner.append(child);
    details.append(inner);
    return details;
  };

  if (isDeleted) {
    addClass(item, 'message-edit-deleted');
    item.append(
      wrapOriginal(
        preview.status === 'paired-deleted'
          ? t(
              '已随配对工具调用/结果联动删除（点击展开查看原内容）',
              'Auto-deleted with paired tool call/result (click to view original)',
            )
          : t(
              '已标记删除，发送时不包含此消息（点击展开查看原内容）',
              'Marked for deletion; excluded when sent (click to view original)',
            ),
      ),
    );
    return;
  }

  if (preview.status === 'placeholder') {
    addClass(item, 'message-edit-placeholder');
    const eff = node(
      'div',
      undefined,
      edit.active ? 'message-edit-effective block-editable' : 'message-edit-effective',
    );
    const renderPlaceholderView = () => {
      eff.dataset.view = 'rendered';
      eff.title = edit.active ? t('双击编辑占位文本', 'Double-click to edit placeholder text') : '';
      eff.replaceChildren(
        node(
          'div',
          edit.active
            ? t(
                '发送时将替换为占位文本（双击可编辑）：',
                'Will be replaced with placeholder text when sent (double-click to edit):',
              )
            : t('发送时将替换为占位文本：', 'Will be replaced with placeholder text when sent:'),
          'message-edit-effective-label',
        ),
        node('pre', preview.effectiveText, 'message-edit-effective-text'),
      );
    };
    renderPlaceholderView();
    if (edit.active) {
      let phEditing = false;
      eff.addEventListener('dblclick', (event) => {
        if (phEditing) return;
        event.preventDefault();
        event.stopPropagation();
        clearBrowserSelection();
        phEditing = true;
        edit.setInlineEditing(true);
        eff.dataset.view = 'editing';
        const editor = buildInlineBlockEditor({
          initialText: preview.effectiveText,
          canRevert: preview.source !== 'preset',
          onSave: (nextText) =>
            edit.onAction({ kind: 'placeholder', messageIndex: index, text: nextText }),
          onRevert: () => edit.onAction({ kind: 'revert_message', messageIndex: index }),
          onCancel: () => {
            if (!phEditing) return;
            phEditing = false;
            edit.setInlineEditing(false);
            renderPlaceholderView();
          },
        });
        eff.replaceChildren(editor.element);
        editor.focus();
      });
    }
    item.append(eff, wrapOriginal(t('查看修改前原内容', 'View original before edit')));
    return;
  }

  // Attach sub-block checkboxes and sub-block deleted indicators directly onto each <details.content-block>.
  const deletedCalls = new Set(preview.deletedCallIds ?? []);
  const unitByKind = (kind: BlockSelectUnit['kind']) => msgUnits.find((u) => u.kind === kind);
  const singleWholeUnit =
    msgUnits.length === 1 && msgUnits[0]?.kind === 'message' ? msgUnits[0] : undefined;

  for (const child of bodyNodes) {
    const sum = child.children[0] as HTMLElement | undefined;
    const isContentBlock =
      child.tagName.toLowerCase() === 'details' && sum && sum.tagName.toLowerCase() === 'summary';
    if (!isContentBlock) {
      item.append(child);
      continue;
    }

    const bKind = child.dataset.blockKind ?? '';
    const callId = child.dataset.callId;
    const secStart = child.dataset.sectionStart;
    const secEnd = child.dataset.sectionEnd;

    if (bKind === 'thinking' && preview.reasoningStripped) {
      if (edit.previewOnly) continue;
      addClass(child, 'block-edit-deleted');
      sum.append(node('span', t('已删除', 'Deleted'), 'editor-status-badge is-danger'));
      if (edit.active && preview.source !== 'preset') {
        sum.append(
          makeUndoButton(t('撤销', 'Undo'), () =>
            edit.onAction({ kind: 'revert_thinking', messageIndex: index }),
          ),
        );
      }
      item.append(child);
      continue;
    }

    if (bKind === 'call' && callId && deletedCalls.has(callId)) {
      if (edit.previewOnly) continue;
      addClass(child, 'block-edit-deleted');
      sum.append(node('span', t('已删除', 'Deleted'), 'editor-status-badge is-danger'));
      if (edit.active && preview.source !== 'preset') {
        sum.append(
          makeUndoButton(t('撤销', 'Undo'), () =>
            edit.onAction({ kind: 'revert_call', messageIndex: index, callId }),
          ),
        );
      }
      item.append(child);
      continue;
    }

    if ((bKind === 'text' || bKind === 'result') && preview.textCleared) {
      if (edit.previewOnly) continue;
      addClass(child, 'block-edit-deleted');
      sum.append(node('span', t('已清空', 'Cleared'), 'editor-status-badge is-danger'));
      if (edit.active && preview.source !== 'preset') {
        sum.append(
          makeUndoButton(t('撤销', 'Undo'), () =>
            edit.onAction({ kind: 'revert_text', messageIndex: index }),
          ),
        );
      }
      item.append(child);
      continue;
    }

    if (
      preview.status === 'modified' &&
      !preview.textCleared &&
      preview.effectiveText !== preview.originalText &&
      (bKind === 'text' || bKind === 'result')
    ) {
      addClass(child, 'block-edit-modified');
      sum.append(node('span', t('已编辑', 'Edited'), 'editor-status-badge is-accent'));
    }

    if (edit.active) {
      let targetUnit: BlockSelectUnit | undefined;
      if (singleWholeUnit) {
        targetUnit = singleWholeUnit;
      } else if (bKind === 'thinking') {
        targetUnit = unitByKind('thinking');
      } else if (bKind === 'text') {
        targetUnit = unitByKind('text');
      } else if (bKind === 'call' && callId) {
        targetUnit = msgUnits.find((u) => u.kind === 'call' && u.callId === callId);
      } else if (secStart !== undefined && secEnd !== undefined) {
        const s = Number(secStart);
        const e = Number(secEnd);
        targetUnit = msgUnits.find(
          (u) => u.kind === 'system_section' && u.start === s && u.end === e,
        );
      }
      if (targetUnit) {
        const cb = makeSelectCheckbox(
          [targetUnit],
          t(`选择块：${targetUnit.label}`, `Select block: ${targetUnit.label}`),
          edit,
          child,
        );
        sum.prepend(cb);
      }
    }
    item.append(child);
  }
}

type InsertAfterOp = Extract<ContextEditRenderHooks['draftOps'][number], { op: 'insert_after' }>;

function editAnchorKey(anchor: ContextAnchor | { kind: 'tail' }): string {
  switch (anchor.kind) {
    case 'system':
      return 'system';
    case 'tail':
      return 'tail';
    case 'tool_result':
      return `tool_result:${anchor.callId}`;
    case 'tool_call':
      return `tool_call:${anchor.callId}${anchor.block ? ':block' : ''}`;
    case 'message':
      return `message:${anchor.role}:${anchor.contentHash}:${anchor.occurrence}`;
  }
}

function messageHasToolCalls(message: Record<string, unknown>): boolean {
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return true;
  if (!Array.isArray(message.content)) return false;
  return message.content.some((block) => {
    const entry = object(block) ?? {};
    return entry.type === 'tool_use' && typeof entry.id === 'string' && entry.id.length > 0;
  });
}

function isToolResultOnlyMessage(message: Record<string, unknown>): boolean {
  const role = String(message.role ?? 'assistant');
  if (role === 'tool') return true;
  return (
    role === 'user' &&
    Array.isArray(message.content) &&
    message.content.length > 0 &&
    message.content.every((block) => object(block)?.type === 'tool_result')
  );
}

function insertOpsAfterIndex(
  index: number,
  messages: readonly Record<string, unknown>[],
  edit?: ContextEditRenderHooks,
): InsertAfterOp[] {
  if (!edit) return [];
  const opsByKey = new Map<string, InsertAfterOp[]>();
  for (const op of edit.draftOps) {
    if (op.op !== 'insert_after' || op.anchor.kind === 'tail') continue;
    const key = editAnchorKey(op.anchor);
    const list = opsByKey.get(key) ?? [];
    list.push(op);
    opsByKey.set(key, list);
  }
  const ops: InsertAfterOp[] = [];
  const seen = new Set<string>();
  const collect = (messageIndex: number) => {
    const item = edit.itemsByIndex.get(messageIndex);
    const anchor = item?.anchor;
    if (!anchor || anchor.kind === 'system') return;
    const keys = [editAnchorKey(anchor)];
    const message = messages[messageIndex] ?? {};
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        const entry = object(block) ?? {};
        if (
          entry.type !== 'tool_result' ||
          typeof entry.tool_use_id !== 'string' ||
          !entry.tool_use_id
        )
          continue;
        const key = `tool_result:${entry.tool_use_id}`;
        if (!keys.includes(key)) keys.push(key);
      }
    }
    for (const key of keys) {
      for (const op of opsByKey.get(key) ?? []) {
        if (seen.has(op.id)) continue;
        seen.add(op.id);
        ops.push(op);
      }
    }
  };
  const current = messages[index] ?? {};
  const next = messages[index + 1] ?? {};
  if (isToolResultOnlyMessage(current)) {
    if (!isToolResultOnlyMessage(next)) {
      let start = index;
      while (start > 0 && isToolResultOnlyMessage(messages[start - 1] ?? {})) start--;
      if (start > 0 && messageHasToolCalls(messages[start - 1] ?? {})) start--;
      for (let i = start; i <= index; i++) collect(i);
    }
  } else if (!messageHasToolCalls(current) || !isToolResultOnlyMessage(next)) {
    collect(index);
  }
  return ops;
}

function makeInsertCard(ins: InsertAfterOp, tail: boolean): HTMLElement {
  const card = node('article', undefined, 'message message-edit-inserted');
  card.dataset.role = ins.role;
  const verbZh = tail ? '追加' : '插入';
  const verbEn = tail ? 'Append' : 'Insert';
  const h = node('h3', t(`+ ${verbZh}  ${ins.role} 备忘`, `+ ${verbEn}  ${ins.role} note`));
  h.append(node('span', t('新增消息', 'Added'), 'editor-status-badge is-ok'));
  card.append(h, node('pre', ins.text, 'message-edit-effective-text'));
  return card;
}

function appendInsertCardsAfter(
  body: HTMLElement,
  index: number,
  messages: readonly Record<string, unknown>[],
  edit?: ContextEditRenderHooks,
): void {
  for (const ins of insertOpsAfterIndex(index, messages, edit))
    body.append(makeInsertCard(ins, false));
}

// The leading instructions fold as one unit, like the tool definitions: pi folds every plugin section
// (skills, mcp, memory, project instructions) into the leading system/developer text, so the whole
// prefix is one block on the page.
export function instructionsBlock(
  messages: Record<string, unknown>[],
  calls: Map<string, string>,
  lastUser: number,
  tokens?: number,
  diff?: ContextDiffIndex,
  deleted: { index: number; change: RequestTextChange }[] = [],
  edit?: ContextEditRenderHooks,
): HTMLDetailsElement {
  const chars = messages.reduce((total, message) => total + messageChars(message), 0);
  const hasEdit =
    deleted.length > 0 || messages.some((_, index) => diff?.editedMessages.has(index));
  const tags: HTMLElement[] = hasEdit
    ? [node('span', t('前文差异', 'Prior Diff'), 'diff-tag diff-tag-edit')]
    : [];
  const indexes = messages.map((_, idx) => idx);
  const groupEdit = buildGroupEditState(indexes, edit);
  if (groupEdit.tag) tags.push(groupEdit.tag);
  if (groupEdit.undoBtn) tags.push(groupEdit.undoBtn);
  const box = groupBlock(
    'block-instructions',
    'badge-system',
    t('系统指令', 'System Prompt'),
    t(
      `${messages.length} 条消息 · ${chars} 字符`,
      `${messages.length} ${messages.length === 1 ? 'message' : 'messages'} · ${chars} chars`,
    ),
    false,
    (body) => {
      messages.forEach((message, index) => {
        const st = edit?.itemsByIndex.get(index)?.status;
        if (!(edit?.previewOnly && (st === 'deleted' || st === 'paired-deleted'))) {
          body.append(
            renderMessage(
              message,
              index,
              calls,
              index === lastUser,
              false,
              diff,
              false,
              false,
              edit,
            ),
          );
        }
        appendInsertCardsAfter(body, index, messages, edit);
      });
      for (const item of deleted) {
        body.append(deletedMessageCard(item.change, item.index, calls));
      }
    },
    tokens,
    (key) =>
      messages.some((_, index) => String(index) === key) ||
      deleted.some((item) => `del:${item.index}` === key),
    tags,
  );
  if (edit?.active && !groupEdit.allDeleted && groupEdit.units.length > 0) {
    const cb = makeSelectCheckbox(
      groupEdit.units,
      t('选择整组系统指令', 'Select all system instructions'),
      edit,
      box,
    );
    box.children[0]?.prepend(cb);
  }
  if (hasEdit) addClass(box, 'diff-has-edit');
  if (groupEdit.allDeleted) addClass(box, 'group-edit-deleted');
  else if (groupEdit.tag) addClass(box, 'group-has-edit');
  return box;
}

export function userPreview(message: Record<string, unknown>): string {
  // The heading should show what the user said, not the raw JSON envelope of a segmented message.
  const parts = Array.isArray(message.content) ? message.content : [message.content];
  const raw = parts
    .map((part) => (typeof part === 'string' ? part : String(object(part)?.text ?? '')))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Same rule as the session title: drop leading paired markers some clients prepend, keep the rest.
  const stripped = raw.replace(/^(?:<[^<>]{1,120}>[^<>]*<\/[^<>]{1,120}>\s*)+/u, '').trim();
  const text = stripped || raw;
  return text.length > 40 ? `${text.slice(0, 40)}…` : text;
}

// One turn: the user's message plus everything the agent did before answering (tool calls, results,
// intermediate replies). A new turn starts at each user message, so rounds line up with the
// conversation the model actually sees. The model's reply to the newest turn belongs to that turn;
// it is marked because it is not part of this request's context yet.
export function roundBlock(
  messages: Record<string, unknown>[],
  indexes: number[],
  number: number,
  calls: Map<string, string>,
  lastUser: number,
  opened: boolean,
  reply: Record<string, unknown>[] = [],
  tokens?: number,
  diff?: ContextDiffIndex,
  deleted: { index: number; change: RequestTextChange; anchor?: number | null }[] = [],
  edit?: ContextEditRenderHooks,
): HTMLDetailsElement {
  const first = messages[indexes[0] ?? 0] ?? {};
  const chars = indexes.reduce((total, index) => total + messageChars(messages[index] ?? {}), 0);
  const images = indexes.reduce((total, index) => total + messageImages(messages[index] ?? {}), 0);
  const hasEdit = deleted.length > 0 || indexes.some((index) => diff?.editedMessages.has(index));
  const hasNew =
    reply.length > 0 ||
    indexes.some(
      (index) =>
        diff?.appendedMessages.has(index) ||
        diff?.messageAppends.has(index) ||
        (diff?.status === 'no-previous' && lastUser >= 0 && index >= lastUser),
    );
  // 图片张数单独上色，一眼能看出这一轮带了图片；没有图片时仍是纯文本。
  const counts = t(
    `${userPreview(first)} · ${indexes.length} 条消息`,
    `${userPreview(first)} · ${indexes.length} ${indexes.length === 1 ? 'message' : 'messages'}`,
  );
  const description = images
    ? [
        counts,
        node(
          'span',
          t(` · ${images} 张图片`, ` · ${images} ${images === 1 ? 'image' : 'images'}`),
          'round-images',
        ),
        t(` · ${chars} 字符`, ` · ${chars} chars`),
      ]
    : t(`${counts} · ${chars} 字符`, `${counts} · ${chars} chars`);
  const tags: HTMLElement[] = [];
  if (hasEdit) tags.push(node('span', t('前文差异', 'Prior Diff'), 'diff-tag diff-tag-edit'));
  if (hasNew) tags.push(node('span', t('最新收发', 'New'), 'diff-tag diff-tag-new'));
  const groupEdit = buildGroupEditState(indexes, edit);
  if (groupEdit.tag) tags.push(groupEdit.tag);
  if (groupEdit.undoBtn) tags.push(groupEdit.undoBtn);
  const box = groupBlock(
    'block-round',
    'badge-round',
    t(`第 ${number} 轮`, `Turn ${number}`),
    description,
    opened && !groupEdit.allDeleted,
    (body) => {
      const deletedByPos = new Map<
        number,
        { index: number; change: RequestTextChange; anchor?: number | null }[]
      >();
      const trailingDeleted: {
        index: number;
        change: RequestTextChange;
        anchor?: number | null;
      }[] = [];
      for (const item of deleted) {
        const position = item.anchor === undefined ? item.index : item.anchor;
        if (position === null) {
          trailingDeleted.push(item);
          continue;
        }
        const anchor = indexes.find((idx) => idx >= position);
        if (anchor === undefined) trailingDeleted.push(item);
        else {
          const list = deletedByPos.get(anchor) ?? [];
          list.push(item);
          deletedByPos.set(anchor, list);
        }
      }
      for (const index of indexes) {
        const st = edit?.itemsByIndex.get(index)?.status;
        if (!(edit?.previewOnly && (st === 'deleted' || st === 'paired-deleted'))) {
          for (const item of deletedByPos.get(index) ?? []) {
            body.append(deletedMessageCard(item.change, item.index, calls));
          }
          const initialNew = diff?.status === 'no-previous' && lastUser >= 0 && index >= lastUser;
          body.append(
            renderMessage(
              messages[index] ?? {},
              index,
              calls,
              index === lastUser || Boolean(diff?.appendedMessages.has(index)),
              false,
              diff,
              false,
              initialNew,
              edit,
            ),
          );
        }
        appendInsertCardsAfter(body, index, messages, edit);
      }
      for (const item of trailingDeleted) {
        body.append(deletedMessageCard(item.change, item.index, calls));
      }
      if (!reply.length) return;
      body.append(
        node(
          'div',
          t(
            `本次响应 · ${reply.length} 条消息（下一次请求才进入上下文）`,
            `Response · ${reply.length} ${reply.length === 1 ? 'message' : 'messages'} (enters context on next request)`,
          ),
          'turn-response',
        ),
      );
      reply.forEach((message, position) => {
        body.append(
          renderMessage(message, messages.length + position, calls, true, false, diff, true),
        );
      });
    },
    tokens,
    (key) =>
      indexes.some((index) => String(index) === key) ||
      deleted.some((item) => `del:${item.index}` === key) ||
      reply.some((_, position) => String(messages.length + position) === key),
    tags,
  );
  if (edit?.active && !groupEdit.allDeleted && groupEdit.units.length > 0) {
    const cb = makeSelectCheckbox(
      groupEdit.units,
      t(`选择第 ${number} 轮全部消息`, `Select all messages in Turn ${number}`),
      edit,
      box,
    );
    box.children[0]?.prepend(cb);
  }
  if (hasEdit) addClass(box, 'diff-has-edit');
  if (hasNew) addClass(box, 'diff-has-new');
  if (groupEdit.allDeleted) addClass(box, 'group-edit-deleted');
  else if (groupEdit.tag) addClass(box, 'group-has-edit');
  return box;
}

// pi 原始请求（bili 改写前）只在展开时去取：它能直接说明模型到底收到了什么。
export function piOriginalRequestBlock(key: string): HTMLDetailsElement {
  const box = node('details', undefined, 'content-block');
  box.append(
    node('summary', t('pi 原始请求（bili 改写前）', 'Original pi Request (before bili rewrite)')),
  );
  const body = node('div', undefined, 'block-body');
  let loaded = false;
  box.addEventListener('toggle', async () => {
    if (!box.open || loaded) return;
    loaded = true;
    body.replaceChildren(node('p', t('读取中…', 'Loading…'), 'muted'));
    try {
      body.replaceChildren(
        dump(
          t('请求体', 'Request Body'),
          await api<unknown>(`/api/pi/payload/${encodeURIComponent(key)}`),
          false,
        ),
      );
    } catch (error) {
      loaded = false;
      body.replaceChildren(
        node(
          'p',
          t(
            `原始请求读取失败：${String(error)}`,
            `Failed to load original request: ${String(error)}`,
          ),
          'note',
        ),
      );
    }
  });
  box.append(body);
  return box;
}

function mergePreservedRemovedBlocks(
  originalValue: unknown,
  effectiveValue: unknown,
  editItem: ContextEditPreviewItem,
): unknown {
  const deletedCalls = new Set(editItem.deletedCallIds ?? []);
  const needText = Boolean(editItem.textCleared);
  const needThinking = Boolean(editItem.reasoningStripped);
  const needCalls = deletedCalls.size > 0;
  if (!needText && !needThinking && !needCalls) return effectiveValue;
  if (typeof originalValue === 'string') {
    if (
      needText &&
      (effectiveValue === '' || (Array.isArray(effectiveValue) && effectiveValue.length === 0))
    ) {
      return originalValue;
    }
    return effectiveValue;
  }
  if (!Array.isArray(originalValue)) return effectiveValue;
  const effArray = Array.isArray(effectiveValue)
    ? effectiveValue
    : effectiveValue === '' || effectiveValue === null || effectiveValue === undefined
      ? []
      : [effectiveValue];
  const isTextBlock = (block: unknown): boolean => {
    if (typeof block === 'string') return block.length > 0;
    const obj = object(block);
    const type = obj?.type;
    return type === 'text' || type === 'output_text' || type === 'input_text';
  };
  const isThinkingBlock = (block: unknown): boolean => {
    const type = object(block)?.type;
    return type === 'thinking' || type === 'redacted_thinking';
  };
  const deletedCallIdOf = (block: unknown): string | undefined => {
    const obj = object(block);
    if (obj?.type !== 'tool_use' || typeof obj.id !== 'string' || !deletedCalls.has(obj.id)) {
      return undefined;
    }
    return obj.id;
  };
  const effHasText = effArray.some((block) => isTextBlock(block));
  const effHasThinking = effArray.some((block) => isThinkingBlock(block));
  const effCallIds = new Set<string>();
  for (const block of effArray) {
    const obj = object(block);
    if (obj?.type === 'tool_use' && typeof obj.id === 'string') effCallIds.add(obj.id);
  }
  const merged: unknown[] = [];
  let effIndex = 0;
  for (const orig of originalValue) {
    const restoreThinking = needThinking && !effHasThinking && isThinkingBlock(orig);
    const restoreText = needText && !effHasText && isTextBlock(orig);
    const removedCallId = needCalls ? deletedCallIdOf(orig) : undefined;
    const restoreCall = Boolean(removedCallId && !effCallIds.has(removedCallId));
    if (restoreThinking || restoreText || restoreCall) {
      merged.push(orig);
    } else if (effIndex < effArray.length) {
      merged.push(effArray[effIndex++]);
    }
  }
  while (effIndex < effArray.length) merged.push(effArray[effIndex++]);
  return merged;
}

export function renderMessage(
  message: Record<string, unknown>,
  index: number,
  calls: Map<string, string>,
  expanded = false,
  excluded = false,
  diff?: ContextDiffIndex,
  isReply = false,
  initialNew = false,
  edit?: ContextEditRenderHooks,
): HTMLElement {
  const role = String(message.role ?? 'unknown');
  // Raw role names only: pi sends OpenAI-style roles, and a developer message is shown as system.
  const shown = role === 'developer' ? 'system' : role;
  const item = node('article', undefined, 'message');
  item.dataset.role = role;
  item.dataset.messageIndex = String(index);
  const hasEdit = !isReply && Boolean(diff?.editedMessages.has(index));
  const isAppended = !isReply && Boolean(diff?.appendedMessages.has(index));
  const hasAppend = !isReply && Boolean(diff?.messageAppends.has(index));
  const isNew = isReply || isAppended || hasAppend || initialNew;
  if (hasEdit) addClass(item, 'message-diff-edit');
  if (isNew) addClass(item, 'message-diff-new');
  const result = role === 'tool' || role === 'function';
  const toolName = message.name ?? calls.get(String(message.tool_call_id));
  const tool = typeof toolName === 'string' ? toolName : t('未知工具', 'Unknown tool');
  const association = result ? tool : '';
  const heading = node(
    'h3',
    `${String(index + 1).padStart(2, '0')}  ${shown}${association ? ` ${association}` : ''}`,
  );
  const base = `messages[${index}]`;
  const messageEdits = !isReply ? (diff?.messageEdits.get(index) ?? []) : [];
  const insertedEarlier = messageEdits.some(
    (c) => c.path === base && c.before === undefined && c.after !== undefined,
  );
  if (hasEdit)
    heading.append(
      node(
        'span',
        insertedEarlier ? t('前文新增', 'Inserted Earlier') : t('前文差异', 'Prior Diff'),
        'diff-tag diff-tag-edit',
      ),
    );
  if (isReply) heading.append(node('span', t('本次回复', 'Reply'), 'diff-tag diff-tag-new'));
  else if (isAppended) heading.append(node('span', t('本次新增', 'New'), 'diff-tag diff-tag-new'));
  else if (hasAppend)
    heading.append(node('span', t('末尾追加', 'Appended'), 'diff-tag diff-tag-new'));
  else if (initialNew)
    heading.append(node('span', t('本次发送', 'Sent Now'), 'diff-tag diff-tag-new'));
  item.append(heading);
  const bodyNodes: HTMLElement[] = [];
  const claimed = new Set<RequestTextChange>();
  let inlineEditSource: unknown;
  // 请求里这条消息没带思考，但 pi 侧有：按原位置补显示，和普通思考块一样，
  // token 与占比用服务端为这段思考单独估的值（它不在请求的 units 里）。
  const dropped = excluded ? undefined : tokenState.droppedThinking[String(index)];
  const droppedTokens = excluded ? undefined : tokenState.backfilledTokens[index];
  // 这一段没进请求，占比是「按实测输入估算」的对照值：悬停时说清，免得块加起来超过 100% 让人困惑。
  if (dropped)
    bodyNodes.push(
      block(
        'thinking',
        dropped,
        '',
        dropped,
        expanded,
        droppedTokens === undefined
          ? undefined
          : Math.round(droppedTokens * tokenState.profile.messages),
        undefined,
        t(
          '这段思考没随本次请求发送；占比按估算对照，模型并没收到',
          'This thinking was not sent with this request; share is shown for reference only and was not seen by the model',
        ),
      ),
    );
  if (!excluded && role === 'user' && tokenState.inferredUserTokens?.index === index) {
    bodyNodes.push(
      node(
        'p',
        t(
          `基于相邻请求差值反推 ≈${formatTokens(tokenState.inferredUserTokens.tokens)} token`,
          `Inferred from adjacent request delta ≈${formatTokens(tokenState.inferredUserTokens.tokens)} tokens`,
        ),
        'muted',
      ),
    );
  }
  const editItem = !isReply ? edit?.itemsByIndex.get(index) : undefined;
  const canEditBlocks =
    Boolean(edit?.active) &&
    Boolean(editItem) &&
    editItem?.status !== 'deleted' &&
    editItem?.status !== 'paired-deleted' &&
    !editItem?.textCleared;
  const add = (
    kind: string,
    value: unknown,
    description = '',
    rawValue: unknown = value,
    path?: string,
    sectionRange?: { start: number; end: number },
    partIndex?: number,
    partText?: string,
  ) => {
    let inlineEdit: InlineEditConfig | undefined;
    const editSource = inlineEditSource;
    const hintFromContent = (nextContent: unknown): string => {
      if (!edit?.estimateInlineCacheHint) return '';
      const nextVisible = extractVisibleContentText(nextContent);
      return nextVisible.length > 0 ? (edit.estimateInlineCacheHint(index, nextVisible) ?? '') : '';
    };
    if (canEditBlocks && edit && editItem && typeof value === 'string') {
      if (['system', 'memory', 'skills', 'mcp', 'plugin'].includes(kind)) {
        const partEdited =
          partIndex === undefined ||
          edit.draftOps.some(
            (op) =>
              op.op === 'replace_text' &&
              (op.partIndex === partIndex || (partIndex === 0 && op.partIndex === undefined)) &&
              editAnchorKey(op.anchor) === editAnchorKey(editItem.anchor),
          );
        const canRevertPart =
          editItem.status === 'modified' && editItem.source !== 'preset' && partEdited;
        if (partIndex !== undefined) {
          const fullPart = partText ?? value;
          const updatePart = (start: number, end: number, nextText: string) =>
            fullPart.slice(0, start) + nextText + fullPart.slice(end);
          inlineEdit = {
            canRevert: canRevertPart,
            onEditingChange: edit.setInlineEditing,
            onSave: (nextText) =>
              edit.onAction({
                kind: 'replace_text',
                messageIndex: index,
                text: updatePart(
                  sectionRange?.start ?? 0,
                  sectionRange?.end ?? fullPart.length,
                  nextText,
                ),
                partIndex,
              }),
            onRevert: () => edit.onAction({ kind: 'revert_text', messageIndex: index, partIndex }),
            ...(edit.estimateInlineCacheHint
              ? {
                  estimateCacheHint: (nextText: string) =>
                    hintFromContent(
                      replaceVisibleSystemContent(
                        editSource,
                        updatePart(
                          sectionRange?.start ?? 0,
                          sectionRange?.end ?? fullPart.length,
                          nextText,
                        ),
                        partIndex,
                      ),
                    ),
                }
              : {}),
            ...(kind === 'skills'
              ? {
                  onSaveSkillSlice: (sliceStart: number, sliceEnd: number, nextSkill: string) =>
                    edit.onAction({
                      kind: 'replace_text',
                      messageIndex: index,
                      text: updatePart(
                        (sectionRange?.start ?? 0) + sliceStart,
                        (sectionRange?.start ?? 0) + sliceEnd,
                        nextSkill,
                      ),
                      partIndex,
                    }),
                  ...(edit.estimateInlineCacheHint
                    ? {
                        estimateSkillCacheHint: (
                          sliceStart: number,
                          sliceEnd: number,
                          nextSkill: string,
                        ) =>
                          hintFromContent(
                            replaceVisibleSystemContent(
                              editSource,
                              updatePart(
                                (sectionRange?.start ?? 0) + sliceStart,
                                (sectionRange?.start ?? 0) + sliceEnd,
                                nextSkill,
                              ),
                              partIndex,
                            ),
                          ),
                      }
                    : {}),
                }
              : {}),
          };
        } else if (sectionRange) {
          const { start, end } = sectionRange;
          const hintForRange = (rangeStart: number, rangeEnd: number, nextText: string): string => {
            const baseText =
              editItem.status === 'modified' ? editItem.effectiveText : editItem.originalText;
            const s = Math.max(0, Math.min(rangeStart, baseText.length));
            const e = Math.max(s, Math.min(rangeEnd, baseText.length));
            const nextFullText = baseText.slice(0, s) + nextText + baseText.slice(e);
            if (!nextFullText.trim()) return '';
            return hintFromContent(replaceVisibleSystemContent(editSource, nextFullText));
          };
          inlineEdit = {
            canRevert: canRevertPart,
            onEditingChange: edit.setInlineEditing,
            onSave: (nextText) =>
              edit.onAction({
                kind: 'replace_section',
                messageIndex: index,
                start,
                end,
                text: nextText,
              }),
            onRevert: () => edit.onAction({ kind: 'revert_message', messageIndex: index }),
            ...(edit.estimateInlineCacheHint
              ? {
                  estimateCacheHint: (nextText: string) => hintForRange(start, end, nextText),
                }
              : {}),
            ...(kind === 'skills'
              ? {
                  onSaveSkillSlice: (sliceStart: number, sliceEnd: number, nextSkill: string) =>
                    edit.onAction({
                      kind: 'replace_section',
                      messageIndex: index,
                      start: start + sliceStart,
                      end: start + sliceEnd,
                      text: nextSkill,
                    }),
                  ...(edit.estimateInlineCacheHint
                    ? {
                        estimateSkillCacheHint: (
                          sliceStart: number,
                          sliceEnd: number,
                          nextSkill: string,
                        ) => hintForRange(start + sliceStart, start + sliceEnd, nextSkill),
                      }
                    : {}),
                }
              : {}),
          };
        } else {
          inlineEdit = {
            canRevert: canRevertPart,
            onEditingChange: edit.setInlineEditing,
            onSave: (nextText) =>
              edit.onAction({
                kind: 'replace_text',
                messageIndex: index,
                text: nextText,
                ...(partIndex !== undefined ? { partIndex } : {}),
              }),
            onRevert: () =>
              edit.onAction(
                partIndex !== undefined
                  ? { kind: 'revert_text', messageIndex: index, partIndex }
                  : { kind: 'revert_message', messageIndex: index },
              ),
            ...(edit.estimateInlineCacheHint
              ? {
                  estimateCacheHint: (nextText: string) =>
                    hintFromContent(replaceVisibleSystemContent(editSource, nextText)),
                }
              : {}),
          };
        }
      } else if (kind === 'text' || kind === 'result') {
        inlineEdit = {
          ...(mergedContentText !== undefined ? { initialText: mergedContentText } : {}),
          canRevert: editItem.status === 'modified' && editItem.source !== 'preset',
          onEditingChange: edit.setInlineEditing,
          onSave: (nextText) =>
            edit.onAction({ kind: 'replace_text', messageIndex: index, text: nextText }),
          onRevert: () => edit.onAction({ kind: 'revert_text', messageIndex: index }),
          ...(edit.estimateInlineCacheHint
            ? {
                estimateCacheHint: (nextText: string) =>
                  hintFromContent(replaceVisibleContentText(editSource, nextText)),
              }
            : {}),
        };
      }
    }
    const built = block(
      kind,
      value,
      description,
      rawValue,
      expanded,
      excluded ? undefined : unitTokens(path),
      excluded ? undefined : path,
      undefined,
      !isReply && diff ? matchingPathChanges(diff, path, sectionRange, claimed) : undefined,
      inlineEdit,
    );
    built.dataset.blockKind = kind;
    if (kind === 'call') {
      const cid = object(rawValue)?.id;
      if (typeof cid === 'string' && cid) built.dataset.callId = cid;
    }
    if (sectionRange) {
      built.dataset.sectionStart = String(sectionRange.start);
      built.dataset.sectionEnd = String(sectionRange.end);
    }
    bodyNodes.push(built);
  };
  const addReasoning = (value: unknown, description: string, path: string | undefined) => {
    if (value == null || value === '') return;
    if (Array.isArray(value)) {
      value.forEach((part, idx) => {
        addReasoning(part, description, path === undefined ? undefined : `${path}[${idx}]`);
      });
      return;
    }
    const part = object(value);
    const signature =
      part?.type === 'reasoning.signature' ? part.signature : part?.thinkingSignature;
    const opaque =
      part?.type === 'reasoning.encrypted' ||
      part?.type === 'redacted_thinking' ||
      part?.redacted === true ||
      (typeof part?.encrypted_content === 'string' && part.encrypted_content.length > 0) ||
      (typeof signature === 'string' &&
        signature.length > 0 &&
        !['reasoning', 'reasoning_content', 'reasoning_text'].includes(signature));
    add(
      'thinking',
      readableReasoning(value) || t('未提供可读思考文本。', 'No readable thinking text provided.'),
      opaque
        ? t(
            '加密推理状态或签名 · token 未知；数字仅为可读部分估算',
            'Encrypted reasoning state or signature · tokens unknown; count estimates readable text only',
          )
        : description,
      value,
      path,
    );
  };
  function content(value: unknown, envelope?: unknown, path?: string, partIndex?: number) {
    if (Array.isArray(value)) {
      value.forEach((part, position) => {
        content(part, undefined, path === undefined ? undefined : `${path}[${position}]`, position);
      });
      return;
    }
    if (typeof value === 'string') {
      // Empty placeholders carry no text; whitespace is retained because it can consume tokens.
      if (!value.length) return;
      if (role === 'system' || role === 'developer') {
        // A structured part is one source object, even when its text contains section markers.
        if (envelope !== undefined) {
          add('system', value, '', undefined, path, undefined, partIndex);
          return;
        }
        // Explicit section delimiters only. Untagged plugin additions cannot be attributed.
        const markers =
          /<(skills|available_skills|project_context|project_instructions|mcp|mcp_servers|mcp_instructions|plugin|plugins|plugin_message|plugin_reference)(?:\s+[^<>]*?)?>[\s\S]*?<\/\1>/g;
        let offset = 0;
        let section = 0;
        let addedCount = 0;
        const sectionPath = () =>
          path === undefined ? undefined : `${path}.sections[${section++}]`;
        for (const match of value.matchAll(markers)) {
          if (match.index > offset) {
            const between = value.slice(offset, match.index);
            if (between.trim().length > 0) {
              add(
                'system',
                between,
                '',
                undefined,
                sectionPath(),
                { start: offset, end: match.index },
                partIndex,
                value,
              );
              addedCount++;
            }
          }
          const tag = match[1] ?? '';
          const kind = ['skills', 'available_skills'].includes(tag)
            ? 'skills'
            : tag.startsWith('mcp')
              ? 'mcp'
              : tag.startsWith('plugin')
                ? 'plugin'
                : 'memory';
          add(
            kind,
            match[0],
            tag,
            undefined,
            sectionPath(),
            { start: match.index, end: match.index + match[0].length },
            partIndex,
            value,
          );
          addedCount++;
          offset = match.index + match[0].length;
        }
        if (offset < value.length) {
          const tail = value.slice(offset);
          if (tail.trim().length > 0) {
            add(
              'system',
              tail,
              '',
              undefined,
              sectionPath(),
              { start: offset, end: value.length },
              partIndex,
              value,
            );
            addedCount++;
          }
        }
        if (addedCount === 0)
          add(
            'system',
            value,
            '',
            undefined,
            sectionPath(),
            { start: 0, end: value.length },
            partIndex,
            value,
          );
      } else add(result ? 'result' : 'text', value, association, undefined, path);
      return;
    }
    const part = object(value);
    const type = String(part?.type ?? 'unknown');
    if (type === 'text' && typeof part?.text === 'string') {
      content(part.text, part, path, partIndex);
    } else {
      if (['thinking', 'reasoning', 'redacted_thinking'].includes(type)) {
        addReasoning(value, type, path);
        return;
      }
      const kind = ['tool_call', 'toolCall', 'tool_use'].includes(type)
        ? 'call'
        : ['tool_result'].includes(type)
          ? 'result'
          : ['image', 'image_url', 'input_image'].includes(type)
            ? 'image'
            : type === 'tool_addition' || type === 'tool_removal'
              ? 'tool-change'
              : 'unknown';
      const toolChangeName =
        typeof part?.name === 'string'
          ? part.name
          : typeof part?.tool_name === 'string'
            ? part.tool_name
            : typeof part?.toolName === 'string'
              ? part.toolName
              : '';
      const imageSource = kind === 'image' ? object(part?.source) : undefined;
      const imageFileId =
        imageSource?.type === 'file' && typeof imageSource.file_id === 'string'
          ? imageSource.file_id
          : '';
      // 非文本分段也带上路径，分块 token 才能落到思考、工具调用、图片这些子块上。
      const description =
        kind === 'call'
          ? callDescription(value)
          : kind === 'tool-change'
            ? `${type === 'tool_removal' ? '-' : '+'} ${toolChangeName || type}`
            : kind === 'image' && imageFileId
              ? `file: ${imageFileId}`
              : kind === 'image' && path && tokenState.unknownImages.includes(path)
                ? t('图片 token 未知', 'Image tokens unknown')
                : type;
      add(kind, value, description, value, path);
    }
  }
  // Reasoning is generated before the visible answer, and JSON members carry no order of their own,
  // so show it first even when an upstream serialized `content` ahead of `reasoning_content`.
  const reasoning = [
    'reasoning',
    'reasoning_content',
    'reasoning_text',
    'thinking',
    'reasoning_details',
  ];
  const duplicateReplyReasoningKeys = new Set<string>();
  if (isReply) {
    const seenReasoning = new Set<string>();
    for (const key of ['reasoning_content', 'reasoning', 'reasoning_text']) {
      const value = message[key];
      if (typeof value !== 'string' || !value) continue;
      if (seenReasoning.has(value)) duplicateReplyReasoningKeys.add(key);
      else seenReasoning.add(value);
    }
  }
  let mergedContentText: string | undefined;
  const rank = (key: string) =>
    reasoning.includes(key)
      ? 0
      : key === 'content'
        ? 1
        : key === 'tool_calls' || key === 'function_call'
          ? 2
          : 3;
  for (const [key, value] of Object.entries(message).sort(([a], [b]) => rank(a) - rank(b))) {
    if (key === 'role' || value === undefined) continue;
    if (duplicateReplyReasoningKeys.has(key)) continue;
    // The heading already shows which call a result answers.
    if (result && (key === 'tool_call_id' || key === 'name')) continue;
    if (key === 'content') {
      const changedText = editedText(editItem, edit);
      const storedEffectiveContent =
        editItem?.effectiveContent !== undefined &&
        (editItem.status === 'modified' || editItem.status === 'placeholder')
          ? editItem.effectiveContent
          : editItem?.status === 'modified' && !editItem.textCleared
            ? replaceMessageContentText(value, changedText, editItem.anchor.kind === 'tool_result')
            : value;
      const effectiveContent =
        editItem?.effectiveContent !== undefined &&
        (editItem.status === 'modified' || editItem.status === 'placeholder') &&
        !edit?.previewOnly
          ? mergePreservedRemovedBlocks(value, storedEffectiveContent, editItem)
          : storedEffectiveContent;
      const segments = textSegmentsOfContent(effectiveContent);
      mergedContentText = segments.length > 1 ? segments.join('\n') : undefined;
      inlineEditSource = storedEffectiveContent;
      if (effectiveContent !== null) content(effectiveContent, undefined, `${base}.content`);
    } else if (key === 'output') {
      const effectiveOutput =
        editItem?.status === 'modified' && !editItem.textCleared
          ? editedText(editItem, edit)
          : value;
      const segments = textSegmentsOfContent(effectiveOutput);
      mergedContentText = segments.length > 1 ? segments.join('\n') : undefined;
      inlineEditSource = effectiveOutput;
      add('result', effectiveOutput, association, effectiveOutput, `${base}.${key}`);
    } else if (
      [
        'reasoning',
        'reasoning_content',
        'reasoning_text',
        'thinking',
        'reasoning_details',
      ].includes(key)
    ) {
      addReasoning(value, key, `${base}.${key}`);
    } else if (key === 'tool_calls' && Array.isArray(value)) {
      for (const [position, call] of value.entries()) {
        add('call', call, callDescription(call), call, `${base}.tool_calls[${position}]`);
        const data = object(call);
        const name = object(data?.function)?.name ?? data?.name;
        if (typeof data?.id === 'string' && typeof name === 'string') calls.set(data.id, name);
      }
    } else if (key === 'function_call') {
      add('call', value, callDescription(value), value, `${base}.function_call`);
    } else {
      add('unknown', value, key);
    }
  }
  const unclaimed = messageEdits.filter((change) => !claimed.has(change));
  if (unclaimed.length > 0) {
    item.append(renderUnclaimedMessageDiff(unclaimed, base));
  }
  if (edit && !isReply) {
    applyMessageEditUI(item, heading, bodyNodes, index, edit);
  } else {
    for (const child of bodyNodes) item.append(child);
  }
  return item;
}

export function scrollToContextTarget(target: HTMLElement, left: number, top: number): void {
  contextJumpState.history = { left, top, generation: appendState.generation, key: 'ArrowLeft' };
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

export async function jumpToTokenPath(path: string): Promise<void> {
  const left = window.scrollX;
  const top = window.scrollY;
  contextEnv.ensureConversationMode();
  const generation = appendState.generation;
  const index = /^messages\[(\d+)\]/.exec(path)?.[1];
  const content = el('content');
  while (generation === appendState.generation) {
    revealGroups(index);
    const deletedDetails = new Set<HTMLElement>();
    for (const card of collectElements(content, (item) =>
      item.className.split(' ').includes('message-diff-deleted'),
    )) {
      for (const detail of collectElements(
        card,
        (item) => item.tagName.toLowerCase() === 'details',
      ))
        deletedDetails.add(detail);
    }
    const details = Array.from(content.querySelectorAll<HTMLElement>('details')).filter(
      (item) => !deletedDetails.has(item),
    );
    let target = details.find((item) => item.dataset.tokenPath === path);
    if (!target && index !== undefined) {
      const message = Array.from(content.querySelectorAll<HTMLElement>('.message')).find(
        (item) => item.dataset.messageIndex === index,
      );
      if (message) {
        const candidates = Array.from(message.querySelectorAll<HTMLElement>('details'));
        target =
          candidates.find((item) => {
            const candidate = item.dataset.tokenPath;
            return (
              candidate !== undefined &&
              (path.startsWith(`${candidate}.`) ||
                path.startsWith(`${candidate}[`) ||
                candidate.startsWith(`${path}.`) ||
                candidate.startsWith(`${path}[`))
            );
          }) ?? message;
      }
    }
    if (target) {
      if (target.parentElement) {
        let ancestor: HTMLElement | null = target;
        while (ancestor && ancestor !== content) {
          if (ancestor.tagName.toLowerCase() === 'details')
            (ancestor as HTMLDetailsElement).open = true;
          ancestor = ancestor.parentElement;
        }
      } else {
        for (const parent of details) {
          if (
            parent === target ||
            Array.from(parent.querySelectorAll<HTMLElement>('details')).includes(target)
          )
            (parent as HTMLDetailsElement).open = true;
        }
      }
      target.classList.remove('chart-jump-highlight');
      void target.offsetWidth;
      target.classList.add('chart-jump-highlight');
      scrollToContextTarget(target, left, top);
      return;
    }
    if (appendState.appendingGeneration !== generation) break;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  if (generation === appendState.generation)
    setMetaText(
      t(
        '无法在当前上下文中定位该内容，可能已被移除或修改。',
        'Could not locate this item in the current context; it may have been removed or modified.',
      ),
    );
}

let lastDiffJumpFocus: HTMLElement | undefined;

export function clearDiffJumpFocus(): void {
  lastDiffJumpFocus = undefined;
}

export function highlightJumpFocus(target: HTMLElement): void {
  if (lastDiffJumpFocus) removeClass(lastDiffJumpFocus, 'diff-jump-focus');
  addClass(target, 'diff-jump-focus');
  lastDiffJumpFocus = target;
  target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
}

let diffJumpSequence = 0;

export async function jumpToDiffTarget(
  target: DiffJumpTarget,
  modeKind: 'new' | 'edit',
): Promise<void> {
  const jumpId = ++diffJumpSequence;
  const generation = appendState.generation;
  const content = el('content');
  if (target.kind === 'tools' || target.kind === 'tool') {
    const toolsBox = findElement(content, (item) =>
      item.className.split(' ').includes('block-tools'),
    ) as HTMLDetailsElement | undefined;
    if (!toolsBox) return;
    toolsBox.open = true;
    if (target.kind === 'tools') {
      highlightJumpFocus(toolsBox);
      return;
    }
    const toolPath = `tools[${target.toolIndex}]`;
    const toolItem = findElement(toolsBox, (item) => item.dataset.tokenPath === toolPath) as
      | HTMLDetailsElement
      | undefined;
    if (!toolItem) {
      highlightJumpFocus(toolsBox);
      return;
    }
    toolItem.open = true;
    blockPopulate.get(toolItem)?.();
    const mark = findElement(toolItem, (item) => {
      const cls = item.className.split(' ');
      return cls.includes('context-diff-edit') || cls.includes('context-diff-del');
    });
    highlightJumpFocus(mark ?? toolItem);
    return;
  }
  const locateCard = () => {
    if (target.groupKey !== undefined) revealGroups(target.groupKey);
    return target.kind === 'deleted'
      ? findElement(content, (item) => item.dataset.deletedIndex === String(target.deletedIndex))
      : findElement(content, (item) => item.dataset.messageIndex === String(target.messageIndex));
  };
  let card = locateCard();
  while (!card && appendState.appendingGeneration === generation && jumpId === diffJumpSequence) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (jumpId !== diffJumpSequence || generation !== appendState.generation) return;
    card = locateCard();
  }
  if (!card) return;
  const blocks = collectElements(
    card,
    (item) =>
      item.tagName.toLowerCase() === 'details' &&
      item.className.split(' ').includes(modeKind === 'edit' ? 'diff-has-edit' : 'diff-has-new'),
  );
  for (const details of blocks) {
    (details as HTMLDetailsElement).open = true;
    blockPopulate.get(details)?.();
  }
  if (modeKind === 'new' && !blocks.length) {
    // 新增消息展开其内部第一个折叠块，方便直接看到最新文本。
    const firstBlock = findElement(
      card,
      (item) =>
        item.tagName.toLowerCase() === 'details' && item.className.includes('content-block'),
    );
    if (firstBlock) {
      (firstBlock as HTMLDetailsElement).open = true;
      blockPopulate.get(firstBlock)?.();
    }
  }
  const preferred = findElement(card, (item) => {
    const cls = item.className.split(' ');
    return modeKind === 'edit'
      ? cls.includes('context-diff-edit') || cls.includes('context-diff-del')
      : cls.includes('context-diff-append');
  });
  highlightJumpFocus(preferred ?? card);
}

let diffJumpState: {
  source: ContextDiffIndex | undefined;
  key: string;
  newCursor: number;
  editCursor: number;
} = {
  source: undefined,
  key: '',
  newCursor: -1,
  editCursor: -1,
};

const diffTargetsKey = (targets: DiffJumpTarget[]) =>
  targets.map((target) => JSON.stringify(target)).join('\n');

export function renderDiffJumpBar(
  newTargets: DiffJumpTarget[],
  editTargets: DiffJumpTarget[],
  loading: boolean,
  source?: ContextDiffIndex,
): HTMLElement {
  const bar = node('div', undefined, 'diff-jump-bar');
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', t('快速跳转到高亮区域', 'Jump to highlighted changes'));

  const key = `${diffTargetsKey(newTargets)}\n${diffTargetsKey(editTargets)}`;
  if (diffJumpState.source !== source || diffJumpState.key !== key) {
    diffJumpState = { source, key, newCursor: -1, editCursor: -1 };
  }
  const newCursor = () => diffJumpState.newCursor;
  const editCursor = () => diffJumpState.editCursor;

  const newBtn = node('button', undefined, 'diff-jump-btn diff-jump-new') as HTMLButtonElement;
  newBtn.type = 'button';
  const newLabelText = () =>
    newCursor() >= 0
      ? t(
          `最新收发 ${newCursor() + 1}/${newTargets.length}`,
          `New ${newCursor() + 1}/${newTargets.length}`,
        )
      : t(`最新收发 (${newTargets.length})`, `New (${newTargets.length})`);
  const newLabel = node('span', newLabelText(), 'diff-jump-label');
  newBtn.append(node('span', undefined, 'diff-swatch diff-swatch-new'), newLabel);
  newBtn.disabled = newTargets.length === 0;
  newBtn.title = newTargets.length
    ? t(
        '点击依次跳转到本次最新发送和收到的消息',
        'Click to cycle through messages sent and received in this request',
      )
    : t('当前请求没有可跳转的最新收发消息', 'No new sent or received messages to jump to');
  newBtn.addEventListener('click', () => {
    if (!newTargets.length) return;
    diffJumpState.newCursor = (diffJumpState.newCursor + 1) % newTargets.length;
    newLabel.textContent = t(
      `最新收发 ${diffJumpState.newCursor + 1}/${newTargets.length}`,
      `New ${diffJumpState.newCursor + 1}/${newTargets.length}`,
    );
    const target = newTargets[diffJumpState.newCursor];
    if (target) void jumpToDiffTarget(target, 'new');
  });

  const editBtn = node('button', undefined, 'diff-jump-btn diff-jump-edit') as HTMLButtonElement;
  editBtn.type = 'button';
  const editLabel = node(
    'span',
    loading
      ? t('前文差异 …', 'Prior Diff …')
      : editCursor() >= 0
        ? t(
            `前文差异 ${editCursor() + 1}/${editTargets.length}`,
            `Prior Diff ${editCursor() + 1}/${editTargets.length}`,
          )
        : t(`前文差异 (${editTargets.length})`, `Prior Diff (${editTargets.length})`),
    'diff-jump-label',
  );
  editBtn.append(node('span', undefined, 'diff-swatch diff-swatch-edit'), editLabel);
  editBtn.disabled = loading || editTargets.length === 0;
  editBtn.title = loading
    ? t('正在与上一次请求对比…', 'Comparing with previous request…')
    : editTargets.length
      ? t(
          '点击依次跳转到与上一次请求不同的前文区域',
          'Click to cycle through prior context changes compared to the previous request',
        )
      : t('前文与上一次请求无差异', 'No prior context changes compared to the previous request');
  editBtn.addEventListener('click', () => {
    if (!editTargets.length) return;
    diffJumpState.editCursor = (diffJumpState.editCursor + 1) % editTargets.length;
    editLabel.textContent = t(
      `前文差异 ${diffJumpState.editCursor + 1}/${editTargets.length}`,
      `Prior Diff ${diffJumpState.editCursor + 1}/${editTargets.length}`,
    );
    const target = editTargets[diffJumpState.editCursor];
    if (target) void jumpToDiffTarget(target, 'edit');
  });

  bar.append(newBtn, editBtn);
  return bar;
}

export function renderContext(
  content: HTMLElement,
  request: Record<string, unknown>,
  replyMessages: Record<string, unknown>[] = [],
  options: {
    title?: string;
    input?: number | undefined;
    contextTotal?: number | undefined;
    diff?: ContextDiffIndex | undefined;
    edit?: ContextEditRenderHooks | undefined;
  } = {},
): void {
  const { title = t('请求上下文', 'Request Context'), input, contextTotal, diff, edit } = options;
  const calls = new Map<string, string>();
  const received = node('section', undefined, 'message-section');
  const messages = Array.isArray(request.messages)
    ? request.messages.map((message) => object(message) ?? {})
    : [];
  const toolCount = Array.isArray(request.tools) ? request.tools.length : 0;
  const imageCount = messages.reduce(
    (count, message) =>
      count +
      (Array.isArray(message.content)
        ? message.content.filter((part: unknown) => {
            const item = object(part);
            return (
              item?.type === 'image_url' || item?.type === 'image' || item?.type === 'input_image'
            );
          }).length
        : 0),
    0,
  );
  // Show leading instructions together; later instruction messages keep their original positions.
  const instruction = (message: Record<string, unknown>) =>
    message.role === 'system' || message.role === 'developer';
  let split = 0;
  while (split < messages.length && instruction(messages[split] ?? {})) split += 1;
  // A turn starts at a user message and runs until the next one: tool calls, results and interim
  // replies all belong to that turn. Anything before the first user message stays on its own.
  const leading: number[] = [];
  const roleAt = (index: number) => messages[index]?.role;
  let cursor = split;
  while (cursor < messages.length && roleAt(cursor) !== 'user') {
    leading.push(cursor);
    cursor += 1;
  }
  const rounds: number[][] = [];
  for (; cursor < messages.length; cursor += 1) {
    const last = rounds[rounds.length - 1];
    if (roleAt(cursor) === 'user' || last === undefined) rounds.push([cursor]);
    else last.push(cursor);
  }
  // Only the newest user turn opens by default; earlier context stays collapsed.
  const lastUser = messages.reduce(
    (last, message, index) => (message.role === 'user' ? index : last),
    -1,
  );

  // 将被删除的历史消息归属到最接近的区块，方便在上下文中展示并跳转。
  // diff 中删除项的下标属于上一次请求的布局，先换算成当前消息的插入位置。
  const deletedOldIndexes = [
    ...new Set((diff?.deletedMessages ?? []).map((item) => item.index)),
  ].sort((a, b) => a - b);
  const wholeAdded = new Set<number>();
  for (const change of diff?.allChanges ?? []) {
    const match = /^messages\[(\d+)\]$/.exec(change.path);
    if (match && change.before === undefined && change.after !== undefined)
      wholeAdded.add(Number(match[1]));
  }
  const survivingCurrent: number[] = [];
  for (let index = 0; index < messages.length; index++) {
    if (!wholeAdded.has(index)) survivingCurrent.push(index);
  }
  const anchorOfDeleted = (oldIndex: number): number => {
    let removedBefore = 0;
    for (const index of deletedOldIndexes) {
      if (index >= oldIndex) break;
      removedBefore += 1;
    }
    return survivingCurrent[oldIndex - removedBefore] ?? messages.length;
  };
  const instructionsDeleted: { index: number; change: RequestTextChange }[] = [];
  const leadingDeleted: { index: number; change: RequestTextChange }[] = [];
  const roundDeleted: {
    index: number;
    change: RequestTextChange;
    anchor?: number | null;
  }[][] = rounds.map(() => []);
  const orphanDeleted: { index: number; change: RequestTextChange }[] = [];
  for (const item of diff?.deletedMessages ?? []) {
    const anchor = anchorOfDeleted(item.index);
    if (split > 0 && anchor < split) {
      instructionsDeleted.push(item);
      continue;
    }
    const leadingEnd = leading.length ? (leading[leading.length - 1] ?? split) + 1 : split;
    if (leading.length > 0 && anchor < leadingEnd) {
      leadingDeleted.push(item);
      continue;
    }
    if (rounds.length > 0) {
      let placed = false;
      for (let i = 0; i < rounds.length; i++) {
        const round = rounds[i] ?? [];
        const start = round[0];
        const end = round[round.length - 1];
        if (start === undefined || end === undefined || anchor > end) continue;
        if (anchor <= start) {
          if (i === 0) roundDeleted[0]?.push({ ...item, anchor: start });
          else roundDeleted[i - 1]?.push({ ...item, anchor: null });
        } else {
          roundDeleted[i]?.push({ ...item, anchor });
        }
        placed = true;
        break;
      }
      if (!placed) roundDeleted[rounds.length - 1]?.push({ ...item, anchor: null });
    } else {
      orphanDeleted.push(item);
    }
  }

  // 收集红/绿快速跳转目标（按页面从上到下顺序）。
  const newTargets: DiffJumpTarget[] = [];
  const editTargets: DiffJumpTarget[] = [];
  if (diff) {
    if (diff.toolsWholeChanges.length) editTargets.push({ kind: 'tools' });
    for (const toolIndex of [...diff.toolEdits.keys()].sort((a, b) => a - b)) {
      editTargets.push({ kind: 'tool', toolIndex });
    }
    for (let index = 0; index < split; index++) {
      if (diff.editedMessages.has(index)) {
        editTargets.push({ kind: 'message', messageIndex: index, groupKey: String(index) });
      }
    }
    for (const item of instructionsDeleted) {
      editTargets.push({
        kind: 'deleted',
        deletedIndex: item.index,
        groupKey: `del:${item.index}`,
      });
    }
    for (const index of leading) {
      if (diff.editedMessages.has(index))
        editTargets.push({ kind: 'message', messageIndex: index });
      if (diff.appendedMessages.has(index) || diff.messageAppends.has(index)) {
        newTargets.push({ kind: 'message', messageIndex: index });
      }
    }
    for (const item of leadingDeleted) {
      editTargets.push({ kind: 'deleted', deletedIndex: item.index });
    }
    rounds.forEach((indexes, position) => {
      const deletedHere = roundDeleted[position] ?? [];
      for (const index of indexes) {
        if (diff.editedMessages.has(index)) {
          editTargets.push({ kind: 'message', messageIndex: index, groupKey: String(index) });
        }
        const initialNew = diff.status === 'no-previous' && lastUser >= 0 && index >= lastUser;
        if (diff.appendedMessages.has(index) || diff.messageAppends.has(index) || initialNew) {
          newTargets.push({ kind: 'message', messageIndex: index, groupKey: String(index) });
        }
      }
      for (const item of deletedHere) {
        editTargets.push({
          kind: 'deleted',
          deletedIndex: item.index,
          groupKey: `del:${item.index}`,
        });
      }
      if (position === rounds.length - 1) {
        replyMessages.forEach((_, replyPos) => {
          const idx = messages.length + replyPos;
          newTargets.push({ kind: 'message', messageIndex: idx, groupKey: String(idx) });
        });
      }
    });
    for (const item of orphanDeleted) {
      editTargets.push({ kind: 'deleted', deletedIndex: item.index });
    }
    if (!rounds.length) {
      replyMessages.forEach((_, replyPos) => {
        newTargets.push({ kind: 'message', messageIndex: messages.length + replyPos });
      });
    }
  }

  received.append(
    node(
      'h2',
      t(
        `${title} · ${toolCount ? `${toolCount} 个工具 · ` : ''}${messages.length} 条消息 · ${imageCount} 张图片${
          rounds.length ? ` · ${rounds.length} 轮对话` : ''
        }`,
        `${title} · ${toolCount ? `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'} · ` : ''}${messages.length} ${messages.length === 1 ? 'message' : 'messages'} · ${imageCount} ${imageCount === 1 ? 'image' : 'images'}${
          rounds.length ? ` · ${rounds.length} ${rounds.length === 1 ? 'turn' : 'turns'}` : ''
        }`,
      ),
    ),
  );
  if (diff) {
    content.append(renderDiffJumpBar(newTargets, editTargets, diff.status === 'loading', diff));
  }
  if (request.tools !== undefined) received.append(toolsBlock(request.tools, diff));
  // The leading instruction run is one foldable block; a system message further down stays in place.
  if (split > 0) {
    const tokens = messageTokens(Array.from({ length: split }, (_, index) => index));
    received.append(
      instructionsBlock(
        messages.slice(0, split),
        calls,
        lastUser,
        tokens,
        diff,
        instructionsDeleted,
        edit,
      ),
    );
  }
  for (const index of leading) {
    const st = edit?.itemsByIndex.get(index)?.status;
    if (!(edit?.previewOnly && (st === 'deleted' || st === 'paired-deleted'))) {
      received.append(
        renderMessage(
          messages[index] ?? {},
          index,
          calls,
          index === lastUser || Boolean(diff?.appendedMessages.has(index)),
          false,
          diff,
          false,
          false,
          edit,
        ),
      );
    }
    appendInsertCardsAfter(received, index, messages, edit);
  }
  for (const item of leadingDeleted) {
    received.append(deletedMessageCard(item.change, item.index, calls));
  }
  rounds.forEach((indexes, position) => {
    if (
      edit?.previewOnly &&
      indexes.every((idx) => {
        const st = edit.itemsByIndex.get(idx)?.status;
        return st === 'deleted' || st === 'paired-deleted';
      })
    ) {
      for (const idx of indexes) appendInsertCardsAfter(received, idx, messages, edit);
      return;
    }
    const newest = position === rounds.length - 1;
    const tokens = messageTokens(indexes);
    received.append(
      roundBlock(
        messages,
        indexes,
        position + 1,
        calls,
        lastUser,
        newest,
        newest ? replyMessages : [],
        tokens,
        diff,
        roundDeleted[position] ?? [],
        edit,
      ),
    );
  });
  if (edit) {
    const tailInserts = edit.draftOps.filter(
      (op): op is InsertAfterOp => op.op === 'insert_after' && op.anchor.kind === 'tail',
    );
    for (const ins of tailInserts) received.append(makeInsertCard(ins, true));
  }
  for (const item of orphanDeleted) {
    received.append(deletedMessageCard(item.change, item.index, calls));
  }
  const remainder = contextRemainder(contextTotal, input);
  if (remainder) received.append(remainder);
  // 一轮长会话可能有几百个块：先插首屏，再按帧补齐，点击和输入不用排队等整棵 DOM。
  const generation = ++appendState.generation;
  const parts = Array.from(received.children, (item) => item as HTMLElement);
  received.replaceChildren();
  content.append(received);
  appendBatched(received, parts, generation);
  // A request without a user message has no turn to attach the reply to, so it keeps its own section.
  if (!rounds.length && replyMessages.length) {
    const reply = node('section', undefined, 'message-section');
    reply.append(
      node(
        'h2',
        t(
          `本次响应 · ${replyMessages.length} 条消息`,
          `Response · ${replyMessages.length} ${replyMessages.length === 1 ? 'message' : 'messages'}`,
        ),
      ),
    );
    for (const [index, message] of replyMessages.entries())
      reply.append(renderMessage(message, messages.length + index, calls, true, false, diff, true));
    content.append(reply);
  }
}
