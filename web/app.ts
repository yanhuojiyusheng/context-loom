interface Summary {
  id: string;
  sessionId: string;
  createdAt: string;
  model?: string;
  complete: boolean;
}
interface Detail extends Summary {
  status: number;
  branchId: string | null;
  error: string | null;
  request: { model?: string; messages: Record<string, unknown>[]; tools?: unknown };
  forwardedRequest: unknown;
  response: { complete: boolean; messages: Record<string, unknown>[]; raw: string; usage: unknown };
}
function el(id: string): HTMLElement {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element: ${id}`);
  return element;
}
const sessionId = new URLSearchParams(location.search).get('session');
el('home').hidden = sessionId !== null;
el('session-page').hidden = sessionId === null;
if (sessionId !== null) {
  el('session-title').textContent = sessionId || '未指定会话';
  document.title = `${sessionId || '未指定会话'} · Context Loom`;
}
const deleteButton = el('delete') as HTMLButtonElement;
let records: Summary[] = [];
let selected: string | null = null;
let detail: Detail | null = null;
let mode = 'conversation';
let sequence = 0;
let listKey = '';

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
function block(
  kind: string,
  value: unknown,
  description = '',
  rawValue: unknown = value,
  expanded = false,
) {
  const text = textOf(value);
  const rawText = rawValue === value ? text : textOf(rawValue);
  const box = node('details', undefined, `content-block block-${kind}`);
  // Collapsed by default; only the newest answered turn is opened by render().
  box.open = expanded;
  const summary = node('summary');
  summary.append(
    node('span', blockLabels[kind] ?? kind, `badge badge-${kind}`),
    node('span', description, 'block-description'),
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
      raw || typeof value !== 'string' ? node('pre', rawText) : renderedContent(text),
    );
  };
  const toggle = () => {
    raw = !raw;
    renderBody();
  };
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
function toolEntry(tool: unknown, index: number) {
  const call = object(tool);
  const fn = object(call?.function) ?? call;
  const name = String(fn?.name ?? call?.name ?? `工具 ${index + 1}`);
  const description = typeof fn?.description === 'string' ? fn.description : '';
  const item = node('details', undefined, 'tool-item');
  // Collapsed by default: 18 expanded tools make the page ~14k px tall.
  item.open = false;
  const summary = node('summary');
  summary.append(node('strong', name, 'tool-name'));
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
  const box = node('details', undefined, 'content-block block-tools');
  box.open = false;
  const summary = node('summary');
  summary.append(
    node('span', blockLabels.tools, 'badge badge-tools'),
    node('span', `${tools.length} 个工具，按请求顺序`, 'block-description'),
  );
  const body = node('div', undefined, 'tool-list');
  tools.forEach((tool, index) => {
    body.append(toolEntry(tool, index));
  });
  box.append(summary, body);
  return box;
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
  const add = (kind: string, value: unknown, description = '', rawValue: unknown = value) =>
    item.append(block(kind, value, description, rawValue, expanded));
  function content(value: unknown, envelope?: unknown) {
    if (Array.isArray(value)) {
      for (const part of value) content(part);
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
        for (const match of value.matchAll(markers)) {
          if (match.index > offset) add('system', value.slice(offset, match.index));
          const tag = match[1] ?? '';
          const kind = ['skills', 'available_skills'].includes(tag)
            ? 'skills'
            : tag.startsWith('mcp')
              ? 'mcp'
              : tag.startsWith('plugin')
                ? 'plugin'
                : 'memory';
          add(kind, match[0], tag);
          offset = match.index + match[0].length;
        }
        if (offset < value.length || !value.length) add('system', value.slice(offset));
      } else add(result ? 'result' : 'text', value, association, rawValue);
      return;
    }
    const part = object(value);
    const type = String(part?.type ?? 'unknown');
    if (type === 'text' && typeof part?.text === 'string') {
      content(part.text, part);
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
      if (value !== null) content(value);
    } else if (['reasoning', 'reasoning_content', 'thinking', 'reasoning_details'].includes(key)) {
      add('thinking', value, key);
    } else if (key === 'tool_calls' && Array.isArray(value)) {
      for (const call of value) {
        add('call', call, callDescription(call));
        const data = object(call);
        const name = object(data?.function)?.name ?? data?.name;
        if (typeof data?.id === 'string' && typeof name === 'string') calls.set(data.id, name);
      }
    } else if (key === 'function_call') {
      add('call', value, callDescription(value));
    } else {
      add('unknown', value, key);
    }
  }
  return item;
}
function render() {
  if (!detail) return;
  el('conversation').setAttribute('aria-pressed', String(mode === 'conversation'));
  el('raw').setAttribute('aria-pressed', String(mode === 'raw'));
  el('meta').textContent =
    `${new Date(detail.createdAt).toLocaleString()} · ${detail.request.model ?? '未知模型'} · HTTP ${detail.status} · 分支 ${detail.branchId ?? '未提供'}`;
  const content = el('content');
  content.replaceChildren();
  if (!detail.response.complete || detail.error)
    content.append(
      node(
        'p',
        `记录不完整：${detail.error ?? '响应未正常结束或无法完整解析'}。原始响应仍可查看。`,
        'note',
      ),
    );
  const usage = object(detail.response.usage);
  const tokenCount = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const input = tokenCount(usage?.prompt_tokens);
  const output = tokenCount(usage?.completion_tokens);
  // Upstreams disagree on where cache hits are reported; take the first field that carries a count.
  const cached = [
    object(usage?.prompt_tokens_details)?.cached_tokens,
    usage?.prompt_cache_hit_tokens,
    usage?.cached_read_tokens,
    usage?.cached_tokens,
  ]
    .map(tokenCount)
    .find((value) => value !== undefined);
  const validCache = input !== undefined && cached !== undefined && cached <= input;
  const rate = validCache && input > 0 ? `${((cached / input) * 100).toFixed(1)}%` : '未知';
  const stats = node('section', undefined, 'request-metadata');
  stats.append(
    node('h2', '本次请求用量'),
    node(
      'p',
      `输入 token：${input ?? '未知'} · 输出 token：${output ?? '未知'} · 缓存命中 token：${cached ?? '未知'} · 缓存命中率：${rate}`,
    ),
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
  received.append(
    node(
      'h2',
      `请求上下文 · ${toolCount ? `${toolCount} 个工具 · ` : ''}${messages.length} 条消息`,
    ),
  );
  // Model input order, not JSON field order: the serving stack renders tool definitions before the
  // instructions and the conversation. Instruction messages stay first (pi folds them into
  // messages[0]); a system message that appears later in the array keeps its original position.
  const instruction = (message: Record<string, unknown>) =>
    message.role === 'system' || message.role === 'developer';
  let split = 0;
  while (split < messages.length && instruction(messages[split] ?? {})) split += 1;
  // Only the newest user turn opens by default; earlier context stays collapsed.
  const lastUser = messages.reduce(
    (last, message, index) => (message.role === 'user' ? index : last),
    -1,
  );
  const renderAt = (index: number) =>
    received.append(renderMessage(messages[index] ?? {}, index, calls, index === lastUser));
  if (detail.request.tools !== undefined) received.append(toolsBlock(detail.request.tools));
  for (let index = 0; index < split; index += 1) renderAt(index);
  for (let index = split; index < messages.length; index += 1) renderAt(index);
  content.append(received);
  const reply = node('section', undefined, 'message-section');
  reply.append(node('h2', `本次响应 · ${detail.response.messages.length} 条消息`));
  // The answer to that turn is the newest round: it opens.
  for (const [index, message] of detail.response.messages.entries())
    reply.append(renderMessage(message, index, calls, true));
  content.append(reply);
}
async function select(id: string) {
  selected = id;
  const version = ++sequence;
  deleteButton.disabled = true;
  for (const button of el('requests').querySelectorAll('button'))
    button.classList.toggle('selected', button.dataset.id === id);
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
function renderList() {
  if (sessionId === null) {
    const sessions = new Map<string, Summary[]>();
    for (const record of records) {
      const items = sessions.get(record.sessionId) ?? [];
      items.push(record);
      sessions.set(record.sessionId, items);
    }
    el('session-count').textContent = `${sessions.size} 个会话`;
    const list = el('sessions');
    list.replaceChildren();
    for (const [id, items] of sessions) {
      const latest = items[0];
      if (!latest) continue;
      const link = node('a', undefined, 'session-card');
      link.href = `/?session=${encodeURIComponent(id)}`;
      link.append(
        node('h2', id || '未命名会话'),
        node('p', `${items.length} 次请求 · ${latest.model ?? '未知模型'}`),
        node('small', `最近更新 ${new Date(latest.createdAt).toLocaleString()}`),
      );
      list.append(link);
    }
    if (!sessions.size)
      list.append(
        node('p', '暂无会话。使用 Context Loom 扩展运行 pi，响应结束后会自动显示。', 'empty'),
      );
    return;
  }
  const items = records.filter((record) => record.sessionId === sessionId);
  el('count').textContent = String(items.length);
  el('requests').replaceChildren();
  for (const record of items) {
    const button = node(
      'button',
      `${record.complete ? '完成' : '残缺'} · ${record.model ?? '未知模型'}`,
    );
    button.type = 'button';
    button.dataset.id = record.id;
    button.append(node('small', new Date(record.createdAt).toLocaleString()));
    button.classList.toggle('selected', record.id === selected);
    button.addEventListener('click', () => void select(record.id));
    el('requests').append(button);
  }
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
      api<{ warnings: string[] }>('/api/status'),
    ]);
    el('connection').textContent = '本地已连接 · 每 2 秒更新';
    el('warning').hidden = status.warnings.length === 0;
    el('warning').textContent = status.warnings.join('\n');
    const key = JSON.stringify(next);
    if (key === listKey) return;
    const followingLatest =
      !selected || selected === records.find((record) => record.sessionId === sessionId)?.id;
    records = next;
    listKey = key;
    if (followingLatest) selected = null;
    renderList();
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
  setTimeout(poll, 2000);
}
void poll();
