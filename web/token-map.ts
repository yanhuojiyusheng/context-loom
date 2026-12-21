import { node } from './dom.js';
import { formatTokens, isImagePart, object, readableReasoning, textOf } from './format.js';
import type { BackendProfile, TokenMapBlock, TokenMapKind } from './types.js';

export interface TokenMapState {
  tokenUnits: Record<string, number>;
  tokenImageUnits: Record<string, number>;
  tokenUnknownImages: string[];
  tokenUnknownReasoning: string[];
  tokenProfile: BackendProfile;
  tokenReady: boolean;
  onJumpToPath: (path: string) => void;
}

const tokenMapLabels: Record<TokenMapKind, string> = {
  system: '系统指令',
  tools: '工具定义',
  thinking: '模型思考',
  output: '模型正文',
  calls: '工具调用',
  results: '工具结果',
  user: '用户输入',
  plugins: '插件输入',
  unknown: '其他内容',
  unattributed: '未归因用量',
};

function tokenMapImageSummary(part: Record<string, unknown>): string {
  const marker = object(part.loom);
  if (typeof marker?.ref === 'string')
    return `[图片按需加载 · ${typeof marker.mimeType === 'string' ? marker.mimeType : 'image'}]`;
  const imageUrl = object(part.image_url);
  const url =
    typeof part.image_url === 'string'
      ? part.image_url
      : typeof imageUrl?.url === 'string'
        ? imageUrl.url
        : typeof part.url === 'string'
          ? part.url
          : undefined;
  if (url) {
    if (url.startsWith('data:')) {
      const mime = /^data:([^;,]+)/.exec(url)?.[1] ?? 'image';
      return `[图片 · ${mime}]`;
    }
    return `[图片 · ${url}]`;
  }
  const source = object(part.source);
  const mime =
    (typeof source?.media_type === 'string' ? source.media_type : undefined) ??
    (typeof part.mimeType === 'string' ? part.mimeType : undefined) ??
    'image';
  return `[图片 · ${mime}]`;
}

function tokenMapText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(tokenMapText).filter(Boolean).join('\n');
  const item = object(value);
  if (!item || isImagePart(item)) return '';
  if (
    ['text', 'input_text', 'output_text'].includes(String(item.type)) &&
    typeof item.text === 'string'
  )
    return item.text;
  return typeof item.text === 'string' ? item.text : '';
}

function tokenMapPreviewPart(value: unknown): unknown {
  if (typeof value === 'string') return value;
  const item = object(value);
  if (!item) return value;
  if (isImagePart(item)) return tokenMapImageSummary(item);
  if (
    ['text', 'input_text', 'output_text'].includes(String(item.type)) &&
    typeof item.text === 'string'
  )
    return item.text;
  return item;
}

// 预览提取：解包结构化文本、折叠图片 base64，并保留纯文本拼接避免无意义的 JSON 外壳。
function tokenMapPreviewValue(value: unknown): unknown {
  if (!Array.isArray(value)) return tokenMapPreviewPart(value);
  const parts = value.map(tokenMapPreviewPart);
  if (parts.every((part): part is string => typeof part === 'string')) return parts.join('\n\n');
  return JSON.stringify(parts, null, 2);
}

// Virtual section paths follow the same explicit delimiters as the token estimator.
function tokenMapValue(request: Record<string, unknown>, path: string): unknown {
  const keys = path.split(/[.[\]]+/).filter(Boolean);
  let value: unknown = request;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] ?? '';
    if (key === 'sections' && typeof value === 'string') {
      const sections: string[] = [];
      const markers =
        /<(skills|available_skills|project_context|project_instructions|mcp|mcp_servers|mcp_instructions|plugin|plugins|plugin_message|plugin_reference)(?:\s+[^<>]*?)?>[\s\S]*?<\/\1>/g;
      let offset = 0;
      for (const match of value.matchAll(markers)) {
        if (match.index > offset) {
          const between = value.slice(offset, match.index);
          if (between.trim().length > 0) sections.push(between);
        }
        sections.push(match[0]);
        offset = match.index + match[0].length;
      }
      if (offset < value.length) {
        const tail = value.slice(offset);
        if (tail.trim().length > 0) sections.push(tail);
      }
      if (sections.length === 0) sections.push(value);
      value = sections[Number(keys[++i])];
    } else if (Array.isArray(value)) value = value[Number(key)];
    else value = object(value)?.[key];
  }
  return value;
}

