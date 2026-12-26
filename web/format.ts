import { agentDisplayLabel, resolveSessionAgent } from './agent-icon.js';
import { canonicalProviderName, t } from './i18n.js';
import type {
  BackendProfile,
  CacheStats,
  HomeSessionRow,
  ModelUsage,
  PiDetail,
  PiSource,
  Summary,
  TokenEstimate,
} from './types.js';

export const noWorkspaceFilter = '__none__';
export const trashRetentionDays = 7;

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function expandPiDetail(result: PiDetail & { compact?: boolean }): PiDetail {
  if (!result.compact || !result.projection) return result;
  const projection = result.projection;
  const path = (projection.path ?? []).map((value) => {
    const entry = object(value);
    if (!entry) throw new Error('Invalid historical entry');
    return { ...entry, data: entry.data ?? entry.raw };
  });
  const projectedEntries = (projection.projectedEntries ?? []).map((value) => {
    const item = object(value);
    const index = item?.sourceIndex;
    if (!item || typeof index !== 'number' || !path[index] || !Array.isArray(item.messages))
      throw new Error('Invalid historical projection');
    const sourceEntry = path[index];
    const data = object(sourceEntry.data);
    const messages = item.messages.map((message: unknown) => {
      if (message !== null) return message;
      if (!data?.message) throw new Error('Invalid historical message');
      return data.message;
    });
    return { sourceEntry, messages };
  });
  projection.path = path;
  projection.projectedEntries = projectedEntries;
  projection.messages = projectedEntries.flatMap((entry) => entry.messages);
  return result;
}

export function titleUnmarkedText(value: string): string {
  return value
    .slice(0, 2000)
    .replace(/^(?:<[^<>]{1,120}>[^<>]*<\/[^<>]{1,120}>\s*)+/u, '')
    .trim();
}

