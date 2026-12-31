import { collectElements, createCopyButton, el, node } from './dom.js';
import { object } from './format.js';
import { locale, t } from './i18n.js';
import type {
  BlockDiffInfo,
  ContentViewControl,
  ContentViews,
  ContextDiffIndex,
  JsonWrapState,
  RequestComparison,
  RequestTextChange,
} from './types.js';

export const contentViewControls = new WeakMap<HTMLElement, ContentViewControl>();
export const blockPopulate = new WeakMap<HTMLElement, () => void>();
// 跳转前要知道目标在哪一组：折叠组按标题里的轮次信息回答，命中后再展开并建内容。
export const groupCovers = new WeakMap<HTMLElement, (key: string) => boolean>();
export const groupPopulate = new WeakMap<HTMLElement, () => void>();
export const groupStateKeys = new WeakMap<HTMLElement, string>();

const jsonWrapStorageKey = 'loom-json-wrap';
let fallbackJsonWrap: boolean | undefined;
const jsonWrapAppliers = new WeakMap<HTMLElement, (wrapped: boolean) => void>();

export function getPreferredJsonWrap(): boolean {
  try {
    if (typeof localStorage !== 'undefined') {
      const saved = localStorage.getItem(jsonWrapStorageKey);
      if (saved === 'true') return true;
      if (saved === 'false') return false;
    }
  } catch {
    // 私密模式等环境可能禁止读取 localStorage，退回内存偏好。
  }
  return fallbackJsonWrap ?? false;
}

export function setPreferredJsonWrap(wrapped: boolean): void {
  fallbackJsonWrap = wrapped;
  try {
    if (typeof localStorage !== 'undefined')
      localStorage.setItem(jsonWrapStorageKey, String(wrapped));
  } catch {
    // 私密模式等环境可能禁止写入 localStorage，仅当前页生效即可。
  }
}

function syncMountedJsonWrap(wrapped: boolean, sourceWrap: HTMLElement): void {
  const root = document.getElementById('content');
  if (!root) return;
  for (const item of collectElements(root, (nodeItem) => nodeItem.className === 'json-view-wrap')) {
    if (item !== sourceWrap) jsonWrapAppliers.get(item)?.(wrapped);
  }
}

export interface JsonFoldRegion {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  depth: number;
  kind: 'object' | 'array';
  count: number;
  closingText: string;
}

/**
 * 扫描已排版 JSON 的多行 `{ ... }` / `[ ... ]` 区域及其 1-based 嵌套层级。
 * 仅对跨行块生成折叠区，单行对象/数组保持原样不折叠。
 */
export function parseJsonFoldRegions(lines: string[]): JsonFoldRegion[] {
  type OpenBracket = {
    char: '{' | '[';
    line: number;
    col: number;
    depth: number;
    commas: number;
    hasValue: boolean;
  };
  const stack: OpenBracket[] = [];
  const rawRegions: JsonFoldRegion[] = [];
  let inString = false;
  let escaped = false;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex] ?? '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i] as string;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        const top = stack[stack.length - 1];
        if (top) top.hasValue = true;
        inString = true;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r') continue;
      if (ch === '{' || ch === '[') {
        const top = stack[stack.length - 1];
        if (top) top.hasValue = true;
        stack.push({
          char: ch,
          line: lineIndex,
          col: i,
          depth: stack.length + 1,
          commas: 0,
          hasValue: false,
        });
        continue;
      }
      if (ch === '}' || ch === ']') {
        const open = stack.pop();
        if (!open) continue;
        if (lineIndex > open.line) {
          // 分隔逗号前可能有空白，仅在后续确实为逗号时连同空白纳入闭合文本；
          // 避免把行尾 `\r` 或无逗号时的尾部空格吞入闭合文本。
          let closingEnd = i + 1;
          let commaPos = closingEnd;
          while (
            commaPos < line.length &&
            (line[commaPos] === ' ' || line[commaPos] === '\t' || line[commaPos] === '\r')
          )
            commaPos++;
          if (line[commaPos] === ',') closingEnd = commaPos + 1;
          const closingText = line.slice(i, closingEnd);
          rawRegions.push({
            startLine: open.line,
            startCol: open.col,
            endLine: lineIndex,
            endCol: i,
            depth: open.depth,
            kind: open.char === '{' ? 'object' : 'array',
            count: open.hasValue ? open.commas + 1 : 0,
            closingText,
          });
        }
        continue;
      }
      if (ch === ',') {
        const top = stack[stack.length - 1];
        if (top) top.commas++;
        continue;
      }
      const top = stack[stack.length - 1];
      if (top) top.hasValue = true;
    }
    inString = false;
    escaped = false;
  }

  rawRegions.sort((a, b) => a.startLine - b.startLine || a.startCol - b.startCol);
  return rawRegions;
}

let restoringContentViews: ContentViews | undefined;

// 长列表分批插入：每帧只做几毫秒，输入和点击不会排在一整次同步渲染后面。新一轮渲染开始后
// 旧批次立刻作废，避免旧内容补进已经换过的页面。
const appendChunk = 8;
export const appendState: {
  generation: number;
  appendingGeneration: number | undefined;
  appendingContentViews: ContentViews | undefined;
} = {
  generation: 0,
  appendingGeneration: undefined,
  appendingContentViews: undefined,
};