// A customType is native Pi evidence. Text markers remain explicitly inferred:
// role=user alone does not prove that a human supplied the content.
function tokenMapPlugin(message: Record<string, unknown>, origin?: unknown): string | undefined {
  const native = object(origin) ?? message;
  if (native.role === 'custom' || typeof native.customType === 'string') {
    const type = typeof native.customType === 'string' ? native.customType : '未知扩展';
    return `Pi 自定义消息 · ${type}`;
  }
  if (message.role !== 'user') return undefined;
  const text = (
    typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content
            .map((part) => {
              const value = object(part);
              return value?.type === 'text' || value?.type === 'input_text'
                ? (value.text ?? '')
                : '';
            })
            .join('\n')
        : ''
  )
    .replace(/^(?:\s*<acp\b[^>]*>[\s\S]*?<\/acp>\s*)+/, '')
    .trimStart();
  if (
    /^(?:This is an efficiency nudge\b|⚠️ Context limit reached|\[Compressed conversation section\](?:\s|$)|\[ACP )/.test(
      text,
    )
  )
    return 'bili · 内容标记（推测）';
  if (/^\[PI GOAL (?:ACTIVE|PAUSED|BLOCKED|BUDGET LIMITED) goalId=[^\]\s]+\]/.test(text))
    return 'Goal · 内容标记（推测）';
  return undefined;
}

// 工具结果常以内容分段提供；合并文本与图片占位后展平显示，避免预览里出现 base64 或 JSON 括号。
function tokenMapResultText(value: unknown): unknown {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return tokenMapPreviewValue(value);
  const parts = value.map((part) => {
    const data = object(part);
    if (typeof part === 'string') return part;
    if (data && isImagePart(data)) return tokenMapImageSummary(data);
    return typeof data?.text === 'string' ? data.text : undefined;
  });
  return parts.every((part): part is string => part !== undefined)
    ? parts.join('\n')
    : tokenMapPreviewValue(value);
}

