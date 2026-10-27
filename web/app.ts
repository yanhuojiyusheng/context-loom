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
const sessionSelect = el('session') as HTMLSelectElement;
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
function render() {
  if (!detail) return;
  deleteButton.disabled = false;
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
      '显示所选请求携带的完整上下文，并追加本次模型回复。切换请求可查看此前快照；分支和裁剪后的历史不会混合拼接。',
      'note',
    ),
  );
  const messages = [...detail.request.messages, ...detail.response.messages];
  for (const [index, message] of messages.entries()) {
    const item = node('article', undefined, 'message');
    item.append(
      node(
        'h3',
        `${String(index + 1).padStart(2, '0')}  ${message.role ?? 'unknown'}${message.tool_call_id ? ` · ${message.tool_call_id}` : ''}`,
      ),
    );
    if (typeof message.content === 'string') item.append(node('pre', message.content));
    else if (message.content != null)
      item.append(node('pre', JSON.stringify(message.content, null, 2)));
    const extra = Object.fromEntries(
      Object.entries(message).filter(([key]) => !['role', 'content'].includes(key)),
    );
    if (Object.keys(extra).length) item.append(dump('工具调用／附加字段', extra));
    content.append(item);
  }
  if (detail.request.tools) content.append(dump('本次可用工具', detail.request.tools));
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
  } catch (error) {
    if (version === sequence) showError(error);
  }
}
function renderList() {
  const session = sessionSelect.value;
  const items = records.filter((record) => record.sessionId === session);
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
          '等待第一条模型请求。使用 Context Loom 扩展运行 pi，响应结束后自动显示。',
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
    const previousSession = sessionSelect.value;
    const followingLatest =
      !selected || selected === records.find((record) => record.sessionId === previousSession)?.id;
    records = next;
    listKey = key;
    const sessions = [...new Set(records.map((record) => record.sessionId))];
    sessionSelect.replaceChildren(
      ...sessions.map((id) => {
        const option = node('option', id);
        option.value = id;
        return option;
      }),
    );
    if (sessions.includes(previousSession)) sessionSelect.value = previousSession;
    if (followingLatest) selected = null;
    renderList();
  } catch (error) {
    showError(error);
  }
}
sessionSelect.addEventListener('change', renderList);
el('conversation').addEventListener('click', () => {
  mode = 'conversation';
  render();
});
el('raw').addEventListener('click', () => {
  mode = 'raw';
  render();
});
deleteButton.addEventListener('click', async () => {
  if (!selected || !confirm('删除此请求记录？其他请求快照中仍可能包含相同历史内容。')) return;
  try {
    await api<null>(`/api/requests/${selected}`, { method: 'DELETE' });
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