export function groupKeyOf(box: HTMLElement): string | undefined {
  const stable = groupStateKeys.get(box);
  if (stable !== undefined) return stable;
  const badge = box.children[0]?.children[1]?.textContent;
  if (badge === undefined) return undefined;
  const baseClass = box.className
    .split(/\s+/)
    .filter((name) => name && name !== 'diff-has-edit' && name !== 'diff-has-new')
    .join(' ');
  return `${baseClass}|${badge}`;
}

export function revealGroups(key: string | undefined): void {
  if (key === undefined) return;
  const boxes = collectElements(
    el('content'),
    (item) => item.tagName.toLowerCase() === 'details' && item.className.includes('content-block'),
  );
  for (const box of boxes) {
    if (!groupCovers.get(box)?.(key)) continue;
    (box as HTMLDetailsElement).open = true;
    groupPopulate.get(box)?.();
  }
}

// Message positions and block paths stay stable when a reply or backfilled thinking is added.
// Include the parent folds, so a tool definition and a message never share view state.
export function visitContentViews(
  root: HTMLElement,
  visit: (box: HTMLDetailsElement, key: string) => void,
): void {
  const walk = (item: HTMLElement, parents: string[]) => {
    const tag = item.tagName.toLowerCase();
    // View state lives in structural containers, never inside highlighted JSON or Markdown.
    if (
      tag === 'summary' ||
      tag === 'pre' ||
      item.className === 'json-view-wrap' ||
      item.className === 'rendered-content'
    )
      return;
    let path = parents;
    if (item.dataset.messageIndex !== undefined)
      path = [...path, `message:${item.dataset.role}:${item.dataset.messageIndex}`];
    if (tag === 'details') {
      const key = contentViewControls.get(item)?.key ?? groupKeyOf(item);
      if (key !== undefined) {
        path = [...path, key];
        visit(item as HTMLDetailsElement, JSON.stringify(path));
      }
    }
    for (const child of Array.from(item.children)) walk(child as HTMLElement, path);
  };
  walk(root, []);
}

export function restoreContentViews(root: HTMLElement, views: ContentViews): void {
  visitContentViews(root, (box, key) => {
    const state = views.states.get(key);
    if (!state || views.restored.has(box)) return;
    views.restored.add(box);
    box.open = state.open;
    if (state.open) groupPopulate.get(box)?.();
    contentViewControls.get(box)?.restore(state);
  });
}

export function preserveContentViews(draw: () => void): void {
  const content = el('content');
  // A metrics frame can arrive before the previous redraw has appended its final groups.
  const pending =
    appendState.appendingGeneration === appendState.generation
      ? appendState.appendingContentViews
      : undefined;
  const views: ContentViews = { states: new Map(pending?.states), restored: new WeakSet() };
  visitContentViews(content, (box, key) => {
    views.states.set(key, { open: box.open, ...contentViewControls.get(box)?.read() });
  });
  const previous = restoringContentViews;
  restoringContentViews = views;
  try {
    draw();
    restoreContentViews(content, views);
  } finally {
    restoringContentViews = previous;
  }
}

export function appendBatched(target: HTMLElement, items: HTMLElement[], generation: number): void {
  const views = restoringContentViews;
  const append = (batch: HTMLElement[]) => {
    target.append(...batch);
    if (views) for (const item of batch) restoreContentViews(item, views);
  };
  appendState.appendingGeneration = undefined;
  appendState.appendingContentViews = undefined;
  if (items.length <= appendChunk || typeof requestAnimationFrame !== 'function') {
    append(items);
    return;
  }
  appendState.appendingGeneration = generation;
  appendState.appendingContentViews = views;
  let index = 0;
  const step = () => {
    if (generation !== appendState.generation) return;
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    while (index < items.length) {
      append(items.slice(index, index + appendChunk));
      index += appendChunk;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - started >= 8) break;
    }
    if (index < items.length) requestAnimationFrame(step);
    else {
      appendState.appendingGeneration = undefined;
      appendState.appendingContentViews = undefined;
    }
  };
  step();
}

export function dump(title: string, value: unknown, lazy = true): HTMLDetailsElement {
  const box = node('details');
  box.append(node('summary', title));
  const state: JsonWrapState = { wrapped: getPreferredJsonWrap() };
  let populated = false;
  const populate = () => {
    if (populated) return;
    populated = true;
    box.append(
      typeof value === 'string'
        ? jsonOrPre(value, true, state)
        : jsonOrPre(JSON.stringify(value, null, 2) ?? String(value), false, state),
    );
  };
  contentViewControls.set(box, {
    key: `dump:${title}`,
    read: () => ({
      wrapped: state.wrapped,
      ...(state.foldedLines?.length ? { foldedLines: [...state.foldedLines] } : {}),
    }),
    restore: (view) => {
      state.wrapped = getPreferredJsonWrap();
      state.foldedLines = view.foldedLines?.length ? [...view.foldedLines] : undefined;
      if (view.open) {
        box.replaceChildren(box.children[0] as HTMLElement);
        populated = false;
        populate();
      }
    },
  });
  if (lazy) {
    box.addEventListener('toggle', () => {
      if (box.open) populate();
    });
  } else populate();
  return box;
}

const jsonHighlightLimit = 200_000;
// 只对对象／数组启用；超过上限直接按纯文本显示，避免一次展开卡住页面。
export function jsonText(text: string, pretty = false): string | undefined {
  const trimmed = text.trim();
  if (trimmed.length > jsonHighlightLimit || (trimmed[0] !== '{' && trimmed[0] !== '['))
    return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    // 已经排过版的原文保持不动；压缩成一行的内容才重新缩进。
    return pretty && !trimmed.includes('\n') ? JSON.stringify(parsed, null, 2) : text;
  } catch {
    return undefined;
  }
}