function tokenMapBlocks(
  request: Record<string, unknown>,
  state: TokenMapState,
  origins?: Readonly<Record<number, unknown>>,
): TokenMapBlock[] {
  const { tokenUnits, tokenImageUnits, tokenProfile } = state;
  const messages = Array.isArray(request.messages)
    ? request.messages.map((value) => object(value) ?? {})
    : [];
  const plugins = messages.map((message, index) => tokenMapPlugin(message, origins?.[index]));
  const blocks = new Map<string, TokenMapBlock>();
  const calls = new Map<string, string>();
  for (const message of messages) {
    const parts = Array.isArray(message.content) ? message.content : [];
    for (const call of [
      ...(Array.isArray(message.tool_calls) ? message.tool_calls : []),
      ...parts,
    ]) {
      const data = object(call);
      const name = object(data?.function)?.name ?? data?.name;
      if (typeof data?.id === 'string' && typeof name === 'string') calls.set(data.id, name);
    }
  }
  const add = (
    key: string,
    kind: TokenMapKind,
    label: string,
    tokens: number,
    value: unknown,
    valueKey: string,
    order: number,
  ) => {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    let block = blocks.get(key);
    if (!block) {
      block = { key, kind, label, tokens: 0, order, values: new Map(), tokensByValue: new Map() };
      blocks.set(key, block);
    }
    block.tokens += tokens;
    block.values.set(valueKey, value);
    block.tokensByValue.set(valueKey, (block.tokensByValue.get(valueKey) ?? 0) + tokens);
  };
  const toolList = Array.isArray(request.tools) ? request.tools : undefined;
  const hasPerToolUnits = Boolean(
    toolList?.some((_, index) => tokenUnits[`tools[${index}]`] !== undefined),
  );
  if (toolList && hasPerToolUnits) {
    const seenToolNames = new Map<string, number>();
    toolList.forEach((tool, index) => {
      const tokens = (tokenUnits[`tools[${index}]`] ?? 0) * tokenProfile.tools;
      const data = object(tool);
      const fn = object(data?.function);
      const rawName = String(fn?.name ?? data?.name ?? `工具 ${index + 1}`);
      const count = (seenToolNames.get(rawName) ?? 0) + 1;
      seenToolNames.set(rawName, count);
      add(
        `tool:${index}:${rawName}`,
        'tools',
        count > 1 ? `${rawName} (${count})` : rawName,
        tokens,
        tool,
        `tools[${index}]`,
        index,
      );
    });
  } else {
    add(
      'tools',
      'tools',
      `工具定义 · ${toolList ? toolList.length : 1} 个`,
      (tokenUnits.tools ?? 0) * tokenProfile.tools,
      request.tools,
      'tools',
      0,
    );
  }
  const entries = [
    ...Object.entries(tokenUnits).map(
      ([path, tokens]) => [path, tokens * tokenProfile.messages] as const,
    ),
    ...Object.entries(tokenImageUnits),
  ];
  for (const [path, tokens] of entries) {
    if (/\.skills\[/.test(path)) continue;
    const match = /^messages\[(\d+)\]/.exec(path);
    if (!match) continue;
    const index = Number(match[1]);
    const message = messages[index];
    if (!message) continue;
    const value = tokenMapValue(request, path);
    const part = object(value);
    const origin = object(origins?.[index]) ?? message;
    // Mixed messages are classified per counted part, never per entire turn.
    if (
      message.role === 'tool' ||
      message.role === 'function' ||
      message.role === 'toolResult' ||
      part?.type === 'tool_result'
    ) {
      const name =
        message.name ??
        message.toolName ??
        calls.get(String(message.tool_call_id ?? part?.tool_use_id ?? message.toolCallId)) ??
        '工具结果';
      const wholeResult = ['tool', 'function', 'toolResult'].includes(String(message.role));
      add(
        `result:${name}`,
        'results',
        String(name),
        tokens,
        wholeResult
          ? tokenMapResultText(message.content ?? message.output ?? message)
          : tokenMapPreviewValue(value ?? message),
        wholeResult ? `messages[${index}]` : path,
        index,
      );
    } else if (message.role === 'assistant') {
      if (
        /\.(?:reasoning|reasoning_content|reasoning_details|thinking)(?:$|\[)/.test(path) ||
        part?.type === 'thinking' ||
        part?.type === 'reasoning' ||
        part?.type === 'redacted_thinking'
      ) {
        add(
          `thinking:messages[${index}]`,
          'thinking',
          '模型思考',
          tokens,
          readableReasoning(value),
          path,
          index,
        );
      } else if (
        /\.(?:tool_calls|function_call)(?:$|\[)/.test(path) ||
        ['toolCall', 'tool_call', 'tool_use', 'function_call'].includes(String(part?.type))
      ) {
        const name = object(part?.function)?.name ?? part?.name ?? '工具调用';
        add(`call:${name}`, 'calls', String(name), tokens, value, path, index);
      } else {
        add(
          `output:messages[${index}]`,
          'output',
          '模型正文',
          tokens,
          tokenMapPreviewValue(value),
          path,
          index,
        );
      }
    } else if (origin.role === 'compactionSummary' || origin.role === 'branchSummary') {
      add(
        `summary:messages[${index}]`,
        'system',
        'Pi 压缩与分支摘要',
        tokens,
        tokenMapPreviewValue(value ?? message.summary),
        path,
        index,
      );
    } else if (message.role === 'system' || message.role === 'developer') {
      const text = tokenMapText(value).trimStart();
      const filename = /<project_instructions\b[^>]*\bpath="([^"]+)"/
        .exec(text)?.[1]
        ?.split('/')
        .at(-1);
      const label = /^<(?:project_context|project_instructions)/.test(text)
        ? (filename ?? '项目与记忆')
        : /^<(?:skills|available_skills)/.test(text)
          ? '技能指令'
          : /^<mcp/.test(text)
            ? 'MCP 指令'
            : /^<plugin/.test(text)
              ? '插件指令（内容标记）'
              : '基础系统指令';
      const kind = /^<plugin/.test(text) ? 'plugins' : 'system';
      add(
        `instruction:${path}`,
        kind,
        label,
        tokens,
        tokenMapPreviewValue(value ?? message),
        path,
        index,
      );
    } else {
      const plugin = plugins[index];
      if (plugin)
        add(
          `plugin:${index}:${plugin}`,
          'plugins',
          plugin,
          tokens,
          tokenMapPreviewValue(value ?? message),
          path,
          index,
        );
      else if (message.role === 'user')
        add(
          `user:messages[${index}]`,
          'user',
          '用户输入',
          tokens,
          tokenMapPreviewValue(value),
          path,
          index,
        );
      else
        add(
          `unknown:messages[${index}]`,
          'unknown',
          String(message.role ?? '未知角色'),
          tokens,
          tokenMapPreviewValue(value ?? message),
          path,
          index,
        );
    }
  }
  const ordered = [...blocks.values()].sort((a, b) => a.order - b.order);
  const labelCounts = new Map<string, number>();
  for (const block of ordered) {
    if (block.kind === 'results' || block.kind === 'calls') {
      block.label += ` × ${block.values.size}`;
      continue;
    }
    if (block.kind === 'tools') continue;
    const key = `${block.kind}\0${block.label}`;
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  const seenLabels = new Map<string, number>();
  for (const block of ordered) {
    if (block.kind === 'results' || block.kind === 'calls' || block.kind === 'tools') continue;
    const key = `${block.kind}\0${block.label}`;
    if ((labelCounts.get(key) ?? 0) > 1) {
      const seq = (seenLabels.get(key) ?? 0) + 1;
      seenLabels.set(key, seq);
      block.label = `${block.label} ${seq}`;
    }
  }
  return ordered;
}

// A balanced binary treemap keeps every rectangle proportional, including tiny blocks.
function tokenMapRects<T extends { tokens: number }>(
  items: T[],
  x: number,
  y: number,
  width: number,
  height: number,
): { item: T; x: number; y: number; width: number; height: number }[] {
  const first = items[0];
  if (!first) return [];
  if (items.length === 1) return [{ item: first, x, y, width, height }];
  const total = items.reduce((sum, item) => sum + item.tokens, 0);
  let split = 1;
  let subtotal = first.tokens;
  while (split < items.length - 1) {
    const next = items[split];
    if (!next || Math.abs(subtotal + next.tokens - total / 2) >= Math.abs(subtotal - total / 2))
      break;
    subtotal += next.tokens;
    split++;
  }
  const fraction = subtotal / total;
  return width >= height
    ? [
        ...tokenMapRects(items.slice(0, split), x, y, width * fraction, height),
        ...tokenMapRects(
          items.slice(split),
          x + width * fraction,
          y,
          width * (1 - fraction),
          height,
        ),
      ]
    : [
        ...tokenMapRects(items.slice(0, split), x, y, width, height * fraction),
        ...tokenMapRects(
          items.slice(split),
          x,
          y + height * fraction,
          width,
          height * (1 - fraction),
        ),
      ];
}

export function buildTokenMap(
  request: Record<string, unknown>,
  state: TokenMapState,
  input?: number,
  origins?: Readonly<Record<number, unknown>>,
): HTMLElement {
  const { tokenUnknownImages, tokenUnknownReasoning, tokenProfile, tokenReady, onJumpToPath } =
    state;
  const section = node('section', undefined, 'token-map');
  const heading = node('div', undefined, 'token-map-heading');
  const title = node('h2', '上下文 Token 分布');
  const back = node('button', '返回上一级');
  back.type = 'button';
  back.hidden = true;
  heading.append(title, back);
  section.append(heading);
  const blocks = tokenMapBlocks(request, state, origins);
  if (!blocks.length) {
    if (!tokenReady && !tokenUnknownReasoning.length && !tokenUnknownImages.length) {
      section.append(node('p', '暂无可用的 token 分块估算；切回上下文可继续查看内容。', 'empty'));
      return section;
    }
    const emptyParts: string[] = [];
    if (input !== undefined && input > 0) {
      emptyParts.push(`已知内容 ≈0 token · 实测输入 ${formatTokens(input)} token`);
      emptyParts.push(`未归因用量 ${formatTokens(input)} token`);
    }
    if (tokenUnknownReasoning.length) {
      emptyParts.push(
        `${tokenUnknownReasoning.length} 处加密推理状态 token 未知，未计入面积；是否复用由上游模型决定。`,
      );
    } else if (tokenUnknownImages.length) {
      emptyParts.push(
        `${tokenUnknownImages.length} 张图片 token 未知，未计入面积；暂无已知内容可绘制。`,
      );
    } else {
      emptyParts.push('暂无可用的 token 分块估算；切回上下文可继续查看内容。');
    }
    section.append(node('p', emptyParts.join(' · '), 'empty'));
    return section;
  }
  const known = blocks.reduce((sum, block) => sum + block.tokens, 0);
  const unattributed = input !== undefined && input > known ? input - known : 0;
  const hiddenBaseline = tokenProfile.hidden;
  const summaryParts = [`已知内容 ≈${formatTokens(Math.round(known))} token`];
  if (input !== undefined) summaryParts.push(`实测输入 ${formatTokens(input)} token`);
  if (hiddenBaseline !== null) summaryParts.push(`标定基线 ≈${formatTokens(hiddenBaseline)} token`);
  if (unattributed > 0)
    summaryParts.push(`未归因用量 ${formatTokens(Math.round(unattributed))} token`);
  summaryParts.push(
    '画布按已知内容占比绘制 · 逐层点开查看内容 · 双击最底层块（或 Ctrl+Enter）定位上下文',
  );
  const summary = node('p', summaryParts.join(' · '), 'token-map-summary');
  section.append(summary);
  const categories = [...new Set(blocks.map((block) => block.kind))]
    .map((kind) => ({
      kind,
      tokens: blocks
        .filter((block) => block.kind === kind)
        .reduce((sum, block) => sum + block.tokens, 0),
    }))
    .sort((a, b) => b.tokens - a.tokens);
  const legend = node('div', undefined, 'token-map-legend');
  const legendButtons: HTMLButtonElement[] = [];
  for (const category of categories) {
    const entry = node(
      'button',
      `${tokenMapLabels[category.kind]} · ${((category.tokens / known) * 100).toFixed(1)}%`,
      `token-map-key map-${category.kind}`,
    );
    entry.type = 'button';
    entry.dataset.category = category.kind;
    entry.setAttribute('aria-pressed', 'false');
    entry.addEventListener('click', () => {
      if (selectedKind === category.kind && !selectedBlock) draw(undefined);
      else draw(category.kind);
    });
    legendButtons.push(entry);
    legend.append(entry);
  }
  const layout = node('div', undefined, 'token-map-layout');
  const canvas = node('div', undefined, 'token-map-canvas');
  canvas.setAttribute('aria-label', '按 token 占比排列的上下文块');
  const preview = node('aside', undefined, 'token-map-preview');
  preview.setAttribute('aria-live', 'polite');
  const tiles: HTMLElement[] = [];
  const grouping = (kind: TokenMapKind) => kind === 'results' || kind === 'calls';
  const baseLabel = (label: string) => label.replace(/ × \d+$/, '');
  const compactTokens = (tokens: number) =>
    tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}K` : String(Math.round(tokens));
  const share = (tokens: number) =>
    `≈${formatTokens(Math.round(tokens))} token · 占已知 ${((tokens / known) * 100).toFixed(1)}%`;
  // 数字路径保证调用顺序；同一次结果的内容分段共用自己的累计估算。
  const entries = (block: TokenMapBlock) =>
    [...block.values.keys()]
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
      .map((key, index) => ({
        index: index + 1,
        key,
        value: block.values.get(key),
        tokens: block.tokensByValue.get(key) ?? 0,
      }));
  const showPreview = (
    block: TokenMapBlock,
    entry?: { index: number; value: unknown; tokens: number },
  ) => {
    preview.hidden = false;
    layout.classList.toggle('token-map-browsing', false);
    preview.replaceChildren(
      node('p', tokenMapLabels[block.kind], 'token-map-preview-kind'),
      node('h3', block.label),
      node('p', share(entry?.tokens ?? block.tokens), 'token-map-preview-count'),
    );
    if (entry) {
      preview.append(
        node('p', `第 ${entry.index} 条`, 'token-map-entry-label'),
        node('pre', typeof entry.value === 'string' ? entry.value : textOf(entry.value)),
      );
      return;
    }
    const values = entries(block).map((item) => item.value);
    preview.append(
      node(
        'pre',
        values.map((value) => (typeof value === 'string' ? value : textOf(value))).join('\n\n'),
      ),
    );
  };
  const place = (
    element: HTMLElement,
    rect: { x: number; y: number; width: number; height: number },
    width: number,
    height: number,
  ) => {
    element.style.left = `${(rect.x / width) * 100}%`;
    element.style.top = `${(rect.y / height) * 100}%`;
    element.style.width = `${(rect.width / width) * 100}%`;
    element.style.height = `${(rect.height / height) * 100}%`;
  };
  const sizeClasses = (rect: { width: number; height: number }) => {
    const classes: string[] = [];
    if (rect.width < 115 || rect.height < 68) classes.push('token-map-small');
    if (rect.width < 76 || rect.height < 46) classes.push('token-map-tiny');
    if (rect.width < 36 || rect.height < 26) classes.push('token-map-micro');
    return classes.length ? ` ${classes.join(' ')}` : '';
  };
  let selectedKind: TokenMapKind | undefined;
  let selectedBlock: TokenMapBlock | undefined;
  const draw = (kind?: TokenMapKind, expanded?: TokenMapBlock) => {
    selectedKind = kind;
    selectedBlock = expanded;
    for (const button of legendButtons)
      button.setAttribute('aria-pressed', String(button.dataset.category === kind));
    canvas.replaceChildren();
    preview.replaceChildren();
    preview.hidden = true;
    layout.classList.toggle('token-map-browsing', true);
    tiles.length = 0;
    back.hidden = kind === undefined;
    back.textContent = expanded && kind ? `返回${tokenMapLabels[kind]}` : '返回总览';
    title.textContent = `上下文 Token 分布${kind ? ` · ${tokenMapLabels[kind]}` : ''}${expanded ? ` · ${baseLabel(expanded.label)}` : ''}`;
    if (kind === undefined) {
      for (const rect of tokenMapRects(categories, 0, 0, 1000, 440)) {
        const sizeClass = sizeClasses(rect);
        const button = node(
          'button',
          undefined,
          `token-map-category map-${rect.item.kind}${sizeClass}`,
        );
        button.type = 'button';
        button.dataset.kind = rect.item.kind;
        button.dataset.tokens = String(rect.item.tokens);
        button.title = `${tokenMapLabels[rect.item.kind]} · ${share(rect.item.tokens)}`;
        if (sizeClass.includes('token-map-micro')) button.setAttribute('aria-label', button.title);
        else button.setAttribute('aria-description', share(rect.item.tokens));
        button.append(
          node('strong', tokenMapLabels[rect.item.kind]),
          node('span', `≈${compactTokens(rect.item.tokens)}`),
          node('small', '点击展开', 'token-map-tile-hint'),
        );
        place(button, rect, 1000, 440);
        button.addEventListener('click', () => draw(rect.item.kind));
        canvas.append(button);
      }
      return;
    }
    const matches = blocks.filter((block) => block.kind === kind);
    const orderedMatches =
      kind === 'tools' ||
      kind === 'results' ||
      kind === 'calls' ||
      kind === 'system' ||
      kind === 'unknown'
        ? [...matches].sort((a, b) => b.tokens - a.tokens || a.order - b.order)
        : matches;
    const items = expanded
      ? entries(expanded).map((entry) => ({
          block: expanded,
          entry,
          tokens: entry.tokens,
          label: `${baseLabel(expanded.label)} ${entry.index}`,
        }))
      : orderedMatches.map((block) => ({
          block,
          entry: undefined,
          tokens: block.tokens,
          label: block.label,
        }));
    for (const rect of tokenMapRects<(typeof items)[number]>(items, 0, 0, 1000, 440)) {
      const { block, entry, label } = rect.item;
      const folder = !entry && grouping(block.kind);
      const sizeClass = sizeClasses(rect);
      const button = node('button', undefined, `token-map-tile map-${kind}${sizeClass}`);
      button.type = 'button';
      button.dataset.kind = kind;
      button.dataset.tokens = String(rect.item.tokens);
      button.dataset.key = block.key;
      if (entry) button.dataset.entry = String(entry.index);
      button.title = `${label} · ${share(rect.item.tokens)}`;
      if (sizeClass.includes('token-map-micro')) button.setAttribute('aria-label', button.title);
      else button.setAttribute('aria-description', share(rect.item.tokens));
      if (!folder) button.setAttribute('aria-pressed', 'false');
      button.append(node('strong', label), node('span', `≈${compactTokens(rect.item.tokens)}`));
      if (folder) button.append(node('small', '点击展开', 'token-map-tile-hint'));
      place(button, rect, 1000, 440);
      button.addEventListener('click', () => {
        if (folder) draw(kind, block);
        else {
          for (const tile of tiles) tile.setAttribute('aria-pressed', String(tile === button));
          showPreview(block, entry);
        }
      });
      if (!folder) {
        const locate = () => {
          const path = entry?.key ?? entries(block)[0]?.key;
          if (path) onJumpToPath(path);
        };
        button.title +=
          ' · 双击或 Ctrl+Enter 定位上下文，Alt + ← 返回，Alt + → 前进';
        if (sizeClass.includes('token-map-micro')) button.setAttribute('aria-label', button.title);
        else
          button.setAttribute(
            'aria-description',
            `${share(rect.item.tokens)} · 双击或 Ctrl+Enter 定位上下文，Alt + ← 返回，Alt + → 前进`,
          );
        button.addEventListener('dblclick', locate);
        button.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
          event.preventDefault();
          locate();
        });
      }
      tiles.push(button);
      canvas.append(button);
    }
    const first = items[0];
    if (expanded && first?.entry) {
      tiles[0]?.setAttribute('aria-pressed', 'true');
      showPreview(expanded, first.entry);
    } else if (!expanded && !grouping(kind) && first) {
      tiles[0]?.setAttribute('aria-pressed', 'true');
      showPreview(first.block);
    }
  };
  back.addEventListener('click', () => draw(selectedBlock ? selectedKind : undefined));
  draw(undefined);
  layout.append(canvas, preview);
  const notes = ['按内容类型聚合历史内容；未计入本次新回复和未发送的补显示思考。'];
  if (blocks.some((block) => block.kind === 'user'))
    notes.push('user 角色不等于人工输入；这些记录未保存 Pi 输入来源。');
  if (blocks.some((block) => block.kind === 'plugins' && block.label.includes('推测')))
    notes.push('按文本标记识别的插件输入属于推测；Pi 自定义消息类型会单独标明。');
  if (unattributed > 0 && input !== undefined) {
    const pct = ((unattributed / input) * 100).toFixed(1);
    const baselineDetail =
      hiddenBaseline !== null
        ? unattributed >= hiddenBaseline
          ? `，其中含该后端标定基线 ≈${formatTokens(hiddenBaseline)} token，其余差额 ≈${formatTokens(Math.round(unattributed - hiddenBaseline))} token`
          : `（低于该后端标定基线 ${formatTokens(hiddenBaseline)} token）`
        : '';
    notes.push(
      `未归因用量 ${formatTokens(Math.round(unattributed))} token（占实测输入 ${pct}%${baselineDetail}）；可能包含服务端模板、未标定词表差异、未知推理或图片，已从画布面积剥离且不代表剩余容量。`,
    );
  }
  if (input !== undefined && known > input)
    notes.push(
      `分块估算比实测输入多 ${formatTokens(Math.round(known - input))} token，画布按已知内容估算绘制。`,
    );
  if (input === undefined && (tokenUnknownReasoning.length || tokenUnknownImages.length))
    notes.push('仅绘已知部分，总用量未知；对应请求收到响应 usage 后自动更新实测总量。');
  if (tokenUnknownReasoning.length)
    notes.push(
      `${tokenUnknownReasoning.length} 处加密推理状态 token 未知，未计入面积与占比；是否复用由上游模型决定。`,
    );
  if (tokenUnknownImages.length)
    notes.push(`${tokenUnknownImages.length} 张图片 token 未知，未计入面积与占比。`);
  section.append(legend, layout, node('p', notes.join(' '), 'token-map-note'));
  return section;
}