// 记录中的 user 也可能是代理生成的摘要或续跑提示，只用于标题时跳过这些包装。
export function titleUserText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = titleUnmarkedText(value);
  if (
    /^(?:This is an efficiency nudge|⚠️ Context limit reached|\[ACP |The conversation history before this point was compacted into|\[Compressed conversation section\]|\[PI GOAL ACTIVE\b|\[STEWARD (?:ACTIVE|WRAPPING UP)\b|<pi_goal_|<pi_subagents_notice\b|(?:# Conversation|<conversation>)\s*\[User\]:|Attached image\(s\) from tool result:)/u.test(
      text,
    )
  )
    return '';
  return text.replace(/\s+/gu, ' ');
}

export function contextTitleCandidates(messages: unknown): {
  questions: string[];
  goals: string[];
} {
  const questions: string[] = [];
  const goals: string[] = [];
  if (!Array.isArray(messages)) return { questions, goals };
  for (const value of messages) {
    const message = object(value);
    if (message?.role !== 'user') continue;
    const content = message.content;
    const raw = Array.isArray(content)
      ? content
          .filter((part) => ['text', 'input_text'].includes(String(object(part)?.type)))
          .map((part) => String(object(part)?.text ?? '').slice(0, 2000))
          .join(' ')
      : content;
    const text = titleUserText(raw);
    if (text) questions.push(text);
    else if (typeof raw === 'string') {
      const unmarked = titleUnmarkedText(raw);
      // 插件注入的状态块不是用户输入，但它可能带着用户下达的目标，标题只取目标。
      const steward = /^\[STEWARD\b/u.test(unmarked)
        ? unmarked.match(/<objective>\s*([\s\S]*?)\s*<\/objective>/u)?.[1]
        : undefined;
      if (steward) {
        const objective = titleUserText(steward);
        if (objective) goals.push(objective);
      }
      if (!/^\[PI GOAL ACTIVE\b/u.test(unmarked)) continue;
      const objective = unmarked.match(/<untrusted_objective>\s*([^\r\n<]+)/u)?.[1];
      if (objective) goals.push(titleUserText(objective.replace(/^在\s+(?:\/|~\/)\S+\s+/u, '')));
    }
  }
  return { questions, goals };
}

export function recentModel(items: Summary[], source?: PiSource): string | undefined {
  const valid = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0;
  const response = items.find((item) => valid(item.responseModel))?.responseModel;
  if (valid(response)) return response;
  const requested = items.find((item) => valid(item.model))?.model;
  if (valid(requested)) return requested;
  return valid(source?.lastModel) ? source.lastModel : undefined;
}

// 截短深层工作目录，优先保留末尾两段便于辨认项目，完整路径放在悬停提示中。
export function compactWorkspacePath(cwd: string): string {
  if (cwd.length <= 32) return cwd;
  const sep = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return cwd;
  return `…${sep}${parts.slice(-2).join(sep)}`;
}

export function piCaptureLabel(kind: Summary['piCapture']): string {
  if (kind === 'memory') return t('内存会话', 'In-Memory');
  if (kind === 'standalone') return t('Pi 独立调用', 'Pi Standalone');
  return '';
}

export function workspaceFilterLabel(cwd: string): string {
  return cwd === noWorkspaceFilter ? t('未记录路径', 'No Workspace') : cwd;
}

export function formatTrashBadge(data: HomeSessionRow): string {
  const expiresMs = data.expiresAt ? Date.parse(data.expiresAt) : Number.NaN;
  const daysLeft = Number.isFinite(expiresMs)
    ? Math.max(0, Math.ceil((expiresMs - Date.now()) / 86_400_000))
    : trashRetentionDays;
  const expiryText =
    daysLeft > 0 ? t(`剩余 ${daysLeft} 天`, `${daysLeft}d left`) : t('即将清理', 'Expiring soon');
  const agentName = agentDisplayLabel(resolveSessionAgent(data));
  const action =
    data.trashKind === 'pi'
      ? data.piFileArchived
        ? t('Pi 文件已托管，双击原位恢复', 'Pi file archived · double-click to restore in place')
        : t('双击从 Pi 恢复', 'double-click to restore from Pi')
      : data.trashKind === 'dsh'
        ? data.dshFileArchived
          ? t(
              'DSH 会话已托管，双击原位恢复',
              'DSH session archived · double-click to restore in place',
            )
          : t('双击从 DSH 恢复', 'double-click to restore from DSH')
        : data.trashKind === 'agent'
          ? data.localFileArchived?.kind === 'deferred'
            ? t(
                `彻底清空时同步删除 ${agentName}，双击恢复`,
                `sync-deletes ${agentName} on purge · double-click to restore`,
              )
            : data.localFileArchived
              ? t(
                  `${agentName} 记录已托管，双击原位恢复`,
                  `${agentName} archive · double-click to restore in place`,
                )
              : t(`双击从 ${agentName} 恢复`, `double-click to restore from ${agentName}`)
          : t('双击恢复', 'double-click to restore');
  return t(` · ${expiryText}（${action}）`, ` · ${expiryText} (${action})`);
}

export function allFilterKey(
  query: string,
  workspace: string,
  model = '',
  provider = '',
  quickFilter = '',
  agent = '',
): string {
  return JSON.stringify([query, workspace, model, provider, quickFilter, agent]);
}

export function textOf(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value));
}

// 标题预览只读开头一段：正文可能上百万字符，整段 split/压平会让渲染本身变成瓶颈。
const previewHeadLimit = 4096;
export function previewOf(text: string): string {
  if (!text.length) return '';
  const head = text.length > previewHeadLimit ? text.slice(0, previewHeadLimit) : text;
  // 缩略内容只取第一行：整段文本（尤其工具结果）会撑满标题行，折叠状态下反而更难扫。
  const firstLine = (head.split('\n').find((line) => line.trim()) ?? '').trim();
  // JSON 的第一行通常只有一个「{」，没有信息量；这时退回压平后的开头一段。
  const clipped = (firstLine.length >= 20 ? firstLine : head.replace(/\s+/g, ' ').trim()).replace(
    /\s+/g,
    ' ',
  );
  const snippet = `${clipped.slice(0, 120)}${clipped.length > 120 ? '…' : ''}`;
  if (clipped) return t(`${snippet} · ${text.length} 字符`, `${snippet} · ${text.length} chars`);
  return text.length
    ? t(`空白字符 · ${text.length} 字符`, `Whitespace · ${text.length} chars`)
    : '';
}

// 分组标题里的字符数只要数量级：递归累加字符串长度，不必对每条消息做一遍 JSON 序列化。
// 图片按 token 计数（图片块自己显示 token），base64 本体不计入字符，否则一轮的字符数会被图片撑到几万。
const imagePartTypes = ['image', 'image_url', 'input_image'];
export function isImagePart(data: Record<string, unknown> | undefined): boolean {
  return data !== undefined && imagePartTypes.includes(String(data.type));
}

export function messageChars(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).length;
  if (Array.isArray(value))
    return value.reduce<number>((total, item) => total + messageChars(item), 0);
  const data = object(value);
  if (isImagePart(data)) return 0;
  return data
    ? Object.values(data).reduce<number>((total, item) => total + messageChars(item), 0)
    : 0;
}

// 图片按张数单独说明：字符数里不含图片，只有 token 计数看不出到底带了几张。
export function messageImages(value: unknown): number {
  if (Array.isArray(value))
    return value.reduce<number>((total, item) => total + messageImages(item), 0);
  const data = object(value);
  if (!data) return 0;
  const self = isImagePart(data) ? 1 : 0;
  return Object.values(data).reduce<number>((total, item) => total + messageImages(item), self);
}

export function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function cacheStats(usage: unknown): CacheStats {
  const data = object(usage);
  const input = tokenCount(data?.prompt_tokens);
  const output = tokenCount(data?.completion_tokens);
  // Upstreams disagree on where cache hits are reported; take the first field that carries a count.
  const cached = [
    object(data?.prompt_tokens_details)?.cached_tokens,
    data?.prompt_cache_hit_tokens,
    data?.cached_read_tokens,
    data?.cached_tokens,
  ]
    .map(tokenCount)
    .find((value) => value !== undefined);
  const rate =
    input !== undefined && input > 0 && cached !== undefined && cached <= input
      ? (cached / input) * 100
      : undefined;
  return { input, output, cached, rate };
}

export function formatTokens(value: number): string {
  if (value >= 3_000_000_000) return `${(value / 1_000_000_000).toFixed(3)}B`;
  if (value >= 3_000_000) return `${(value / 1_000_000).toFixed(3)}M`;
  return value.toLocaleString('en-US');
}

export function formatAxisNumber(scaled: number): string {
  const fixed =
    scaled >= 100 ? scaled.toFixed(0) : scaled >= 10 ? scaled.toFixed(1) : scaled.toFixed(2);
  return fixed.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
}

export function formatAxisTokens(value: number, axisMax: number): string {
  const rounded = Math.round(value);
  if (rounded === 0) return '0';
  const scale = Math.max(axisMax, rounded);
  if (scale >= 1_000_000_000_000) return `${formatAxisNumber(value / 1_000_000_000_000)}T`;
  if (scale >= 1_000_000_000) return `${formatAxisNumber(value / 1_000_000_000)}B`;
  if (scale >= 1_000_000) return `${formatAxisNumber(value / 1_000_000)}M`;
  if (scale >= 10_000) return `${formatAxisNumber(value / 1_000)}K`;
  return rounded.toLocaleString('en-US');
}

export function formatBytes(value: number | undefined): string {
  if (value === undefined) return t('未知', 'Unknown');
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(2)} KiB`;
  return `${value} B`;
}

export function formatTokenChange(value: number): string {
  return `${value < 0 ? '-' : '+'}${formatTokens(Math.abs(value))}`;
}

export function tokenOrUnknown(value: number | undefined): string {
  return value === undefined ? t('未知', 'Unknown') : formatTokens(value);
}

export function tokenLabel(tokens: number): string {
  return `≈${formatTokens(tokens)} token`;
}

export function blockTokenLabel(tokens: number | undefined): string {
  return tokens === undefined ? '' : `${formatTokens(tokens)} token`;
}

// 口径可以是对象（按后端标定）也可以是一个数（旧服务）；坏值一律退回 1，绝不把 NaN 印到页面上。
export function profileOf(scale: unknown): BackendProfile {
  const factor = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1;
  if (typeof scale === 'number')
    return { hidden: null, messages: factor(scale), tools: factor(scale) };
  const raw = (scale ?? {}) as Record<string, unknown>;
  const hidden = raw.hidden;
  return {
    hidden: typeof hidden === 'number' && Number.isFinite(hidden) && hidden >= 0 ? hidden : null,
    messages: factor(raw.messages),
    tools: factor(raw.tools),
  };
}

export function estimatedContextTokens(estimate: TokenEstimate): number {
  const profile = profileOf(estimate.scale);
  const tools = estimate.units.tools ?? 0;
  const images = Object.values(estimate.imageUnits ?? {}).reduce((sum, count) => sum + count, 0);
  return (
    Math.round(tools * profile.tools) +
    Math.round((estimate.estimated - tools - images) * profile.messages) +
    images
  );
}

export function chipValue(value: unknown): { text: string; full: string } {
  const full = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return { text: full.length > 24 ? `${full.slice(0, 24)}…` : full, full };
}

export function callDescription(value: unknown): string {
  const call = object(value);
  const fn = object(call?.function);
  return `${fn?.name ?? call?.name ?? t('未知工具', 'unknown_tool')}`;
}

// 工具调用的参数可能是 JSON 字符串（OpenAI），也可能已经是对象（pi／Anthropic）。
export function callArguments(value: unknown): unknown {
  const call = object(value);
  const fn = object(call?.function) ?? call;
  const raw = fn?.arguments ?? fn?.input;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

// 标题只展示真正要做的事：bash 显示命令本身，其他工具显示参数对象。
export function callPreview(value: unknown): string {
  const args = callArguments(value);
  const data = object(args);
  const command = data?.command ?? data?.cmd;
  if (typeof command === 'string') return command;
  if (typeof args === 'string') return args;
  return args === undefined ? '' : textOf(args);
}

export function readableReasoning(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(readableReasoning).filter(Boolean).join('\n\n');
  const item = object(value);
  if (
    !item ||
    item.type === 'reasoning.encrypted' ||
    item.type === 'redacted_thinking' ||
    item.redacted === true
  )
    return '';
  return ['thinking', 'text', 'reasoning', 'reasoning_content', 'summary', 'content']
    .map((key) => readableReasoning(item[key]))
    .filter(Boolean)
    .join('\n\n');
}

// 图表分类色直接引用样式表里的主题变量，切换配色主题时无需重绘整张图。
export const CHART_PALETTE = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
  'var(--chart-7)',
] as const;
export const CHART_OTHER_COLOR = 'var(--chart-other)';
export const CHART_TOP_LIMIT = CHART_PALETTE.length;

export const PROVIDER_NAMES: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  'openai-codex': 'OpenAI Codex',
  google: 'Google',
  'google-ai-ultra': 'Google AI Ultra',
  'google-antigravity': 'Google Antigravity',
  'google-gemini-cli': 'Google Gemini CLI',
  'google-vertex': 'Google Vertex',
  deepseek: 'DeepSeek',
  zai: 'Z.AI',
  xai: 'xAI',
  moonshotai: 'Moonshot',
  minimax: 'MiniMax',
  mistral: 'Mistral',
  xiaomi: 'Xiaomi',
  qwen: 'Qwen',
  openrouter: 'OpenRouter',
};

const FRONTEND_MODEL_PROVIDERS: ReadonlyArray<[RegExp, string]> = [
  [/^claude(?:[-_.]|$)/i, 'anthropic'],
  [/^(?:gpt[-_.]|o[134](?:[-_.]|$)|codex(?:[-_.]|$)|chatgpt)/i, 'openai'],
  [/^(?:gemini|gemma)(?:[-_.]|$)/i, 'google'],
  [/^deepseek(?:[-_.]|$)/i, 'deepseek'],
  [/^glm(?:[-_.]|$)/i, 'zai'],
  [/^grok(?:[-_.]|$)/i, 'xai'],
  [/^(?:kimi|moonshot)(?:[-_.]|$)/i, 'moonshotai'],
  [/^minimax(?:[-_.]|$)/i, 'minimax'],
  [/^(?:mistral|codestral|pixtral|ministral)(?:[-_.]|$)/i, 'mistral'],
  [/^mimo(?:[-_.]|$)/i, 'xiaomi'],
  [/^(?:qwen|qwq)(?:[-_.\d]|$)/i, 'qwen'],
];

export function inferRowProvider(row: ModelUsage): string {
  if (typeof row.provider === 'string' && row.provider.trim())
    return canonicalProviderName(row.provider.trim());
  let model = row.model.trim();
  if (model.toLowerCase().startsWith('magpie/') && model.slice(7).includes('/')) {
    model = model.slice(7).trim();
  }
  if (model.toLowerCase().startsWith('group/')) return 'Unknown provider';
  const slash = model.indexOf('/');
  if (slash > 0) {
    const prefix = model.slice(0, slash).trim();
    if (prefix && prefix.toLowerCase() !== 'models') return prefix;
  }
  for (const [pattern, vendor] of FRONTEND_MODEL_PROVIDERS) {
    if (pattern.test(model)) return vendor;
  }
  return 'Unknown provider';
}

export function providerDisplayName(provider: string): string {
  return PROVIDER_NAMES[provider.toLowerCase()] ?? provider;
}

export function formatSessionModelLabel(model: string, provider: string): string {
  return provider ? `${model} · ${providerDisplayName(provider)}` : model;
}

/** Round Y-axis ceiling into 4 clean steps (borrowed from Magpie's ledAxis). */
export function chartAxisTop(max: number): number {
  if (!(max > 0)) return 4;
  const exponent = 10 ** Math.floor(Math.log10(max / 4));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * exponent * 4 >= max) return step * exponent * 4;
  }
  return 10 * exponent * 4;
}

/** Assign each top series a hash-stable color slot so ranks changing never swaps colors. */
export function assignSeriesColors(ids: readonly string[]): Map<string, string> {
  const used: boolean[] = [];
  const colors = new Map<string, string>();
  for (const id of [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    let slot = 0;
    for (const ch of id) slot = (slot * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
    slot %= CHART_PALETTE.length;
    while (used[slot]) slot = (slot + 1) % CHART_PALETTE.length;
    used[slot] = true;
    colors.set(id, CHART_PALETTE[slot] ?? CHART_PALETTE[0]);
  }
  return colors;
}