export function jsonView(
  text: string,
  state: JsonWrapState = { wrapped: getPreferredJsonWrap() },
): HTMLElement {
  const wrap = node('div', undefined, 'json-view-wrap');
  const pre = node('pre', undefined, 'json-view');
  const button = node('button', undefined, 'json-wrap');
  button.type = 'button';
  button.setAttribute('aria-label', t('自动换行', 'Word wrap'));
  const applyWrap = (wrapped: boolean) => {
    state.wrapped = wrapped;
    pre.dataset.wrap = String(wrapped);
    button.setAttribute('aria-pressed', String(wrapped));
    button.title = wrapped ? t('取消自动换行', 'Disable word wrap') : t('自动换行', 'Word wrap');
  };
  applyWrap(state.wrapped);
  jsonWrapAppliers.set(wrap, applyWrap);
  button.addEventListener('click', () => {
    const next = !state.wrapped;
    setPreferredJsonWrap(next);
    applyWrap(next);
    syncMountedJsonWrap(next, wrap);
  });
  button.addEventListener('dblclick', (event) => event.stopPropagation());
  const copy = createCopyButton(() => text, t('复制 JSON', 'Copy JSON'));
  const toolbar = node('div', undefined, 'json-toolbar');
  toolbar.addEventListener('dblclick', (event) => event.stopPropagation());
  const actions = node('div', undefined, 'json-toolbar-actions');
  actions.append(button, copy);
  wrap.append(toolbar, pre);
  if (text.length > jsonHighlightLimit) {
    toolbar.append(actions);
    pre.textContent = text;
    return wrap;
  }
  const token =
    /("(?:\\.|[^"\\])*")(?=\s*:)|("(?:\\.|[^"\\])*")|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\],:])/g;
  const lines = text.split('\n');
  const regions = parseJsonFoldRegions(lines);
  let maxDepth = 0;
  for (const region of regions) {
    if (region.depth > maxDepth) maxDepth = region.depth;
  }
  const regionsByStartLine = new Map<number, JsonFoldRegion[]>();
  for (const region of regions) {
    const list = regionsByStartLine.get(region.startLine);
    if (list) list.push(region);
    else regionsByStartLine.set(region.startLine, [region]);
  }
  // 每行最后一个（最内层）区域沿用原始行号作为持久化 key，兼容已有折叠状态；
  // 同一行剩余的外层区域用 startCol 编码出独立 key。
  const regionKeys = new Map<JsonFoldRegion, number>();
  const regionByKey = new Map<number, JsonFoldRegion>();
  for (const [lineIndex, lineRegions] of regionsByStartLine) {
    const deepest = lineRegions[lineRegions.length - 1] as JsonFoldRegion;
    for (const region of lineRegions) {
      const key = region === deepest ? lineIndex : (lineIndex + 1) * 1_000_000 + region.startCol;
      regionKeys.set(region, key);
      regionByKey.set(key, region);
    }
  }
  const foldedKeys = new Set<number>();
  for (const value of state.foldedLines ?? []) {
    if (regionByKey.has(value)) foldedKeys.add(value);
  }
  const lineRows: HTMLElement[] = [];
  type JsonLineSegment = {
    el: HTMLElement;
    start: number;
    end: number;
    text: string;
    rendered: string;
  };
  const lineSegments: JsonLineSegment[][] = [];
  const toggleByKey = new Map<number, HTMLButtonElement>();
  const summaryByKey = new Map<number, HTMLButtonElement>();
  let updateLevelControls = () => {};

  const syncStateFoldedLines = () => {
    state.foldedLines = foldedKeys.size > 0 ? [...foldedKeys].sort((a, b) => a - b) : undefined;
  };

  const containsRegion = (outer: JsonFoldRegion, inner: JsonFoldRegion): boolean =>
    outer !== inner &&
    (outer.startLine < inner.startLine ||
      (outer.startLine === inner.startLine && outer.startCol <= inner.startCol)) &&
    (outer.endLine > inner.endLine ||
      (outer.endLine === inner.endLine && outer.endCol >= inner.endCol));

  const analyzeRegions = (): Array<{
    region: JsonFoldRegion;
    key: number;
    folded: boolean;
    visible: boolean;
  }> => {
    const states: Array<{
      region: JsonFoldRegion;
      key: number;
      folded: boolean;
      visible: boolean;
    }> = [];
    const stack: JsonFoldRegion[] = [];
    let foldedAncestors = 0;
    for (const region of regions) {
      while (stack.length > 0) {
        const top = stack[stack.length - 1] as JsonFoldRegion;
        if (containsRegion(top, region)) break;
        stack.pop();
        if (foldedKeys.has(regionKeys.get(top) as number)) foldedAncestors--;
      }
      const key = regionKeys.get(region) as number;
      const folded = foldedKeys.has(key);
      states.push({ region, key, folded, visible: foldedAncestors === 0 });
      stack.push(region);
      if (folded) foldedAncestors++;
    }
    return states;
  };

  const applyFoldState = () => {
    const states = analyzeRegions();
    const stateByKey = new Map(states.map((entry) => [entry.key, entry]));
    const fullyHidden = new Array<boolean>(lineRows.length).fill(false);
    const clipStart = new Array<number>(lineRows.length).fill(0);
    const clipEnd = lines.map((line) => line.length);
    for (const entry of states) {
      if (!entry.visible || !entry.folded) continue;
      const { region } = entry;
      for (let lineIndex = region.startLine + 1; lineIndex < region.endLine; lineIndex++) {
        fullyHidden[lineIndex] = true;
      }
      clipEnd[region.startLine] = Math.min(
        clipEnd[region.startLine] as number,
        region.startCol + 1,
      );
      clipStart[region.endLine] = Math.max(
        clipStart[region.endLine] as number,
        region.endCol + region.closingText.length,
      );
    }

    for (let i = 0; i < lineRows.length; i++) {
      const row = lineRows[i] as HTMLElement;
      const lineRegions = regionsByStartLine.get(i) ?? [];
      const hasVisibleSummary = lineRegions.some((region) => {
        const entry = stateByKey.get(regionKeys.get(region) as number);
        return entry?.visible === true && entry.folded;
      });
      const from = clipStart[i] as number;
      const to = clipEnd[i] as number;
      const clipped = from > 0 || to < (lines[i] as string).length;
      const visibleSlice = from < to ? (lines[i] as string).slice(from, to) : '';
      const rowHidden =
        fullyHidden[i] || (clipped && !hasVisibleSummary && visibleSlice.trim() === '');
      if (rowHidden) row.dataset.foldHidden = 'true';
      else delete row.dataset.foldHidden;
      for (const segment of lineSegments[i] ?? []) {
        let nextText: string;
        if (rowHidden) {
          // 保留隐藏行的原始文本，CSS 只负责隐藏整行，便于按文本定位/复制回退。
          nextText = segment.text;
        } else {
          const start = Math.max(segment.start, from);
          const end = Math.min(segment.end, to);
          nextText =
            end > start ? segment.text.slice(start - segment.start, end - segment.start) : '';
        }
        if (segment.rendered !== nextText) {
          segment.el.textContent = nextText;
          segment.rendered = nextText;
        }
      }
      if (lineRegions.some((region) => foldedKeys.has(regionKeys.get(region) as number))) {
        row.dataset.folded = 'true';
      } else {
        delete row.dataset.folded;
      }
    }

    for (const entry of states) {
      const toggle = toggleByKey.get(entry.key);
      if (toggle) {
        toggle.disabled = !entry.visible;
        toggle.hidden = !entry.visible;
        toggle.style.display = entry.visible ? 'inline-flex' : 'none';
        toggle.setAttribute('aria-expanded', String(!entry.folded));
        toggle.title = entry.folded ? t('展开', 'Expand') : t('折叠', 'Collapse');
        toggle.setAttribute('aria-label', toggle.title);
      }
      const summary = summaryByKey.get(entry.key);
      if (summary) {
        const show = entry.visible && entry.folded;
        summary.hidden = !show;
        summary.style.display = show ? 'inline-flex' : 'none';
      }
    }
    syncStateFoldedLines();
    updateLevelControls();
  };

  const setExpandLevel = (level: number) => {
    const clamped = Math.max(0, Math.min(maxDepth, level));
    foldedKeys.clear();
    for (const region of regions) {
      if (region.depth > clamped) foldedKeys.add(regionKeys.get(region) as number);
    }
    applyFoldState();
  };

  // 一步折叠/展开只看当前可见节点，并保留其他分支的手工折叠状态。
  const visibleFoldRegions = (): Array<{ region: JsonFoldRegion; folded: boolean }> =>
    analyzeRegions()
      .filter((entry) => entry.visible)
      .map((entry) => ({ region: entry.region, folded: entry.folded }));

  if (regions.length > 0) {
    const levelGroup = node('div', undefined, 'json-level-controls');
    levelGroup.setAttribute('role', 'group');
    levelGroup.setAttribute('aria-label', t('按级别缩放 JSON', 'Fold JSON by level'));
    const collapseBtn = node('button', undefined, 'json-level-btn json-level-step');
    collapseBtn.type = 'button';
    collapseBtn.dataset.action = 'collapse';
    collapseBtn.dataset.label = '−';
    collapseBtn.setAttribute('aria-label', t('收起一级', 'Collapse one level'));
    collapseBtn.title = t('收起一级', 'Collapse one level');
    collapseBtn.addEventListener('click', () => {
      const expanded = visibleFoldRegions().filter((entry) => !entry.folded);
      if (expanded.length === 0) return;
      const deepestExpanded = Math.max(...expanded.map((entry) => entry.region.depth));
      for (const { region } of expanded) {
        if (region.depth === deepestExpanded) foldedKeys.add(regionKeys.get(region) as number);
      }
      applyFoldState();
    });
    levelGroup.append(collapseBtn);

    const presetButtons: Array<{ level: number; button: HTMLButtonElement }> = [];
    const maxPreset = Math.min(3, maxDepth - 1);
    for (let level = 1; level <= maxPreset; level++) {
      const btn = node('button', undefined, 'json-level-btn');
      btn.type = 'button';
      btn.dataset.level = String(level);
      btn.dataset.label = String(level);
      btn.title = t(`展开到第 ${level} 级`, `Expand to level ${level}`);
      btn.setAttribute('aria-label', btn.title);
      btn.addEventListener('click', () => setExpandLevel(level));
      presetButtons.push({ level, button: btn });
      levelGroup.append(btn);
    }

    const currentBadge = node('span', undefined, 'json-level-current');
    currentBadge.hidden = true;
    levelGroup.append(currentBadge);

    const allBtn = node('button', undefined, 'json-level-btn json-level-all');
    allBtn.type = 'button';
    allBtn.dataset.level = 'all';
    allBtn.dataset.label = t('全部', 'All');
    allBtn.title = t('展开全部层级', 'Expand all levels');
    allBtn.setAttribute('aria-label', allBtn.title);
    allBtn.addEventListener('click', () => setExpandLevel(maxDepth));
    levelGroup.append(allBtn);

    const expandBtn = node('button', undefined, 'json-level-btn json-level-step');
    expandBtn.type = 'button';
    expandBtn.dataset.action = 'expand';
    expandBtn.dataset.label = '+';
    expandBtn.setAttribute('aria-label', t('展开一级', 'Expand one level'));
    expandBtn.title = t('展开一级', 'Expand one level');
    expandBtn.addEventListener('click', () => {
      const foldedVisible = visibleFoldRegions().filter((entry) => entry.folded);
      if (foldedVisible.length === 0) return;
      const shallowestFolded = Math.min(...foldedVisible.map((entry) => entry.region.depth));
      for (const { region } of foldedVisible) {
        if (region.depth === shallowestFolded) foldedKeys.delete(regionKeys.get(region) as number);
      }
      applyFoldState();
    });
    levelGroup.append(expandBtn);

    toolbar.append(levelGroup, actions);

    updateLevelControls = () => {
      const visible = visibleFoldRegions();
      let maxExpanded = 0;
      let minFolded = maxDepth + 1;
      let expandedCount = 0;
      let foldedCount = 0;
      for (const { region, folded } of visible) {
        if (folded) {
          foldedCount++;
          if (region.depth < minFolded) minFolded = region.depth;
        } else {
          expandedCount++;
          if (region.depth > maxExpanded) maxExpanded = region.depth;
        }
      }
      const allExpanded = foldedCount === 0;
      const uniform = allExpanded
        ? maxExpanded
        : expandedCount === 0
          ? 0
          : maxExpanded < minFolded
            ? maxExpanded
            : undefined;
      collapseBtn.disabled = expandedCount === 0;
      expandBtn.disabled = allExpanded;
      for (const { level, button: btn } of presetButtons) {
        btn.setAttribute('aria-pressed', String(uniform === level));
      }
      allBtn.setAttribute('aria-pressed', String(allExpanded));
      if (uniform !== undefined && (uniform === 0 || (uniform > maxPreset && uniform < maxDepth))) {
        const badgeLabel = uniform === 0 ? t('已收起', 'Folded') : `L${uniform}/${maxDepth}`;
        currentBadge.dataset.label = badgeLabel;
        currentBadge.setAttribute('aria-label', badgeLabel);
        currentBadge.hidden = false;
      } else {
        delete currentBadge.dataset.label;
        currentBadge.hidden = true;
      }
    };
  } else {
    toolbar.append(actions);
  }

  for (const [index, line] of lines.entries()) {
    const row = node('span', undefined, 'json-line');
    row.dataset.line = String(index + 1);
    const lineRegions = regionsByStartLine.get(index) ?? [];
    if (lineRegions.length > 0) {
      row.dataset.foldable = 'true';
      row.dataset.depth = String(Math.max(...lineRegions.map((region) => region.depth)));
      for (const region of lineRegions) {
        const key = regionKeys.get(region) as number;
        const toggle = node('button', undefined, 'json-fold-toggle');
        toggle.type = 'button';
        toggle.dataset.depth = String(region.depth);
        toggle.setAttribute('aria-expanded', 'true');
        toggle.title = t('折叠', 'Collapse');
        toggle.setAttribute('aria-label', toggle.title);
        toggle.addEventListener('click', (event) => {
          event?.stopPropagation?.();
          if (foldedKeys.has(key)) foldedKeys.delete(key);
          else foldedKeys.add(key);
          applyFoldState();
        });
        toggle.addEventListener('dblclick', (event) => event?.stopPropagation?.());
        toggleByKey.set(key, toggle);
        row.append(toggle);
      }
    }
    const segments: JsonLineSegment[] = [];
    const appendSegment = (text: string, start: number, className?: string) => {
      const element = node('span', text, className);
      segments.push({ el: element, start, end: start + text.length, text, rendered: text });
      row.append(element);
    };
    let offset = 0;
    for (const match of line.matchAll(token)) {
      if (match.index > offset) appendSegment(line.slice(offset, match.index), offset);
      const className =
        match[1] !== undefined
          ? 'json-key'
          : match[2] !== undefined
            ? 'json-string'
            : match[3] !== undefined
              ? 'json-boolean'
              : match[4] !== undefined
                ? 'json-null'
                : match[5] !== undefined
                  ? 'json-number'
                  : 'json-punctuation';
      appendSegment(match[0], match.index, className);
      offset = match.index + match[0].length;
    }
    if (offset < line.length) appendSegment(line.slice(offset), offset);
    lineSegments[index] = segments;
    for (const region of lineRegions) {
      const key = regionKeys.get(region) as number;
      const summary = node('button', undefined, 'json-fold-summary');
      summary.type = 'button';
      summary.dataset.depth = String(region.depth);
      const unitLabel =
        region.kind === 'object'
          ? region.count === 1
            ? 'key'
            : 'keys'
          : region.count === 1
            ? 'item'
            : 'items';
      const label = t(
        `… ${region.count} 项 ${region.closingText}`,
        `… ${region.count} ${unitLabel} ${region.closingText}`,
      );
      summary.dataset.summary = label;
      summary.title = t('点击展开', 'Click to expand');
      summary.setAttribute('aria-label', `${label} (${summary.title})`);
      summary.addEventListener('click', (event) => {
        event?.stopPropagation?.();
        foldedKeys.delete(key);
        applyFoldState();
      });
      summary.addEventListener('dblclick', (event) => event?.stopPropagation?.());
      summaryByKey.set(key, summary);
      row.append(summary);
    }
    lineRows.push(row);
    pre.append(row);
    // 纯展示用的换行：复制时仍是完整 JSON，但不会占一个可见行。
    if (index < lines.length - 1) pre.append(node('span', '\n', 'json-eol'));
  }
  if (regions.length > 0) applyFoldState();
  return wrap;
}

