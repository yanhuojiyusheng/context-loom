interface Summary {
  id: string;
  sessionId: string;
  createdAt: string;
  model?: string;
  complete: boolean;
  state?: 'in_progress' | 'complete' | 'interrupted';
  usage?: unknown;
  sessionName?: string | null;
  firstUser?: string | null;
}
interface BackendProfile {
  // 基线估算值：只含一句「hi」的请求也要付这么多，和请求内容无关；null = 未实测。
  hidden: number | null;
  // 本地计数 → 该后端口径的系数，消息与工具定义分别标定。
  messages: number;
  tools: number;
}
interface TokenEstimate {
  // 真实后端模型（来自响应），token 估算强依赖它。
  backend: string | null;
  // 新服务返回 { hidden, messages, tools }；旧服务返回一个数（所有块同乘），重启服务后才会变。
  scale: BackendProfile | number;
  units: Record<string, number>;
  estimated: number;
}
interface Detail extends Summary {
  status: number;
  branchId: string | null;
  error: string | null;
  request: { model?: string; messages: Record<string, unknown>[]; tools?: unknown };
  forwardedRequest: unknown;
  response: { complete: boolean; messages: Record<string, unknown>[]; raw: string; usage: unknown };
  tokens?: TokenEstimate;
}
function el(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element: ${id}`);
  return element;
}
const sessionId = new URLSearchParams(location.search).get('session');
const sourceId = new URLSearchParams(location.search).get('source');
interface PiSource {
  id: string;
  sessionId: string;
  path?: string;
  status?: string;
  hidden?: boolean;
  hiddenBaselineEstablished?: boolean;
  conflict?: boolean;
}
interface PiDetail {
  leaves?: string[];
  selectedLeaf?: string;
  projection?: { messages?: unknown[]; diagnostics?: unknown[]; path?: unknown[] };
}
interface PiSyncStatus {
  phase?: string;
  completed?: number;
  failed?: number;
  error?: string | null;
}
let piSources: PiSource[] = [];
let piSourcesAvailable = false;
let piListKey = '';
let piLeaf: string | undefined;
let piDetailSequence = 0;
el('home').hidden = sessionId !== null;
el('session-page').hidden = sessionId === null;
if (sessionId !== null) {
  el('session-title').textContent = sessionId || '未指定会话';
  document.title = `${sessionId || '未指定会话'} · Context Loom`;
}
// pi 的会话标题规则：重命名后的名字，否则首条用户消息；两者都没有才退回会话 ID。
function sessionTitle(items: Summary[], id: string): string {
  const named = items.find((item) => item.sessionName)?.sessionName;
  const first = items.find((item) => item.firstUser)?.firstUser;
  return named || first || id || '未指定会话';
}
function applySessionTitle(items: Summary[]): void {
  if (sessionId === null) return;
  const title = sessionTitle(items, sessionId);
  const heading = el('session-title');
  heading.replaceChildren();
  heading.textContent = title;
  // 标题右侧用括号补上会话 ID：改名或首条消息都会变，只有它是不变的记录标识。
  if (sessionId && sessionId !== title)
    heading.append(node('span', `（${sessionId}）`, 'session-code'));
  document.title = `${title} · Context Loom`;
}
const deleteButton = el('delete') as HTMLButtonElement;
let records: Summary[] = [];
let selected: string | null = null;
let detail: Detail | null = null;
let mode = 'conversation';
let sequence = 0;
let listKey = '';
const sessionsPerPage = 20;
let sessionPage = 0;

async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, options);
  if (!response.ok) throw new Error(`读取失败（${response.status}）`);
  return (response.status === 204 ? null : await response.json()) as T;
}
function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}
function dump(title: string, value: unknown) {
  const box = node('details');
  box.append(
    node('summary', title),
    node('pre', typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
  );
  return box;
}
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value));
}
interface CacheStats {
  input: number | undefined;
  output: number | undefined;
  cached: number | undefined;
  // Percentage 0–100 when the upstream reported both input and cache tokens.
  rate: number | undefined;
}
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function cacheStats(usage: unknown): CacheStats {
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
// 分块 token 由服务端用本地分词器估算，再按真实后端的标定换算；只有 usage 里的总量是实测值。
let tokenUnits: Record<string, number> = {};
let tokenProfile: BackendProfile = { hidden: null, messages: 1, tools: 1 };
// 旧服务只返回一个数，没有按后端标定的基线估算值与工具口径，页面据实说明而不是装作已标定。
let tokenLegacy = false;
let tokenReady = false;
let tokenInput: number | undefined;
function tokenLabel(tokens: number): string {
  return `≈${tokens.toLocaleString('en-US')} token`;
}
function blockTokenLabel(tokens: number | undefined): string {
  return tokens === undefined ? '' : `${tokens.toLocaleString('en-US')} token`;
}
function blockShare(tokens: number | undefined): HTMLElement {
  const share =
    tokens !== undefined && tokenInput !== undefined && tokenInput > 0
      ? `${((tokens / tokenInput) * 100).toFixed(1)}%`
      : '';
  const label = node('span', share, 'block-share');
  label.title = share ? '估算占本次输入 token 的比例' : '';
  return label;
}
// 口径可以是对象（按后端标定）也可以是一个数（旧服务）；坏值一律退回 1，绝不把 NaN 印到页面上。
function profileOf(scale: unknown): BackendProfile {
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

// 内容块与 JSON 路径一一对应；拿不到路径（例如本次响应、图片）就不显示数字。
function unitTokens(path: string | undefined): number | undefined {
  if (path === undefined) return undefined;
  const value = tokenUnits[path];
  if (value === undefined) return undefined;
  const factor =
    path === 'tools' || path.startsWith('tools[') ? tokenProfile.tools : tokenProfile.messages;
  return Math.round(value * factor);
}
// 一条消息的估算值 = 该消息名下所有单元之和（正文分段、思考、工具调用等）。
function messageTokens(indexes: number[]): number | undefined {
  if (!tokenReady) return undefined;
  let total = 0;
  for (const index of indexes) {
    const stem = `messages[${index}]`;
    for (const [path, value] of Object.entries(tokenUnits)) {
      if ((path === stem || path.startsWith(`${stem}.`)) && !/\.skills\[\d+\]$/.test(path))
        total += value;
    }
  }
  return Math.round(total * tokenProfile.messages);
}
const blockLabels: Record<string, string> = {
  text: '文本',
  thinking: '思考',
  call: '工具调用',
  result: '工具结果',
  image: '图片',
  unknown: '未知内容',
  system: '系统提示词',
  skills: 'Skills',
  mcp: 'MCP',
  plugin: '插件消息',
  memory: '记忆／项目指令',
  tools: '工具定义',
};
// A small safe Markdown subset: never interpret model output as HTML.
function renderedContent(text: string): HTMLElement {
  const body = node('div', undefined, 'rendered-content');
  let code: string[] | null = null;
  function inline(parent: HTMLElement, value: string) {
    const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
    let offset = 0;
    for (const match of value.matchAll(pattern)) {
      parent.append(node('span', value.slice(offset, match.index)));
      const isCode = match[0].startsWith('`');
      parent.append(
        node(isCode ? 'code' : 'strong', match[0].slice(isCode ? 1 : 2, isCode ? -1 : -2)),
      );
      offset = match.index + match[0].length;
    }
    parent.append(node('span', value.slice(offset)));
  }
  for (const line of text.split('\n')) {
    if (/^\s*```/.test(line)) {
      if (code === null) code = [];
      else {
        body.append(node('pre', code.join('\n'), 'code-block'));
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
    inline(paragraph, heading?.[2] ?? (bullet ? `• ${bullet[1]}` : line));
    body.append(paragraph);
  }
  if (code !== null) body.append(node('pre', code.join('\n'), 'code-block'));
  return body;
}
function skillsContent(text: string, path?: string): HTMLElement | null {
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
    const item = node('details', undefined, 'tool-item');
    const summary = node('summary');
    const tokens = unitTokens(path === undefined ? undefined : `${path}.skills[${index}]`);
    summary.append(
      blockShare(tokens),
      node('strong', name, 'tool-name'),
      node('span', blockTokenLabel(tokens), 'block-tokens'),
    );
    const body = node('div', undefined, 'tool-body');
    body.tabIndex = 0;
    let raw = false;
    const render = () => {
      item.dataset.view = raw ? 'raw' : 'rendered';
      body.dataset.view = item.dataset.view;
      body.title = raw
        ? '原文 · 双击或按 Enter 返回渲染内容'
        : '渲染内容 · 双击或按 Enter 查看原文';
      body.setAttribute('aria-label', body.title);
      if (raw) {
        body.replaceChildren(node('pre', entry[0]));
      } else {
        const description = /<description>([\s\S]*?)<\/description>/.exec(entry[0])?.[1] ?? '';
        const location = /<location>([\s\S]*?)<\/location>/.exec(entry[0])?.[1] ?? '';
        body.replaceChildren(node('p', description, 'tool-description'), node('p', location));
      }
    };
    const toggle = () => {
      raw = !raw;
      render();
    };
    // A collapsed block shows no content, so the dashed "raw" border would claim a state the page
    // cannot show. Closing the block returns it to the rendered view.
    item.addEventListener('toggle', () => {
      if (item.open || !raw) return;
      raw = false;
      render();
    });
    item.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      event.preventDefault();
      item.open = true;
      toggle();
    });
    body.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && event.target === body) {
        event.preventDefault();
        event.stopPropagation();
        toggle();
      }
    });
    render();
    item.append(summary, body);
    list.append(item);
    offset = entry.index + entry[0].length;
  }
  if (offset < text.length) list.append(node('pre', text.slice(offset)));
  return list;
}
function block(
  kind: string,
  value: unknown,
  description = '',
  rawValue: unknown = value,
  expanded = false,
  tokens?: number,
  path?: string,
) {
  const text = textOf(value);
  const rawText = rawValue === value ? text : textOf(rawValue);
  const box = node('details', undefined, `content-block block-${kind}`);
  // Collapsed by default; only the newest answered turn is opened by render().
  box.open = expanded;
  const summary = node('summary');
  summary.append(
    blockShare(tokens),
    node('span', blockLabels[kind] ?? kind, `badge badge-${kind}`),
    node('span', description, 'block-description'),
    node('span', blockTokenLabel(tokens), 'block-tokens'),
    node(
      'span',
      `${text.length} 字符 · ${text.replace(/\s+/g, ' ').slice(0, 100)}${text.length > 100 ? '…' : ''}`,
      'block-preview',
    ),
  );
  const body = node('div', undefined, 'block-body');
  body.tabIndex = 0;
  let raw = false;
  const renderBody = () => {
    body.dataset.view = raw ? 'raw' : 'rendered';
    box.dataset.view = body.dataset.view;
    body.title = raw ? '原文 · 双击或按 Enter 返回渲染内容' : '渲染内容 · 双击或按 Enter 查看原文';
    body.setAttribute('aria-label', body.title);
    body.replaceChildren(
      raw || typeof value !== 'string'
        ? node('pre', rawText)
        : kind === 'skills'
          ? (skillsContent(text, path) ?? renderedContent(text))
          : renderedContent(text),
    );
  };
  const toggle = () => {
    raw = !raw;
    renderBody();
  };
  // Closing the block hides the content, so the dashed raw border must not survive it.
  box.addEventListener('toggle', () => {
    if (box.open || !raw) return;
    raw = false;
    renderBody();
  });
  summary.addEventListener('dblclick', (event) => {
    event.preventDefault();
    event.stopPropagation();
    // 折叠状态下双击标题：展开并切到原文，否则只能看到虚线边框却没有内容。
    box.open = true;
    toggle();
  });
  body.addEventListener('dblclick', toggle);
  body.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target === body) {
      event.preventDefault();
      toggle();
    }
  });
  renderBody();
  box.append(summary, body);
  return box;
}
// Fields that carry context: every other request field is reported outside the context sequence.
const contextFields = new Set(['messages', 'tools']);
function chipValue(value: unknown): { text: string; full: string } {
  const full = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
  return { text: full.length > 24 ? `${full.slice(0, 24)}…` : full, full };
}
// Request fields that never reach the model as context: one compact line above the context.
function requestMeta(request: object) {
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
  row.append(node('span', '请求参数（不进入上下文）', 'request-meta-label'), ...chips);
  return row;
}
function toolEntry(tool: unknown, index: number, tokens?: number) {
  const call = object(tool);
  const fn = object(call?.function) ?? call;
  const name = String(fn?.name ?? call?.name ?? `工具 ${index + 1}`);
  const description = typeof fn?.description === 'string' ? fn.description : '';
  const item = node('details', undefined, 'tool-item');
  // Collapsed by default: 18 expanded tools make the page ~14k px tall.
  item.open = false;
  const summary = node('summary');
  summary.append(
    blockShare(tokens),
    node('strong', name, 'tool-name'),
    node('span', blockTokenLabel(tokens), 'block-tokens'),
  );
  const body = node('div', undefined, 'tool-body');
  body.tabIndex = 0;
  let raw = false;
  const renderBody = () => {
    body.dataset.view = raw ? 'raw' : 'rendered';
    item.dataset.view = body.dataset.view;
    body.title = raw ? '原文 · 双击或按 Enter 返回渲染内容' : '渲染内容 · 双击或按 Enter 查看原文';
    body.setAttribute('aria-label', body.title);
    if (raw) {
      body.replaceChildren(node('pre', textOf(tool)));
      return;
    }
    const parts: HTMLElement[] = [node('p', description || '无描述', 'tool-description')];
    parts.push(node('pre', textOf(fn?.parameters ?? {}), 'code-block'));
    body.replaceChildren(...parts);
  };
  const toggle = () => {
    raw = !raw;
    renderBody();
  };
  // Closing the block hides the content, so the dashed raw border must not survive it.
  item.addEventListener('toggle', () => {
    if (item.open || !raw) return;
    raw = false;
    renderBody();
  });
  summary.addEventListener('dblclick', (event) => {
    event.preventDefault();
    event.stopPropagation();
    item.open = true;
    toggle();
  });
  body.addEventListener('dblclick', toggle);
  body.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target === body) {
      event.preventDefault();
      toggle();
    }
  });
  renderBody();
  item.append(summary, body);
  return item;
}
// Tool definitions are context too: one block in their request position, one entry per tool.
function toolsBlock(value: unknown) {
  const tools = Array.isArray(value) ? value : [];
  const total = unitTokens('tools');
  const counts = blockTokenLabel(total);
  const box = node('details', undefined, 'content-block block-tools');
  box.open = false;
  const summary = node('summary');
  summary.append(
    blockShare(total),
    node('span', blockLabels.tools, 'badge badge-tools'),
    node('span', `${tools.length} 个工具，按请求顺序`, 'block-description'),
    node('span', counts, 'block-tokens'),
  );
  const body = node('div', undefined, 'tool-list');
  tools.forEach((tool, index) => {
    body.append(toolEntry(tool, index, unitTokens(`tools[${index}]`)));
  });
  box.append(summary, body);
  return box;
}
// A foldable group of messages: one shared shape for the leading instructions and for one turn of
// the conversation. The heading says what the group holds; the messages inside keep their own
// headings and content blocks, so nothing is flattened or reordered.
function groupBlock(
  boxClass: string,
  badgeClass: string,
  label: string,
  description: string,
  opened: boolean,
  fill: (body: HTMLElement) => void,
  tokens?: number,
) {
  const box = node('details', undefined, `content-block ${boxClass}`);
  box.open = opened;
  const summary = node('summary');
  const counts = blockTokenLabel(tokens);
  summary.append(
    blockShare(tokens),
    node('span', label, `badge ${badgeClass}`),
    node('span', description, 'block-description'),
    node('span', counts, 'block-tokens'),
  );
  const body = node('div', undefined, 'fold-list');
  fill(body);
  box.append(summary, body);
  return box;
}
// The leading instructions fold as one unit, like the tool definitions: pi folds every plugin section
// (skills, mcp, memory, project instructions) into the leading system/developer text, so the whole
// prefix is one block on the page.
function instructionsBlock(
  messages: Record<string, unknown>[],
  calls: Map<string, string>,
  lastUser: number,
  tokens?: number,
) {
  const chars = messages.reduce((total, message) => total + textOf(message).length, 0);
  return groupBlock(
    'block-instructions',
    'badge-system',
    '系统指令',
    `${messages.length} 条消息 · ${chars} 字符`,
    false,
    (body) => {
      messages.forEach((message, index) => {
        body.append(renderMessage(message, index, calls, index === lastUser));
      });
    },
    tokens,
  );
}
function userPreview(message: Record<string, unknown>): string {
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
function roundBlock(
  messages: Record<string, unknown>[],
  indexes: number[],
  number: number,
  calls: Map<string, string>,
  lastUser: number,
  opened: boolean,
  reply: Record<string, unknown>[] = [],
  tokens?: number,
) {
  const first = messages[indexes[0] ?? 0] ?? {};
  const chars = indexes.reduce((total, index) => total + textOf(messages[index] ?? {}).length, 0);
  const description = `${userPreview(first)} · ${indexes.length} 条消息 · ${chars} 字符`;
  return groupBlock(
    'block-round',
    'badge-round',
    `第 ${number} 轮`,
    description,
    opened,
    (body) => {
      for (const index of indexes) {
        body.append(renderMessage(messages[index] ?? {}, index, calls, index === lastUser));
      }
      if (!reply.length) return;
      body.append(
        node('div', `本次响应 · ${reply.length} 条消息（下一次请求才进入上下文）`, 'turn-response'),
      );
      reply.forEach((message, position) => {
        body.append(renderMessage(message, messages.length + position, calls, true));
      });
    },
    tokens,
  );
}
function callDescription(value: unknown): string {
  const call = object(value);
  const fn = object(call?.function);
  return `${fn?.name ?? call?.name ?? '未知工具'} · ${call?.id ?? '无 call id'}`;
}
function renderMessage(
  message: Record<string, unknown>,
  index: number,
  calls: Map<string, string>,
  expanded = false,
) {
  const role = String(message.role ?? 'unknown');
  // Raw role names only: pi sends OpenAI-style roles, and a developer message is shown as system.
  const shown = role === 'developer' ? 'system' : role;
  const item = node('article', undefined, 'message');
  item.dataset.role = role;
  const result = role === 'tool' || role === 'function';
  const association = result
    ? `${message.name ?? calls.get(String(message.tool_call_id)) ?? '未知工具'} · ${message.tool_call_id ?? '无 call id'}`
    : '';
  item.append(
    node(
      'h3',
      `${String(index + 1).padStart(2, '0')}  ${shown}${association ? ` ${association}` : ''}`,
    ),
  );
  const base = `messages[${index}]`;
  const add = (
    kind: string,
    value: unknown,
    description = '',
    rawValue: unknown = value,
    path?: string,
  ) => item.append(block(kind, value, description, rawValue, expanded, unitTokens(path), path));
  function content(value: unknown, envelope?: unknown, path?: string) {
    if (Array.isArray(value)) {
      value.forEach((part, position) => {
        content(part, undefined, path === undefined ? undefined : `${path}[${position}]`);
      });
      return;
    }
    if (typeof value === 'string') {
      // Raw view keeps the exact shape the request carried, including a part's JSON envelope.
      const rawValue = envelope ?? value;
      if (role === 'system' || role === 'developer') {
        // Explicit section delimiters only. Untagged plugin additions cannot be attributed.
        const markers =
          /<(skills|available_skills|project_context|project_instructions|mcp|mcp_servers|mcp_instructions|plugin|plugins|plugin_message|plugin_reference)(?:\s+[^<>]*?)?>[\s\S]*?<\/\1>/g;
        let offset = 0;
        let section = 0;
        const sectionPath = () =>
          path === undefined ? undefined : `${path}.sections[${section++}]`;
        for (const match of value.matchAll(markers)) {
          if (match.index > offset)
            add('system', value.slice(offset, match.index), '', undefined, sectionPath());
          const tag = match[1] ?? '';
          const kind = ['skills', 'available_skills'].includes(tag)
            ? 'skills'
            : tag.startsWith('mcp')
              ? 'mcp'
              : tag.startsWith('plugin')
                ? 'plugin'
                : 'memory';
          add(kind, match[0], tag, undefined, sectionPath());
          offset = match.index + match[0].length;
        }
        if (offset < value.length || !value.length)
          add('system', value.slice(offset), '', undefined, sectionPath());
      } else add(result ? 'result' : 'text', value, association, rawValue, path);
      return;
    }
    const part = object(value);
    const type = String(part?.type ?? 'unknown');
    if (type === 'text' && typeof part?.text === 'string') {
      content(part.text, part, path);
      const extra = Object.fromEntries(
        Object.entries(part).filter(([key]) => !['type', 'text'].includes(key)),
      );
      if (Object.keys(extra).length) add('unknown', extra, '文本附加字段');
    } else {
      const kind = ['thinking', 'reasoning', 'redacted_thinking'].includes(type)
        ? 'thinking'
        : ['tool_call', 'tool_use'].includes(type)
          ? 'call'
          : ['tool_result'].includes(type)
            ? 'result'
            : ['image', 'image_url', 'input_image'].includes(type)
              ? 'image'
              : 'unknown';
      add(kind, value, kind === 'call' ? callDescription(value) : type);
    }
  }
  // Reasoning is generated before the visible answer, and JSON members carry no order of their own,
  // so show it first even when an upstream serialized `content` ahead of `reasoning_content`.
  const reasoning = ['reasoning', 'reasoning_content', 'thinking', 'reasoning_details'];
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
    // The heading already shows which call a result answers.
    if (result && (key === 'tool_call_id' || key === 'name')) continue;
    if (key === 'content') {
      if (value !== null) content(value, undefined, `${base}.content`);
    } else if (['reasoning', 'reasoning_content', 'thinking', 'reasoning_details'].includes(key)) {
      add('thinking', value, key, value, `${base}.${key}`);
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
  return item;
}
function render() {
  if (!detail) return;
  // 分块 token 由服务端估算并随响应下发；页面只负责按路径取值和换算。
  const estimate = detail.tokens;
  tokenUnits = estimate?.units ?? {};
  tokenLegacy = typeof estimate?.scale === 'number';
  tokenProfile = profileOf(estimate?.scale);
  tokenReady = Object.keys(tokenUnits).length > 0;
  el('conversation').setAttribute('aria-pressed', String(mode === 'conversation'));
  el('raw').setAttribute('aria-pressed', String(mode === 'raw'));
  el('meta').textContent =
    `${new Date(detail.createdAt).toLocaleString()} · ${detail.request.model ?? '未知模型'} · HTTP ${detail.status} · 分支 ${detail.branchId ?? '未提供'}`;
  const content = el('content');
  content.replaceChildren();
  const state = records.find((item) => item.id === detail?.id)?.state ?? detail.state;
  if (state === 'in_progress') content.append(node('p', '请求进行中，响应尚未完成。', 'note'));
  else if (state === 'interrupted' || !detail.response.complete || detail.error)
    content.append(
      node(
        'p',
        `记录不完整：${detail.error ?? '响应未正常结束或无法完整解析'}。原始响应仍可查看。`,
        'note',
      ),
    );
  const cache = cacheStats(detail.response.usage);
  const input = cache.input;
  tokenInput = input;
  const output = cache.output;
  const cached = cache.cached;
  const rate = cache.rate === undefined ? '未知' : `${cache.rate.toFixed(1)}%`;
  const stats = node('section', undefined, 'request-metadata');
  stats.append(
    node('h2', '本次请求用量'),
    node(
      'p',
      `输入 token：${input ?? '未知'} · 输出 token：${output ?? '未知'} · 缓存命中 token：${cached ?? '未知'} · 缓存命中率：${rate}`,
    ),
  );
  if (estimate) {
    const toolsRaw = estimate.units.tools ?? 0;
    const total =
      Math.round(toolsRaw * tokenProfile.tools) +
      Math.round((estimate.estimated - toolsRaw) * tokenProfile.messages);
    const hidden = tokenProfile.hidden ?? 0;
    const parts = [`分块估算合计 ${tokenLabel(total)}`];
    if (hidden > 0) parts.push(`基线估算值 ≈${hidden.toLocaleString('en-US')} token`);
    if (input !== undefined) {
      const diff = input - total - hidden;
      parts.push(`实测输入 ${input} token`, `残差 ${diff >= 0 ? '+' : ''}${diff} token`);
    }
    stats.append(node('p', parts.join(' · ')));
    stats.append(
      node(
        'p',
        `上游实际后端：${estimate.backend ?? '未知（响应里没有模型名）'}${estimate.backend && detail.request.model ? `（请求里写的是 ${detail.request.model}）` : ''} · 换算 = 本地分词器计数 × 该后端口径（消息 × ${tokenProfile.messages}、工具定义 × ${tokenProfile.tools}）${hidden > 0 ? ` + 基线估算值 ${hidden}` : ''}；系数与基线估算值都是本机实测标定，换上游或换版本要重新量，所以分块值只是估算，总量以 usage 为准。`,
        'muted',
      ),
    );
    stats.append(
      node(
        'p',
        tokenLegacy
          ? 'Loom 服务还在用旧的估算口径（只返回一个系数，没有基线估算值与工具口径），重启服务后才会显示按后端实测标定的数值。'
          : tokenProfile.hidden === null
            ? '这个后端还没标定：本机只量过 gpt-6.1-terra、deepseek-flash、deepseek-v4.1-flash、glm-5.3-flash。未标定的后端按 1:1 估算，残差里既有它自己的基线估算值，也有不同的分词口径。'
            : tokenProfile.hidden > 0
              ? `基线估算来自极小请求：只含一句「hi」时 ${estimate.backend} 报告 ${(tokenProfile.hidden + 1).toLocaleString('en-US')} 个输入 token。差额的具体来源、位置及缓存作用尚未确定。`
              : '这个后端的基线估算值为零；具体分词和模板开销仍取决于上游。',
        'muted',
      ),
    );
  }
  stats.append(
    node(
      'p',
      '以接口返回的 usage 为准；命中率 = 缓存命中 token / 输入 token。接口未提供具体命中内容的位置，不能据此标记某个内容块是否命中。',
      'muted',
    ),
  );
  const meta = requestMeta(detail.request);
  if (meta) content.append(meta);
  content.append(stats);
  if (mode === 'raw') {
    content.append(
      dump('收到的原始请求', detail.request),
      dump('实际转发的请求', detail.forwardedRequest),
      dump('模型输出（解析后）', detail.response.messages),
      dump('原始响应', detail.response.raw),
      dump('用量', detail.response.usage),
    );
    return;
  }
  content.append(
    node(
      'p',
      '按模型实际输入的顺序显示所选请求携带的上下文：工具定义 → 系统指令 → 对话，并追加本次模型回复。请求体里 tools 排在 messages 之后，但服务端先渲染工具定义、再渲染指令、最后才是对话；两侧顺序不一致，所以不能按请求体字段顺序推断。切换请求可查看此前快照；分支和裁剪后的历史不会混合拼接。',
      'note',
    ),
  );
  const calls = new Map<string, string>();
  const received = node('section', undefined, 'message-section');
  const messages = detail.request.messages;
  const toolCount = Array.isArray(detail.request.tools) ? detail.request.tools.length : 0;
  // Model input order, not JSON field order: the serving stack renders tool definitions before the
  // instructions and the conversation. Instruction messages stay first (pi folds them into
  // messages[0]); a system message that appears later in the array keeps its original position.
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
  received.append(
    node(
      'h2',
      `请求上下文 · ${toolCount ? `${toolCount} 个工具 · ` : ''}${messages.length} 条消息${
        rounds.length ? ` · ${rounds.length} 轮对话` : ''
      }`,
    ),
  );
  // Only the newest user turn opens by default; earlier context stays collapsed.
  const lastUser = messages.reduce(
    (last, message, index) => (message.role === 'user' ? index : last),
    -1,
  );
  if (detail.request.tools !== undefined) received.append(toolsBlock(detail.request.tools));
  // The leading instruction run is one foldable block; a system message further down stays in place.
  if (split > 0) {
    const tokens = messageTokens(Array.from({ length: split }, (_, index) => index));
    received.append(instructionsBlock(messages.slice(0, split), calls, lastUser, tokens));
  }
  for (const index of leading) {
    received.append(renderMessage(messages[index] ?? {}, index, calls, index === lastUser));
  }
  const replyMessages = detail.response.messages;
  rounds.forEach((indexes, position) => {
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
      ),
    );
  });
  content.append(received);
  // A request without a user message has no turn to attach the reply to, so it keeps its own section.
  if (!rounds.length && replyMessages.length) {
    const reply = node('section', undefined, 'message-section');
    reply.append(node('h2', `本次响应 · ${replyMessages.length} 条消息`));
    for (const [index, message] of replyMessages.entries())
      reply.append(renderMessage(message, index, calls, true));
    content.append(reply);
  }
}
const SVG_NS = 'http://www.w3.org/2000/svg';
const chartBox = { width: 640, height: 280, top: 28, right: 14, bottom: 44, left: 46 };
function svg<K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] {
  return document.createElementNS(SVG_NS, tag);
}
// A list response from a server older than the list-usage field carries no usage; read each
// request once so the chart still has values instead of drawing nothing.
const usageById = new Map<string, unknown>();
const usagePending = new Set<string>();
async function fillUsage(items: Summary[]) {
  const missing = items.filter(
    (item) =>
      !Object.hasOwn(item, 'usage') && !usageById.has(item.id) && !usagePending.has(item.id),
  );
  if (!missing.length) return;
  for (const item of missing) usagePending.add(item.id);
  await Promise.all(
    missing.map(async (item) => {
      try {
        usageById.set(item.id, (await api<Detail>(`/api/requests/${item.id}`)).response.usage);
      } catch {
        usageById.set(item.id, null);
      } finally {
        usagePending.delete(item.id);
      }
    }),
  );
  renderChart();
}
function renderOverview(items: Summary[], stats: CacheStats[], home = false) {
  const section = el(home ? 'home-overview' : 'session-overview');
  section.replaceChildren(node('h2', home ? '所有会话总览' : '会话总览'));
  const grid = node('div', undefined, 'overview-grid');
  const metric = (label: string, value: string, count: number) => {
    const card = node('div', undefined, 'overview-metric');
    card.append(
      node('span', label, 'overview-label'),
      node('strong', value, 'overview-value'),
      node('small', `${count}/${items.length} 次请求有数据`, 'overview-coverage'),
    );
    grid.append(card);
  };
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  const format = (values: number[]) =>
    values.length ? sum(values).toLocaleString('en-US') : '未知';
  const input = stats.flatMap((stat) => (stat.input === undefined ? [] : [stat.input]));
  const output = stats.flatMap((stat) => (stat.output === undefined ? [] : [stat.output]));
  const totals = stats.flatMap((stat) =>
    stat.input === undefined || stat.output === undefined ? [] : [stat.input + stat.output],
  );
  const paired = stats.filter(
    (stat) => stat.input !== undefined && stat.cached !== undefined && stat.cached <= stat.input,
  );
  const cached = paired.map((stat) => stat.cached ?? 0);
  const pairedInput = sum(paired.map((stat) => stat.input ?? 0));
  metric('输入 token', format(input), input.length);
  metric('输出 token', format(output), output.length);
  metric('总 token', format(totals), totals.length);
  metric('缓存命中 token', format(cached), cached.length);
  metric(
    '总缓存命中率',
    pairedInput > 0 ? `${((sum(cached) / pairedInput) * 100).toFixed(1)}%` : '未知',
    paired.length,
  );
  section.append(
    grid,
    node(
      'p',
      `共 ${items.length} 次请求；总量为各次请求累计，历史上下文会重复计入。缓存命中率按有完整缓存数据的输入 token 加权。`,
      'muted overview-hint',
    ),
  );
}
// One point per request, oldest first, so the plot reads left to right like the conversation grew.
function renderChart(retry = true) {
  const section = el('cache-chart');
  const items = currentRecords().reverse();
  const stats = items.map((item) =>
    cacheStats(Object.hasOwn(item, 'usage') ? item.usage : usageById.get(item.id)),
  );
  renderOverview(items, stats);
  section.replaceChildren(node('h2', `缓存命中率走势 · ${items.length} 次请求`));
  if (!items.length) {
    section.append(node('p', '此会话暂无请求记录。', 'muted'));
    return;
  }
  void fillUsage(items);
  // The plot fills the column; measuring the real width keeps axis text at its own size.
  const measured = Math.round(section.clientWidth);
  const width = measured > 0 ? measured : chartBox.width;
  const innerWidth = width - chartBox.left - chartBox.right;
  const innerHeight = chartBox.height - chartBox.top - chartBox.bottom;
  const x = (index: number) =>
    chartBox.left +
    (items.length === 1 ? innerWidth / 2 : (index / (items.length - 1)) * innerWidth);
  const y = (percent: number) => chartBox.top + (1 - percent / 100) * innerHeight;
  const chart = svg('svg');
  chart.setAttribute('class', 'chart');
  chart.setAttribute('viewBox', `0 0 ${width} ${chartBox.height}`);
  chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', `缓存命中率走势，共 ${items.length} 次请求`);
  for (const percent of [100, 75, 50, 25, 0]) {
    const grid = svg('line');
    grid.setAttribute('class', 'chart-grid');
    grid.setAttribute('x1', String(chartBox.left));
    grid.setAttribute('x2', String(width - chartBox.right));
    grid.setAttribute('y1', String(y(percent)));
    grid.setAttribute('y2', String(y(percent)));
    const label = svg('text');
    label.setAttribute('class', 'chart-axis-label');
    label.setAttribute('x', String(chartBox.left - 8));
    label.setAttribute('y', String(y(percent) + 4));
    label.setAttribute('text-anchor', 'end');
    label.textContent = `${percent}%`;
    chart.append(grid, label);
  }
  // Y is the hit rate; the x axis carries request numbers plus the wall clock at both ends.
  const yTitle = svg('text');
  yTitle.setAttribute('class', 'chart-axis-label');
  yTitle.setAttribute('x', String(chartBox.left - 8));
  yTitle.setAttribute('y', String(chartBox.top - 10));
  yTitle.setAttribute('text-anchor', 'end');
  yTitle.textContent = '命中率';
  chart.append(yTitle);
  // Thin the tick labels so they stay readable when a session grows long.
  const step = Math.max(1, Math.ceil(items.length / 12));
  items.forEach((_item, index) => {
    if (index % step !== 0 && index !== items.length - 1) return;
    const tick = svg('text');
    tick.setAttribute('class', 'chart-axis-label');
    tick.setAttribute('x', String(x(index)));
    tick.setAttribute('y', String(chartBox.height - 28));
    tick.setAttribute('text-anchor', 'middle');
    tick.textContent = String(index + 1);
    chart.append(tick);
  });
  // The range in wall-clock time, so a session's span is readable at a glance.
  const clock = (value: string) => {
    const at = new Date(value);
    const pad = (part: number) => String(part).padStart(2, '0');
    return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  };
  for (const [edge, anchor] of [
    ['first', 'start'],
    ['last', 'end'],
  ] as const) {
    const source = edge === 'first' ? items[0] : items[items.length - 1];
    if (!source) continue;
    const label = svg('text');
    label.setAttribute('class', 'chart-axis-label');
    label.setAttribute('x', String(edge === 'first' ? chartBox.left : width - chartBox.right));
    label.setAttribute('y', String(chartBox.height - 6));
    label.setAttribute('text-anchor', anchor);
    label.textContent = clock(source.createdAt);
    chart.append(label);
  }
  const plotted: { item: Summary; index: number; rate: number }[] = [];
  items.forEach((item, index) => {
    const rate = stats[index]?.rate;
    if (rate === undefined) return;
    plotted.push({ item, index, rate });
  });
  // One line per unbroken run: requests without usage leave a gap instead of being interpolated.
  let run: string[] = [];
  const flush = () => {
    if (run.length > 1) {
      const line = svg('polyline');
      line.setAttribute('class', 'chart-line');
      line.setAttribute('points', run.join(' '));
      chart.append(line);
    }
    run = [];
  };
  plotted.forEach((point, order) => {
    const previous = plotted[order - 1];
    if (previous !== undefined && point.index !== previous.index + 1) flush();
    run.push(`${x(point.index)},${y(point.rate)}`);
  });
  flush();
  // A drop of 5 points or more against the previous measured request is a dip worth pointing at.
  plotted.forEach((point, order) => {
    const previous = plotted[order - 1];
    const dip = previous !== undefined && point.rate <= previous.rate - 5;
    if (dip) {
      const drop = svg('line');
      drop.setAttribute('class', 'chart-drop');
      drop.setAttribute('x1', String(x(point.index)));
      drop.setAttribute('x2', String(x(point.index)));
      drop.setAttribute('y1', String(y(point.rate)));
      drop.setAttribute('y2', String(y(0)));
      chart.append(drop);
    }
    const dot = svg('circle');
    dot.setAttribute(
      'class',
      `chart-dot${dip ? ' dip' : ''}${point.item.id === selected ? ' selected' : ''}${point.item.complete ? '' : ' incomplete'}`,
    );
    dot.setAttribute('cx', String(x(point.index)));
    dot.setAttribute('cy', String(y(point.rate)));
    dot.setAttribute('r', point.item.id === selected ? '5' : dip ? '3.5' : '2.5');
    dot.dataset.id = point.item.id;
    dot.setAttribute('tabindex', '0');
    const title = svg('title');
    title.textContent = `${point.index + 1}. ${new Date(point.item.createdAt).toLocaleString()} · ${point.item.model ?? '未知模型'}${point.item.complete ? '' : ' · 记录残缺'}${dip ? ' · 掉点' : ''} · 命中率 ${point.rate.toFixed(1)}% · 输入 ${stats[point.index]?.input ?? '未知'} · 缓存 ${stats[point.index]?.cached ?? '未知'}`;
    dot.append(title);
    dot.addEventListener('click', () => void select(point.item.id));
    dot.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      void select(point.item.id);
    });
    chart.append(dot);
  });
  section.append(
    chart,
    node(
      'p',
      '折线连接相邻两次请求的实测命中率，上游没返回缓存 token 的请求不画点、折线在缺口处断开；命中率比上一次低 5 个百分点以上记为掉点（暖色实心点 + 同色虚线指向 0%）。点选圆点查看那次请求，残缺记录的圆点用虚线边框。',
      'muted chart-hint',
    ),
  );
  // The first measurement runs before the page grows a scrollbar; re-measure once it settles.
  if (
    retry &&
    measured > 0 &&
    typeof requestAnimationFrame === 'function' &&
    Math.round(section.clientWidth) !== width
  )
    requestAnimationFrame(() => {
      if (Math.round(section.clientWidth) !== width) renderChart(false);
    });
}
// Keep the plot as wide as its column when the window is resized.
if (typeof window !== 'undefined') window.addEventListener('resize', () => renderChart());
async function select(id: string) {
  selected = id;
  const version = ++sequence;
  deleteButton.disabled = true;
  renderChart();
  try {
    const next = await api<Detail>(`/api/requests/${id}`);
    if (version !== sequence) return;
    detail = next;
    render();
    deleteButton.disabled = detail.id !== selected;
  } catch (error) {
    if (version === sequence) showError(error);
  }
}
function currentPiSource(): PiSource | undefined {
  const matches = piSources.filter((source) => source.sessionId === sessionId);
  return sourceId
    ? matches.find((source) => source.id === sourceId)
    : matches.length === 1 && !matches[0]?.conflict
      ? matches[0]
      : undefined;
}
function currentRecords(): Summary[] {
  const matches = piSources.filter((source) => source.sessionId === sessionId);
  const conflict = matches.length > 1 || matches.some((source) => source.conflict);
  return sourceId &&
    (!piSourcesAvailable || matches.length !== 1 || conflict || matches[0]?.id !== sourceId)
    ? []
    : records.filter((record) => record.sessionId === sessionId);
}
function piActionButton(label: string, source: PiSource, action: string): HTMLButtonElement {
  const button = node('button', label);
  button.type = 'button';
  button.addEventListener('click', async () => {
    if (
      action === 'delete-missing' &&
      !confirm(
        '确认清理此已消失来源？将删除此来源的导入历史及可确定归属的 Loom 实际请求；pi 源文件不会被删除。此操作不可撤销。',
      )
    )
      return;
    try {
      await api(`/api/pi/sessions/${encodeURIComponent(source.id)}/${action}`, {
        method: 'POST',
        ...(action === 'delete-missing'
          ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ confirm: true }),
            }
          : {}),
      });
      if (action === 'delete-missing') {
        // 清理后该会话已不存在，留在原地址会看到空页；回到列表并保留其他会话。
        if (source.sessionId === sessionId) {
          location.href = '/';
          return;
        }
        await refresh();
      }
      await refreshPi();
    } catch (error) {
      showError(error);
    }
  });
  return button;
}
function renderPiSync(status: PiSyncStatus | null) {
  const panel = el('pi-sync');
  panel.replaceChildren(node('strong', 'pi 历史同步'));
  const phase: Record<string, string> = { idle: '已完成', scanning: '扫描中', importing: '导入中' };
  panel.append(
    node(
      'span',
      status
        ? `${phase[status.phase ?? ''] ?? status.phase ?? '未知'} · 已完成 ${status.completed ?? 0} · 失败 ${status.failed ?? 0}${status.error ? ` · ${status.error}` : ''}`
        : '同步状态不可用',
    ),
  );
  for (const [label, mode] of [
    ['立即同步', 'all'],
    ['重试失败', 'failed'],
  ]) {
    const button = node('button', label);
    button.type = 'button';
    button.addEventListener('click', async () => {
      try {
        await api('/api/pi/sync', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode }),
        });
        await refreshPi();
      } catch (error) {
        showError(error);
      }
    });
    panel.append(button);
  }
  for (const source of piSources.filter((item) => item.hidden)) {
    const row = node('div', undefined, 'pi-hidden');
    row.append(
      node('span', `已隐藏：${source.sessionId} · ${source.path ?? source.id}`),
      piActionButton('恢复', source, 'restore'),
    );
    if (source.hiddenBaselineEstablished === false)
      row.append(node('span', '无法确认隐藏时的文件水位，请手动恢复。', 'pi-warning'));
    panel.append(row);
  }
}
async function renderPiHistory() {
  const panel = el('pi-history');
  const source = currentPiSource();
  const version = ++piDetailSequence;
  panel.replaceChildren();
  if (!source || source.hidden) return;
  panel.append(
    node('h2', 'pi 历史对话'),
    node(
      'p',
      `来源：${source.path ?? source.id}。历史内容来自 pi，不代表实际发送的完整请求。`,
      'muted',
    ),
  );
  if (source.conflict || piSources.filter((item) => item.sessionId === source.sessionId).length > 1)
    panel.append(node('p', '会话 ID 冲突：来源已隔离，实际请求归属不确定。', 'pi-warning'));
  if (source.status && source.status !== 'available' && source.status !== 'active')
    panel.append(node('p', `来源状态：${source.status}；历史可能不完整。`, 'pi-warning'));
  panel.append(piActionButton('隐藏会话', source, 'hide'));
  if (source.status === 'missing') {
    panel.append(
      node(
        'p',
        '来源文件可能已删除或移出受管目录。确认清理将删除导入历史和可确定归属的实际请求，保留 pi 源文件。',
        'pi-warning',
      ),
      piActionButton('确认清理已消失来源', source, 'delete-missing'),
    );
  }
  try {
    const query = piLeaf === undefined ? '' : `?leaf=${encodeURIComponent(piLeaf)}`;
    const result = await api<PiDetail>(`/api/pi/sessions/${encodeURIComponent(source.id)}${query}`);
    if (version !== piDetailSequence) return;
    const leaves = Array.isArray(result.leaves) ? result.leaves : [];
    if (leaves.length) {
      const selector = node('select');
      selector.setAttribute('aria-label', '历史分支');
      for (const leaf of leaves) {
        const option = node('option', leaf);
        option.value = leaf;
        selector.append(option);
      }
      selector.value = piLeaf ?? result.selectedLeaf ?? leaves[leaves.length - 1] ?? '';
      selector.addEventListener('change', () => {
        piLeaf = selector.value;
        void renderPiHistory();
      });
      panel.append(node('label', '历史分支 '), selector);
    }
    const projection = result.projection;
    for (const message of projection?.messages ?? []) {
      const value = object(message);
      const item = node('article', undefined, 'pi-message');
      item.append(
        node('strong', typeof value?.role === 'string' ? value.role : '历史条目'),
        node('pre', textOf(value?.content ?? message)),
      );
      if (value?.usage !== undefined)
        item.append(node('p', `历史用量（来自 pi）：${textOf(value.usage)}`, 'muted'));
      panel.append(item);
    }
    if (projection?.diagnostics?.length) panel.append(dump('历史投影提示', projection.diagnostics));
    if (projection?.path?.length) panel.append(dump('原始历史条目（含未知类型）', projection.path));
  } catch (error) {
    if (version === piDetailSequence)
      panel.append(
        node(
          'p',
          `历史读取失败：${error instanceof Error ? error.message : String(error)}`,
          'pi-warning',
        ),
      );
  }
}
async function refreshPi() {
  const [sourcesResult, syncResult] = await Promise.allSettled([
    api<PiSource[]>('/api/pi/sessions'),
    api<PiSyncStatus>('/api/pi/sync'),
  ]);
  const previous = `${piSourcesAvailable}:${piListKey}`;
  if (sourcesResult.status === 'fulfilled' && Array.isArray(sourcesResult.value)) {
    piSources = sourcesResult.value;
    piSourcesAvailable = true;
    piListKey = JSON.stringify(piSources);
  }
  renderPiSync(syncResult.status === 'fulfilled' ? syncResult.value : null);
  if (sourcesResult.status === 'rejected')
    el('pi-sync').append(node('p', 'pi 历史来源读取失败；现有请求仍可查看。', 'pi-warning'));
  if (previous !== `${piSourcesAvailable}:${piListKey}`) renderList();
  if (sessionId !== null) await renderPiHistory();
}
function renderList() {
  if (sessionId === null) {
    const sessions = new Map<string, Summary[]>();
    for (const record of records) {
      const items = sessions.get(record.sessionId) ?? [];
      items.push(record);
      sessions.set(record.sessionId, items);
    }
    for (const source of piSources) {
      const peers = piSources.filter((item) => item.sessionId === source.sessionId);
      if (source.hidden && peers.length === 1) sessions.delete(source.sessionId);
      else if (
        !source.hidden &&
        peers.length === 1 &&
        !source.conflict &&
        !sessions.has(source.sessionId)
      )
        sessions.set(source.sessionId, []);
    }
    const isolated = piSources.filter(
      (source) =>
        !source.hidden &&
        (source.conflict ||
          piSources.filter((item) => item.sessionId === source.sessionId).length > 1),
    );
    const rows: { id: string; items: Summary[]; source: PiSource | undefined }[] = [
      ...Array.from(sessions, ([id, items]) => ({
        id,
        items,
        source: piSources.find(
          (source) =>
            source.sessionId === id &&
            !source.hidden &&
            !source.conflict &&
            !isolated.includes(source),
        ),
      })),
      ...isolated.map((source) => ({ id: source.sessionId, items: [], source })),
    ];
    renderOverview(
      records,
      records.map((item) => cacheStats(item.usage)),
      true,
    );
    el('session-count').textContent = `${rows.length} 个会话`;
    const list = el('sessions');
    list.replaceChildren();
    const pages = Math.max(1, Math.ceil(rows.length / sessionsPerPage));
    sessionPage = Math.min(sessionPage, pages - 1);
    const visible = rows.slice(sessionPage * sessionsPerPage, (sessionPage + 1) * sessionsPerPage);
    for (const { id, items, source } of visible) {
      const latest = items[0];
      const row = node('tr', undefined, 'session-row');
      const link = node('a', sessionTitle(items, id), 'session-link');
      link.href = `/?session=${encodeURIComponent(id)}${source ? `&source=${encodeURIComponent(source.id)}` : ''}`;
      link.title = id;
      const title = node('td');
      title.append(link);
      if (source)
        title.append(
          node(
            'small',
            ` · pi 来源：${source.path ?? source.id}${isolated.includes(source) ? '（冲突，归属不确定）' : ''}`,
            'session-coverage',
          ),
        );
      else if (isolated.some((item) => item.sessionId === id))
        title.append(node('small', ' · 实际请求归属不确定', 'session-coverage'));
      const totals = items.flatMap((item) => {
        const { input, output } = cacheStats(item.usage);
        return input === undefined || output === undefined ? [] : [input + output];
      });
      const sum = totals.reduce((total, value) => total + value, 0);
      const tokenCell = node('td', totals.length ? sum.toLocaleString('en-US') : '未知');
      tokenCell.title = `输入与输出之和；${totals.length}/${items.length} 次请求有完整用量，历史上下文重复计入。`;
      if (totals.length && totals.length < items.length)
        tokenCell.append(node('small', `（${totals.length}/${items.length}）`, 'session-coverage'));
      row.append(
        title,
        node('td', String(items.length)),
        tokenCell,
        node('td', latest?.model ?? '—'),
        node('td', latest ? new Date(latest.createdAt).toLocaleString() : '—'),
      );
      list.append(row);
    }
    if (!rows.length) {
      const row = node('tr');
      const cell = node(
        'td',
        '暂无会话。使用 Context Loom 扩展运行 pi，响应结束后会自动显示。',
        'empty',
      );
      cell.setAttribute('colspan', '5');
      row.append(cell);
      list.append(row);
    }
    const pagination = el('session-pagination');
    pagination.replaceChildren();
    if (rows.length > sessionsPerPage) {
      const previous = node('button', '上一页');
      previous.type = 'button';
      previous.disabled = sessionPage === 0;
      previous.addEventListener('click', () => {
        sessionPage--;
        renderList();
      });
      const next = node('button', '下一页');
      next.type = 'button';
      next.disabled = sessionPage === pages - 1;
      next.addEventListener('click', () => {
        sessionPage++;
        renderList();
      });
      pagination.append(previous, node('span', `第 ${sessionPage + 1} / ${pages} 页`), next);
    }
    return;
  }
  const items = currentRecords();
  applySessionTitle(items);
  const requestList = el('request-list');
  requestList.replaceChildren(node('h2', '实际捕获的请求记录'));
  for (const item of items) {
    const state =
      item.state === 'in_progress'
        ? '进行中'
        : item.state === 'interrupted'
          ? '已中断'
          : item.complete
            ? '已完成'
            : '记录残缺';
    const button = node(
      'button',
      `${new Date(item.createdAt).toLocaleString()} · ${item.model ?? '未知模型'} · ${state}`,
      'request-item',
    );
    button.type = 'button';
    button.setAttribute('aria-pressed', String(item.id === selected));
    button.addEventListener('click', () => void select(item.id));
    requestList.append(button);
  }
  renderChart();
  if (!items.some((record) => record.id === selected)) {
    if (items[0]) void select(items[0].id);
    else {
      sequence++;
      selected = null;
      detail = null;
      deleteButton.disabled = true;
      el('meta').textContent = '';
      el('content').replaceChildren(
        node(
          'div',
          '此会话暂无请求记录，可能尚未记录或已被删除。可返回首页查看其他会话。',
          'empty',
        ),
      );
    }
  }
}
function showError(error: unknown) {
  el('connection').textContent = '连接或读取失败';
  el('warning').hidden = false;
  el('warning').textContent = error instanceof Error ? error.message : String(error);
}
async function refresh() {
  try {
    const [next, status] = await Promise.all([
      api<Summary[]>('/api/requests'),
      api<{
        warnings?: string[];
        storage?: { pending: number; pendingBytes: number; error: string | null; missing: number };
      }>('/api/status'),
    ]);
    el('connection').textContent = '本地已连接 · 每 2 秒更新';
    const messages = [...(status.warnings ?? [])];
    const storage = status.storage;
    if (storage?.pending)
      messages.push(`待写入：${storage.pending} 条，${storage.pendingBytes} 字节`);
    if (storage?.error) messages.push(`存储失败：${storage.error}`);
    if (storage?.missing) messages.push(`记录可能缺失：${storage.missing} 条`);
    el('warning').hidden = messages.length === 0;
    el('warning').textContent = messages.join('\n');
    const key = JSON.stringify(next);
    if (key === listKey) return;
    const previousSelected = records.find((record) => record.id === selected);
    const followingLatest =
      !selected || selected === records.find((record) => record.sessionId === sessionId)?.id;
    records = next;
    listKey = key;
    if (followingLatest) selected = null;
    renderList();
    if (
      !followingLatest &&
      selected &&
      JSON.stringify(previousSelected) !== JSON.stringify(next.find((item) => item.id === selected))
    )
      void select(selected);
  } catch (error) {
    showError(error);
  }
}
el('conversation').addEventListener('click', () => {
  mode = 'conversation';
  render();
});
el('raw').addEventListener('click', () => {
  mode = 'raw';
  render();
});
deleteButton.addEventListener('click', async () => {
  if (!detail || detail.id !== selected || deleteButton.disabled) return;
  const id = detail.id;
  if (!confirm('删除此请求记录？其他请求快照中仍可能包含相同历史内容。')) return;
  try {
    await api<null>(`/api/requests/${id}`, { method: 'DELETE' });
    await refresh();
  } catch (error) {
    showError(error);
  }
});
async function poll() {
  await refresh();
  await refreshPi();
  setTimeout(poll, 2000);
}
void poll();