export function jsonOrPre(text: string, pretty = false, state?: JsonWrapState): HTMLElement {
  const json = jsonText(text, pretty);
  return json === undefined ? node('pre', text) : jsonView(json, state);
}

export function appendInlineMarkdown(parent: HTMLElement, value: string): void {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let offset = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index > offset) parent.append(node('span', value.slice(offset, match.index)));
    const isCode = match[0].startsWith('`');
    parent.append(
      node(isCode ? 'code' : 'strong', match[0].slice(isCode ? 1 : 2, isCode ? -1 : -2)),
    );
    offset = match.index + match[0].length;
  }
  if (offset < value.length) parent.append(node('span', value.slice(offset)));
}

const docCalloutPattern =
  /^(Codemode|Note|Important|Warning|Returns|Output|Usage|Examples?|Limitations?):\s+(.+)$/i;

/** 渲染安全的轻量 Markdown（忽略空行，避免产生大片空白段落），供工具描述等文本使用。 */
export function renderMarkdownBlock(
  text: string,
  className = 'rendered-content',
  options?: { callouts?: boolean },
): HTMLElement {
  if (text.length > renderedContentLimit) return node('pre', text);
  const body = node('div', undefined, className);
  let code: string[] | null = null;
  let list: HTMLUListElement | null = null;
  const flushList = () => {
    list = null;
  };
  const appendCodeBlock = (lines: string[]) => {
    const snippet = lines.join('\n');
    const wrap = node('div', undefined, 'code-block-wrap');
    const toolbar = node('div', undefined, 'code-toolbar');
    toolbar.append(createCopyButton(() => snippet, t('复制代码', 'Copy code')));
    wrap.append(toolbar, node('pre', snippet, 'code-block'));
    body.append(wrap);
  };
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      flushList();
      if (code === null) code = [];
      else {
        appendCodeBlock(code);
        code = null;
      }
      continue;
    }
    if (code !== null) {
      code.push(line);
      continue;
    }
    if (!line.trim()) {
      flushList();
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flushList();
      const h = node('h4');
      appendInlineMarkdown(h, heading[2] ?? '');
      body.append(h);
      continue;
    }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      if (!list) {
        list = node('ul');
        body.append(list);
      }
      const li = node('li');
      appendInlineMarkdown(li, bullet[1] ?? '');
      list.append(li);
      continue;
    }
    flushList();
    const callout = options?.callouts ? docCalloutPattern.exec(line.trim()) : null;
    if (callout) {
      const note = node('div', undefined, 'tool-desc-note');
      note.append(node('span', callout[1] ?? '', 'tool-desc-label'));
      const content = node('span', undefined, 'tool-desc-note-body');
      appendInlineMarkdown(content, callout[2] ?? '');
      note.append(content);
      body.append(note);
      continue;
    }
    const paragraph = node('p');
    appendInlineMarkdown(paragraph, line);
    body.append(paragraph);
  }
  if (code !== null) appendCodeBlock(code);
  return body;
}

const renderedContentLimit = 200_000;
// A small safe Markdown subset: never interpret model output as HTML.
export function renderedContent(text: string, jsonState?: JsonWrapState): HTMLElement {
  const json = jsonText(text, true);
  if (json !== undefined) return jsonView(json, jsonState);
  if (text.length > renderedContentLimit) return node('pre', text);
  const body = node('div', undefined, 'rendered-content');
  let code: string[] | null = null;
  const appendCodeBlock = (lines: string[]) => {
    const snippet = lines.join('\n');
    const wrap = node('div', undefined, 'code-block-wrap');
    const toolbar = node('div', undefined, 'code-toolbar');
    toolbar.append(createCopyButton(() => snippet, t('复制代码', 'Copy code')));
    wrap.append(toolbar, node('pre', snippet, 'code-block'));
    body.append(wrap);
  };
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      if (code === null) code = [];
      else {
        appendCodeBlock(code);
        code = null;
      }
      continue;
    }
    if (code !== null) {
      code.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const paragraph = node(heading ? 'h4' : 'p');
    appendInlineMarkdown(paragraph, heading?.[2] ?? (bullet ? `• ${bullet[1]}` : line));
    body.append(paragraph);
  }
  if (code !== null) appendCodeBlock(code);
  return body;
}

export function buildContextDiff(result?: RequestComparison): ContextDiffIndex {
  const index: ContextDiffIndex = {
    status: result ? result.status : 'loading',
    toolsHasEdit: false,
    toolsWholeChanges: [],
    toolEdits: new Map(),
    appendedMessages: new Set(),
    messageAppends: new Set(),
    editedMessages: new Set(),
    messageEdits: new Map(),
    deletedMessages: [],
    pathChanges: new Map(),
    allChanges: [],
  };
  if (result?.status !== 'compared') return index;
  const changes = result.contextChanges ?? result.changes;
  index.allChanges = changes;
  for (const change of changes) {
    const existing = index.pathChanges.get(change.path) ?? [];
    existing.push(change);
    index.pathChanges.set(change.path, existing);

    if (change.path === 'tools') {
      index.toolsHasEdit = true;
      index.toolsWholeChanges.push(change);
      continue;
    }
    const toolMatch = /^tools\[(\d+)\]/.exec(change.path);
    if (toolMatch) {
      const toolIdx = Number(toolMatch[1]);
      index.toolsHasEdit = true;
      const list = index.toolEdits.get(toolIdx) ?? [];
      list.push(change);
      index.toolEdits.set(toolIdx, list);
      continue;
    }
    const msgMatch = /^messages\[(\d+)\](.*)$/.exec(change.path);
    if (msgMatch) {
      const msgIdx = Number(msgMatch[1]);
      const subPath = msgMatch[2] ?? '';
      if (change.kind === 'append') {
        if (subPath === '') index.appendedMessages.add(msgIdx);
        else index.messageAppends.add(msgIdx);
      } else if (subPath === '' && change.before !== undefined && change.after === undefined) {
        index.deletedMessages.push({ index: msgIdx, change });
      } else {
        index.editedMessages.add(msgIdx);
        const list = index.messageEdits.get(msgIdx) ?? [];
        list.push(change);
        index.messageEdits.set(msgIdx, list);
      }
    }
  }
  index.deletedMessages.sort((a, b) => a.index - b.index);
  return index;
}

export function matchingPathChanges(
  diff: ContextDiffIndex | undefined,
  path: string | undefined,
  sectionRange?: { start: number; end: number },
  claimed?: Set<RequestTextChange>,
): BlockDiffInfo {
  if (!diff || !path) return { textChanges: [], extraChanges: [] };
  const textChanges: RequestTextChange[] = [];
  const extraChanges: RequestTextChange[] = [];
  let addedWhole = false;
  if (sectionRange) {
    // Leading system/developer string split by <skills>/<mcp> tags: project parent content ranges into this slice.
    const basePath = path.replace(/\.sections\[\d+\]$/, '');
    const parentChanges = diff.pathChanges.get(basePath) ?? [];
    for (const change of parentChanges) {
      if (!change.range) continue;
      const { start, end } = change.range;
      // Non-empty ranges project only onto intersecting sections; zero-width boundary edits belong only to the left section.
      const matches =
        start === end
          ? (start === 0 && sectionRange.start === 0) ||
            (start > sectionRange.start && start <= sectionRange.end)
          : end > sectionRange.start && start < sectionRange.end;
      if (!matches) continue;
      claimed?.add(change);
      const localStart = Math.max(0, start - sectionRange.start);
      const localEnd = Math.min(sectionRange.end - sectionRange.start, end - sectionRange.start);
      textChanges.push({
        ...change,
        range: { start: localStart, end: localEnd },
      });
    }
    return { textChanges, extraChanges };
  }
  const directPaths = [path, `${path}.text`, `${path}.thinking`];
  const seen = new Set<RequestTextChange>();
  for (const candidate of directPaths) {
    for (const change of diff.pathChanges.get(candidate) ?? []) {
      seen.add(change);
      claimed?.add(change);
      if (change.range) textChanges.push(change);
      else if (change.before === undefined && change.after !== undefined) {
        // 整块新增的内容已经由当前 block 正常渲染，不再在上方重复打印一遍原始 JSON。
        addedWhole = true;
      } else {
        extraChanges.push(change);
      }
    }
  }
  const arrayParent = path.replace(/\[\d+\]$/, '');
  if (arrayParent !== path) {
    for (const change of diff.pathChanges.get(arrayParent) ?? []) {
      if (change.before === undefined && change.after !== undefined) {
        seen.add(change);
        claimed?.add(change);
        addedWhole = true;
      }
    }
  }
  const dotPrefix = `${path}.`;
  const bracketPrefix = `${path}[`;
  for (const change of diff.allChanges) {
    if (seen.has(change)) continue;
    if (change.path.startsWith(dotPrefix) || change.path.startsWith(bracketPrefix)) {
      claimed?.add(change);
      extraChanges.push(change);
    }
  }
  return { textChanges, extraChanges, ...(addedWhole ? { addedWhole: true } : {}) };
}

export function renderDiffText(text: string, changes: RequestTextChange[]): HTMLElement {
  const pre = node('pre', undefined, 'context-diff-text');
  const valid = changes
    .filter(
      (c) =>
        c.range && c.range.start >= 0 && c.range.end >= c.range.start && c.range.end <= text.length,
    )
    .sort((a, b) => (a.range?.start ?? 0) - (b.range?.start ?? 0));
  let cursor = 0;
  for (const change of valid) {
    const start = change.range?.start ?? 0;
    const end = change.range?.end ?? start;
    if (start < cursor) continue;
    if (start > cursor) pre.append(text.slice(cursor, start));
    if (change.before !== undefined && change.before.length > 0) {
      const del = node('del', change.before, 'context-diff-del');
      del.title = t('较上次请求删除或替换的旧内容', 'Removed or replaced since previous request');
      pre.append(del);
    }
    if (end > start) {
      const mark = node(
        'mark',
        text.slice(start, end),
        change.kind === 'append' ? 'context-diff-append' : 'context-diff-edit',
      );
      mark.title =
        change.kind === 'append'
          ? t('本次末尾追加内容', 'Appended at the end in this request')
          : t('较上次请求改动的新内容', 'Modified since previous request');
      pre.append(mark);
    }
    cursor = end;
  }
  if (cursor < text.length) pre.append(text.slice(cursor));
  return pre;
}

export function renderUnclaimedMessageDiff(
  changes: RequestTextChange[],
  base: string,
): HTMLElement {
  const wrap = node('div', undefined, 'context-diff-inline-list context-diff-unclaimed');
  const insertedWhole = changes.some(
    (c) => c.path === base && c.before === undefined && c.after !== undefined,
  );
  if (insertedWhole) {
    wrap.append(
      node(
        'p',
        t(
          '较上次请求在前文位置新增了此条消息（非末尾追加）。',
          'Inserted earlier in context compared to the previous request (not appended at tail).',
        ),
        'context-diff-note',
      ),
    );
  }
  for (const change of changes) {
    if (change.path === base && change.before === undefined && change.after !== undefined) continue;
    const row = node('div', undefined, 'context-diff-inline-row');
    const rel = change.path.startsWith(`${base}.`)
      ? change.path.slice(base.length + 1)
      : change.path === base
        ? t('消息整体', 'Whole message')
        : change.path;
    const label =
      change.before !== undefined && change.after === undefined
        ? t(`已删除字段：${rel}`, `Removed field: ${rel}`)
        : change.before === undefined && change.after !== undefined
          ? t(`新增字段：${rel}`, `Added field: ${rel}`)
          : t(`字段变动：${rel}`, `Changed field: ${rel}`);
    row.append(node('code', label, 'request-diff-path'));
    if (change.before !== undefined) {
      const line = node('pre');
      line.append(
        change.prefix ?? '',
        node('del', change.before || '“”', 'context-diff-del'),
        change.suffix ?? '',
      );
      row.append(line);
    }
    if (change.after !== undefined) {
      const line = node('pre');
      line.append(
        change.prefix ?? '',
        node(
          'mark',
          change.after || '“”',
          change.kind === 'append' ? 'context-diff-append' : 'context-diff-edit',
        ),
        change.suffix ?? '',
      );
      row.append(line);
    }
    wrap.append(row);
  }
  return wrap;
}

export function renderInlineDiffList(changes: RequestTextChange[]): HTMLElement {
  const wrap = node('div', undefined, 'context-diff-inline-list');
  for (const change of changes) {
    const row = node('div', undefined, 'context-diff-inline-row');
    row.append(node('code', change.path, 'request-diff-path'));
    if (change.before !== undefined) {
      const line = node('pre');
      line.append(
        change.prefix ?? '',
        node('del', change.before || '“”', 'context-diff-del'),
        change.suffix ?? '',
      );
      row.append(line);
    }
    if (change.after !== undefined) {
      const line = node('pre');
      line.append(
        change.prefix ?? '',
        node(
          'mark',
          change.after || '“”',
          change.kind === 'append' ? 'context-diff-append' : 'context-diff-edit',
        ),
        change.suffix ?? '',
      );
      row.append(line);
    }
    wrap.append(row);
  }
  return wrap;
}

export function parseDeletedMessage(before?: string): Record<string, unknown> | undefined {
  if (!before) return undefined;
  try {
    const parsed = JSON.parse(before) as unknown;
    const obj = object(parsed);
    if (obj && ('role' in obj || 'content' in obj || 'tool_calls' in obj)) return obj;
  } catch {
    // 非 JSON 消息对象时走纯文本兜底。
  }
  return undefined;
}

export function renderComparison(body: HTMLElement, result: RequestComparison): void {
  if (result.status !== 'compared') {
    const messages = {
      'no-previous': t('此会话没有更早的请求记录。', 'No earlier request in this session.'),
      'not-captured': t(
        '本次请求没有实际转发记录。',
        'No captured forwarded payload for this request.',
      ),
      'previous-not-captured': t(
        '上一条记录缺少实际转发请求，无法比较。',
        'Previous request has no captured forwarded payload to compare.',
      ),
    };
    body.replaceChildren(node('p', messages[result.status], 'muted'));
    return;
  }
  const previous = new Date(result.previousCreatedAt).toLocaleString(locale());
  body.replaceChildren(
    node(
      'p',
      t(`对比同会话上一条请求 · ${previous}`, `Compared with previous request · ${previous}`),
      'muted',
    ),
  );
  if (!result.changes.length) {
    body.append(
      node(
        'p',
        t('两次实际转发请求的内容一致。', 'Both forwarded request payloads are identical.'),
        'muted',
      ),
    );
    return;
  }
  const legend = node('p', undefined, 'request-diff-legend');
  legend.append(
    node('mark', t('末尾追加', 'Appended'), 'request-diff-append'),
    node('mark', t('前文改动', 'Modified earlier'), 'request-diff-edit'),
    node('del', t('删除或被替换的旧内容', 'Removed or replaced'), 'request-diff-edit'),
  );
  body.append(legend);
  for (const change of result.changes) {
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
    body.append(row);
  }
}
