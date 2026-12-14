interface Summary {
  id: string;
  sessionId: string;
  branchId?: string | null;
  historyParentId?: string | null;
  historyEntryId?: string;
  history?: boolean;
  createdAt: string;
  model?: string;
  responseModel?: string | null;
  complete: boolean;
  source?: 'pi-history' | 'pi-offline';
  piCapture?: 'memory' | 'standalone';
  state?: 'in_progress' | 'complete' | 'interrupted' | 'error';
  usage?: unknown;
  cost?: { amount?: number } | null;
  responseId?: string | null;
  sessionName?: string | null;
  firstUser?: string | null;
  // pi-goal 的完成审核：按提示词里的 goal id 归属的会话。
  question?: { goalId: string; objective: string | null } | null;
}
interface HomeWorkspaceSummary {
  cwd: string | null;
  count: number;
  updated: string | null;
}
interface HomeSessionRow {
  key: string;
  sessionId: string;
  sourceId: string | null;
  conflict: boolean;
  cwd?: string | null;
  sessionName: string | null;
  firstUser: string | null;
  question: Summary['question'];
  piCapture?: Summary['piCapture'];
  requests: number;
  interrupted: number;
  tokens: number | null;
  tokenCount: number;
  model: string | null;
  updated: string | null;
  cost: { amount: number; covered: number; count: number };
  source?: PiSource;
  loomDeleted?: boolean;
  trashKind?: 'loom' | 'pi';
  deletedAt?: string;
  expiresAt?: string;
}
let homeRows: HomeSessionRow[] | undefined;
let homePageReady = false;
let homeRowsStale = false;
let homeRowsPending = 0;
let sessionRevision: string | undefined;
let sessionMetadataComplete = false;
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
  imageUnits?: Record<string, number>;
  unknownImages?: string[];
  unknownReasoning?: string[];
  estimated: number;
  // 补显示的思考的本地估算 token（按消息下标）：它们没随请求发出，不在 units 里。
  backfilled?: Record<number, number>;
}
interface Detail extends Summary {
  messageOrigins?: Record<number, { role: string; customType?: string }>;
  requestBodyBytes?: number;
  requestProtocol?: 'responses' | 'anthropic' | 'google-interactions';
  status: number;
  branchId: string | null;
  error: string | null;
  request: { model?: string; messages: Record<string, unknown>[]; tools?: unknown };
  forwardedRequest: unknown;
  // 流式读取时，逐字节相同的转发体不再下发；这里用它把 request 直接当作转发体。
  forwardedSame?: boolean;
  response: { complete: boolean; messages: Record<string, unknown>[]; raw: string; usage: unknown };
  inferredUserTokens?: { index: number; tokens: number };
  tokens?: TokenEstimate;
  // pi 侧有、这次请求没带的思考：按请求里的消息下标给出，来源见 piThinkingSource。
  piThinking?: Record<string, string>;
  piThinkingSource?: 'pi-request' | 'pi-history';
  piMessages?: { captured: number; sent: number };
  // 扩展在 bili 改写前送来、并被这条记录认领的 pi 原始请求。
  piRequest?: string | null;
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
  cwd?: string | null;
  status?: string;
  hidden?: boolean;
  hiddenBaselineEstablished?: boolean;
  conflict?: boolean;
  requestOnly?: number | boolean;
  temporaryWorkspace?: number;
  // 当前 generation 的文件偏移：追加条目时会变，用它判断历史有没有更新。
  activeGeneration?: string | number | null;
  activeOffset?: number | null;
  // 由服务端从导入的 pi 条目汇总；历史会话没有 Loom 请求记录也能显示标题与用量。
  sessionName?: string | null;
  firstUser?: string | null;
  lastModel?: string | null;
  updatedAt?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  cachePairedInputTokens?: number | null;
  cachePairedReadTokens?: number | null;
  totalTokens?: number | null;
  replies?: number | null;
  parentPath?: string | null;
  parentAvailable?: number | boolean | null;
  inheritedTokens?: number | null;
  inheritedReplies?: number | null;
  inheritedTokenReplies?: number | null;
  tokenReplies?: number | null;
  sessionCosts?: { amount: number; covered: number; count: number };
  cloneCosts?: {
    inherited: { amount: number; covered: number; count: number };
    current: { amount: number; covered: number; count: number };
  };
}
interface PiDetail {
  inferredUserTokens?: Record<string, number>;
  tools?: unknown[];
  leaves?: string[];
  selectedLeaf?: string;
  projection?: {
    messages?: unknown[];
    diagnostics?: unknown[];
    path?: unknown[];
    projectedEntries?: unknown[];
  };
  // 历史没有 Loom 请求记录可算 token，服务端按与请求相同的方式对投影消息做本地估算。
  tokens?: {
    units?: Record<string, number>;
    imageUnits?: Record<string, number>;
    unknownImages?: string[];
    unknownReasoning?: string[];
    scale?: unknown;
    estimated?: number;
  };
}
function expandPiDetail(result: PiDetail & { compact?: boolean }): PiDetail {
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
interface PiCurrentSnapshot {
  messageOrigins?: Record<number, { role: string; customType?: string }>;
  capturedAt: string;
  source?: 'session-file' | 'runtime';
  sourcePath?: string;
  recordedAt?: string;
  partial?: boolean;
  branchId: string | null;
  contextFormat?: 'request';
  systemPrompt: string;
  messages: unknown[];
  tools: unknown[];
  model: { provider: string | null; id: string | null; api: string | null } | null;
  thinkingLevel: string | null;
  busy?: boolean;
  sessionName?: string;
  omitted?: { images: number; bytes: number };
}
interface PiCurrentView {
  state: 'offline' | 'waiting' | 'conflict' | 'unsupported' | 'ready' | 'error';
  instances: { instanceId: string; branchId: string | null }[];
  instanceId?: string;
  snapshotId?: string;
  snapshot?: PiCurrentSnapshot;
  tokens?: TokenEstimate;
  error?: string;
  unchanged?: boolean;
}
interface PiSyncStatus {
  phase?: string;
  completed?: number;
  failed?: number;
  error?: string | null;
  failures?: {
    root: string;
    path?: string;
    error?: string;
    status?: 'failed' | 'pending' | 'retrying';
    failedAt?: string;
    lastAttemptAt?: string;
  }[];
}
let piSources: PiSource[] = [];
let piSourcesAvailable = false;
let piListKey = '';
let piLeaf: string | undefined;
let piDetailSequence = 0;
let piChart: { sourceId: string; items: Summary[] } | undefined;
let historyViewLeaf: string | undefined;
let historyJumpLeaf: string | undefined;
let waitingForLatest = false;
el('home').hidden = sessionId !== null;
el('session-page').hidden = sessionId === null;
if (sessionId !== null) {
  el('session-title').textContent = sessionId || '未指定会话';
  document.title = `${sessionId || '未指定会话'} · Context Loom`;
}
let sessionTitleHint: string | null = null;
let inferredSessionTitle: string | undefined;
let inferredTitleIsGoal = false;
function titleUnmarkedText(value: string): string {
  return value
    .slice(0, 2000)
    .replace(/^(?:<[^<>]{1,120}>[^<>]*<\/[^<>]{1,120}>\s*)+/u, '')
    .trim();
}
// 记录中的 user 也可能是代理生成的摘要或续跑提示，只用于标题时跳过这些包装。
function titleUserText(value: unknown): string {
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
function contextTitleCandidates(messages: unknown): { questions: string[]; goals: string[] } {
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
// pi 的会话标题规则：重命名后的名字，否则实际用户提问；两者都没有才退回会话 ID。
function sessionTitle(items: Summary[], id: string, source?: PiSource): string {
  const named = items.find((item) => item.sessionName)?.sessionName ?? source?.sessionName;
  const agent = named?.match(
    /^subagent-([a-z][a-z0-9_-]*?)-[0-9a-f]{8}-[0-9a-f-]{27,}(?:-\d+)?$/iu,
  )?.[1];
  const candidates = items.map((item) => titleUserText(item.firstUser)).filter(Boolean);
  const sourceTitle = titleUserText(source?.firstUser);
  if (sourceTitle) candidates.push(sourceTitle);
  if (id === sessionId && sessionTitleHint) candidates.unshift(sessionTitleHint);
  const continuation = (text: string) =>
    /^(?:继续|继续执行|继续吧|continue|go on)[。.!！]*$/iu.test(text);
  // 旧预览已经被截断时，用页面已载入的请求／Pi 当前上下文补标题，不另读历史正文。
  const hasPreview = items.some((item) => item.firstUser?.trim()) || source?.firstUser?.trim();
  if (id === sessionId && hasPreview && !candidates.some((text) => !continuation(text))) {
    const requestTitles = contextTitleCandidates(object(detail?.request)?.messages);
    const currentTitles = contextTitleCandidates(piCurrentSnapshot?.messages);
    candidates.push(...requestTitles.questions, ...currentTitles.questions);
    const question = candidates.find((text) => !continuation(text));
    if (question && (!inferredSessionTitle || inferredTitleIsGoal)) {
      inferredSessionTitle = question;
      inferredTitleIsGoal = false;
    } else if (!inferredSessionTitle) {
      inferredSessionTitle = requestTitles.goals[0] ?? currentTitles.goals[0];
      inferredTitleIsGoal = inferredSessionTitle !== undefined;
    }
    if (inferredSessionTitle) candidates.unshift(inferredSessionTitle);
  }
  const first = candidates.find((text) => !continuation(text)) ?? candidates[0];
  // 审核请求的提示词对人不友好，标题改用它的目标；否则一屏都是同一句英文。
  const audit = items.find((item) => item.question)?.question;
  const auditTitle = audit ? `审核：${audit.objective || audit.goalId}` : '';
  const title =
    (named && !agent ? titleUnmarkedText(named) : '') ||
    auditTitle ||
    (agent ? first?.replace(/^Task:\s*/iu, '').split(/\r?\n/u)[0] : first) ||
    id ||
    '未指定会话';
  // 首条消息可能很长，标题只留一行；完整内容在会话页里。
  const short =
    Array.from(title).length > 60 ? `${Array.from(title).slice(0, 60).join('')}…` : title;
  return agent ? `[子 agent · ${agent}] ${short}` : short;
}
function recentModel(items: Summary[], source?: PiSource): string | undefined {
  const valid = (value: unknown): value is string =>
    typeof value === 'string' && value.trim().length > 0;
  const response = items.find((item) => valid(item.responseModel))?.responseModel;
  if (valid(response)) return response;
  const requested = items.find((item) => valid(item.model))?.model;
  if (valid(requested)) return requested;
  return valid(source?.lastModel) ? source.lastModel : undefined;
}
// 截短深层工作目录，优先保留末尾两段便于辨认项目，完整路径放在悬停提示中。
function compactWorkspacePath(cwd: string): string {
  if (cwd.length <= 32) return cwd;
  const sep = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return cwd;
  return `…${sep}${parts.slice(-2).join(sep)}`;
}
type MetaTone = 'ok' | 'warn' | 'danger' | 'mono' | 'muted' | 'accent';
function setMetaText(text: string): void {
  const meta = el('meta');
  meta.replaceChildren();
  meta.textContent = text;
}
function setMetaPills(items: Array<{ text: string; tone?: MetaTone }>): void {
  const meta = el('meta');
  meta.textContent = '';
  const nodes: HTMLElement[] = [];
  for (const item of items) {
    if (!item.text) continue;
    nodes.push(
      node('span', item.text, item.tone ? `meta-pill meta-pill-${item.tone}` : 'meta-pill'),
    );
  }
  meta.replaceChildren(...nodes);
}
function showToast(message: string): void {
  const region = document.getElementById('toast-region');
  if (!region) return;
  const toast = node('div', message, 'toast');
  // 用动画结束事件自动清理，不占用全局定时器，且在动画结束后保持 DOM 干净。
  toast.addEventListener('animationend', () => {
    if (region.children[0] === toast) region.replaceChildren();
  });
  region.replaceChildren(toast);
}
function scheduleUiReset(callback: () => void, ms: number): void {
  // 仅在真实浏览器存在 window.setTimeout 时延时复原，不干扰测试沙箱里的轮询定时器。
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
    window.setTimeout(callback, ms);
  }
}
function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText)
    return Promise.resolve(false);
  return navigator.clipboard.writeText(text).then(
    () => true,
    () => false,
  );
}
function applySessionTitle(items: Summary[]): void {
  if (sessionId === null) return;
  const title = sessionTitle(items, sessionId, currentPiSource());
  const heading = el('session-title');
  heading.replaceChildren();
  heading.textContent = title;
  // 标题右侧用括号补上会话 ID：改名或首条消息都会变，只有它是不变的记录标识。
  if (sessionId && sessionId !== title) {
    const id = sessionId;
    const code = node('span', `（${id}）`, 'session-code');
    code.title = '点击复制会话 ID';
    code.tabIndex = 0;
    code.setAttribute('role', 'button');
    code.setAttribute('aria-label', `复制会话 ID ${id}`);
    let copyEpoch = 0;
    const copy = () => {
      void copyTextToClipboard(id).then((ok) => {
        if (!ok) return;
        const epoch = ++copyEpoch;
        code.dataset.copied = 'true';
        showToast('已复制会话 ID');
        scheduleUiReset(() => {
          if (copyEpoch === epoch) delete code.dataset.copied;
        }, 1600);
      });
    };
    code.addEventListener('click', copy);
    code.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      copy();
    });
    heading.append(code);
  }
  document.title = `${title} · Context Loom`;
}
const deleteButton = el('delete') as HTMLButtonElement;
let records: Summary[] = [];
let selected: string | null = null;
let detail: Detail | null = null;
// 当前渲染的请求里，pi 侧有但本次请求没带的思考；renderMessage 按消息下标取。
let droppedThinking: Record<string, string> = {};
// 补显示的思考自己的估算 token（本地计数，按消息下标），用于块的 token 与占比。
let backfilledTokens: Record<number, number> = {};
let mode = 'conversation';
let piCurrentVersion = 0;
let piCurrentAbort: AbortController | undefined;
let piCurrentLoading = false;
let piCurrentInstance: string | undefined;
let piCurrentSnapshotId: string | undefined;
let piCurrentSnapshot: PiCurrentSnapshot | undefined;
let piCurrentTokens: TokenEstimate | undefined;
let piCurrentKey = '';
let piCurrentView: PiCurrentView | undefined;
let pageSuspended = false;
function cancelPiCurrent() {
  piCurrentVersion++;
  piCurrentAbort?.abort();
  piCurrentAbort = undefined;
  piCurrentLoading = false;
}
let sequence = 0;
let detailAbort: AbortController | undefined;
function piCaptureLabel(kind: Summary['piCapture']): string {
  if (kind === 'memory') return '内存会话';
  if (kind === 'standalone') return 'Pi 独立调用';
  return '';
}

function markPiCapture(element: HTMLElement, kind: Summary['piCapture']) {
  const label = piCaptureLabel(kind);
  if (!label) return;
  const badge = node('small', label, 'pi-no-history-badge');
  badge.title =
    kind === 'memory'
      ? 'Pi 纯内存会话，未写入磁盘历史文件，请求由 Loom 代理完整记录。'
      : 'Pi 独立模型调用，未关联到会话历史文件。';
  element.append(badge);
}

// 经过代理的请求都会入库，但会话文件可能不在 Pi 的会话目录里（例如插件自己的目录）。
// 这类会话没有 Pi 来源，单独标出来，避免误以为历史丢了一部分。
function markNoHistorySession(
  element: HTMLElement,
  session: {
    source?: PiSource | undefined;
    piCapture?: Summary['piCapture'];
    requests: number;
    conflict?: boolean;
  },
) {
  if (session.source || session.piCapture || session.conflict || session.requests <= 0) return;
  const badge = node('small', '无 Pi 历史', 'pi-no-history-badge');
  badge.title =
    '没有找到该会话的 Pi 历史文件，请求仍完整记录；把会话目录加入 LOOM_PI_SESSION_DIRS 可同步历史。';
  element.append(badge);
}

function cancelDetailRequest() {
  detailAbort?.abort();
  detailAbort = undefined;
}
let listKey = '';
const sessionsPerPage = 20;
let sessionPage = 0;
type HomeView = 'active' | 'trash';
const noWorkspaceFilter = '__none__';
let homeView: HomeView = 'active';
let homeRenderedView: HomeView = 'active';
let sessionWorkspace = '';
let homeRenderedWorkspace = '';
let homeWorkspaces: HomeWorkspaceSummary[] = [];
let homeSessionTotal = 0;
let homeTrashTotal = 0;
let homeSelectableTotal = 0;
let homeSelectablePiTotal: number | null = null;
let homeSelectableLoomTotal: number | null = null;
let homeHiddenSources: PiSource[] = [];
let listSequence = 0;
type SessionSort = 'requests' | 'tokens' | 'cost' | 'model' | 'updated';
const sessionSortColumns: { key: SessionSort; id: string }[] = [
  { key: 'requests', id: 'sort-requests' },
  { key: 'tokens', id: 'sort-tokens' },
  { key: 'cost', id: 'sort-cost' },
  { key: 'model', id: 'sort-model' },
  { key: 'updated', id: 'sort-updated' },
];
let sessionSort: SessionSort = 'updated';
let sessionDir: 'asc' | 'desc' = 'desc';
let sessionQuery = '';
let homeRenderedQuery = '';
let sessionModelFilter = '';
let sessionProviderFilter = '';
let homeRenderedModel = '';
let homeRenderedProvider = '';
let sessionSearchTimer: ReturnType<typeof setTimeout> | undefined;
let sessionSearchComposing = false;
let homeSessionOrder: { sessionId: string; sourceId: string | null }[] = [];
const homeViewActiveButton = el('home-view-active') as HTMLButtonElement;
const homeViewTrashButton = el('home-view-trash') as HTMLButtonElement;
const sessionWorkspaceSelect = el('session-workspace') as HTMLSelectElement;
const sessionSearchInput = el('session-search') as HTMLInputElement;
const sessionSearchClear = el('session-search-clear') as HTMLButtonElement;
const sessionModelFilterChip = el('session-model-filter');
const selectAllSessions = el('select-all-sessions') as HTMLInputElement;
const deleteSessionsButton = el('delete-sessions') as HTMLButtonElement;
const sessionSelectionHint = el('session-selection-hint');
function activeChartModelFilter(): { model: string; provider: string; label: string } | null {
  if (modelChartSplit === 'provider') {
    if (!selectedChartModel || !selectedChartDrillModel) return null;
    return {
      model: selectedChartDrillModel,
      provider: selectedChartModel,
      label: `${selectedChartDrillModel} · ${providerDisplayName(selectedChartModel)}`,
    };
  }
  if (modelChartSplit === 'modelAt') {
    if (!selectedChartModel) return null;
    const sep = selectedChartModel.indexOf('\0');
    if (sep < 0) return { model: selectedChartModel, provider: '', label: selectedChartModel };
    const provider = selectedChartModel.slice(0, sep);
    const model = selectedChartModel.slice(sep + 1);
    return {
      model,
      provider,
      label: `${model} · ${providerDisplayName(provider)}`,
    };
  }
  if (!selectedChartModel) return null;
  return { model: selectedChartModel, provider: '', label: selectedChartModel };
}
function formatSessionModelLabel(model: string, provider: string): string {
  return provider ? `${model} · ${providerDisplayName(provider)}` : model;
}
let activeModelChartPanel: HTMLElement | null = null;
let activeModelChartLegend: HTMLElement | null = null;
let activeModelChartScroller: HTMLElement | null = null;
let modelChartLegendScrollTop = 0;
let modelChartScrollLeft = 0;
let homeOverviewRenderedSignature: string | null = null;
function captureModelChartScroll() {
  if (activeModelChartLegend) modelChartLegendScrollTop = activeModelChartLegend.scrollTop;
  if (activeModelChartScroller) modelChartScrollLeft = activeModelChartScroller.scrollLeft;
}
function restoreModelChartScroll() {
  if (activeModelChartLegend) activeModelChartLegend.scrollTop = modelChartLegendScrollTop;
  if (activeModelChartScroller) activeModelChartScroller.scrollLeft = modelChartScrollLeft;
}
function renderSessionModelFilterChip() {
  if (!sessionModelFilter) {
    sessionModelFilterChip.hidden = true;
    sessionModelFilterChip.replaceChildren();
    return;
  }
  const label = formatSessionModelLabel(sessionModelFilter, sessionProviderFilter);
  const text = node('span', `模型：${label}`, 'session-model-filter-text');
  text.title = `当前仅显示至少有一次请求使用过「${label}」的会话`;
  const clear = node('button', '×', 'session-model-filter-clear');
  clear.type = 'button';
  clear.setAttribute('aria-label', `清除模型筛选 ${label}`);
  clear.title = '清除模型筛选';
  clear.addEventListener('click', () => {
    if (modelChartSplit === 'provider' && selectedChartDrillModel) {
      selectedChartDrillModel = undefined;
    } else {
      selectedChartModel = undefined;
      selectedChartDrillModel = undefined;
    }
    if (activeModelChartPanel) modelUsageChart(activeModelChartPanel);
    syncHomeModelFilter();
  });
  sessionModelFilterChip.hidden = false;
  sessionModelFilterChip.replaceChildren(text, clear);
}
function syncHomeModelFilter() {
  const next = activeChartModelFilter();
  const nextModel = next?.model ?? '';
  const nextProvider = next?.provider ?? '';
  if (nextModel === sessionModelFilter && nextProvider === sessionProviderFilter) return;
  sessionModelFilter = nextModel;
  sessionProviderFilter = nextProvider;
  selectAllMatching = false;
  selectedHomeSessions.clear();
  sessionPage = 0;
  renderSessionModelFilterChip();
  syncHomeSelectionControls();
  if (sessionId === null) void refresh();
}
function workspaceFilterLabel(cwd: string): string {
  return cwd === noWorkspaceFilter ? '未记录路径' : cwd;
}
function renderWorkspaceOptions() {
  const totalCount = homeWorkspaces.reduce((sum, item) => sum + item.count, 0);
  const options: HTMLOptionElement[] = [];
  const allOption = node('option', totalCount > 0 ? `全部路径 (${totalCount})` : '全部路径');
  allOption.value = '';
  options.push(allOption);
  let selectedFound = sessionWorkspace === '';
  for (const item of homeWorkspaces) {
    const value = item.cwd ?? noWorkspaceFilter;
    if (value === sessionWorkspace) selectedFound = true;
    const label = item.cwd ?? '未记录路径';
    const option = node('option', `${label} (${item.count})`);
    option.value = value;
    options.push(option);
  }
  if (!selectedFound) {
    const fallback = node('option', `${workspaceFilterLabel(sessionWorkspace)} (0)`);
    fallback.value = sessionWorkspace;
    options.push(fallback);
  }
  sessionWorkspaceSelect.replaceChildren(...options);
  sessionWorkspaceSelect.value = sessionWorkspace;
  sessionWorkspaceSelect.title = sessionWorkspace
    ? workspaceFilterLabel(sessionWorkspace)
    : '全部路径';
}
sessionWorkspaceSelect.addEventListener('change', () => {
  const next = sessionWorkspaceSelect.value.trim();
  if (next === sessionWorkspace) return;
  sessionWorkspace = next;
  selectAllMatching = false;
  selectedHomeSessions.clear();
  sessionPage = 0;
  sessionWorkspaceSelect.title = sessionWorkspace
    ? workspaceFilterLabel(sessionWorkspace)
    : '全部路径';
  syncHomeSelectionControls();
  void refresh();
});
function syncHomeViewControls() {
  homeViewActiveButton.setAttribute('aria-pressed', String(homeView === 'active'));
  homeViewTrashButton.setAttribute('aria-pressed', String(homeView === 'trash'));
  homeViewTrashButton.textContent = homeTrashTotal > 0 ? `回收站 (${homeTrashTotal})` : '回收站';
}
function setHomeView(next: HomeView) {
  if (homeView === next) return;
  homeView = next;
  selectAllMatching = false;
  selectedHomeSessions.clear();
  sessionPage = 0;
  syncHomeViewControls();
  syncHomeSelectionControls();
  void refresh();
}
homeViewActiveButton.addEventListener('click', () => {
  setHomeView('active');
});
homeViewTrashButton.addEventListener('click', () => {
  setHomeView('trash');
});
interface HomeSelectionEntry {
  key: string;
  sessionId: string;
  sourceId: string | null;
  hasPiHistory: boolean;
}
type HomeSessionDeleteKind = 'all' | 'loom' | 'pi';
const selectedHomeSessions = new Map<string, HomeSelectionEntry>();
const pendingHomeDeletes = new Map<string, { trashKind: 'loom' | 'pi'; expiresAt: string }>();
const pendingDeleteAllOps: Array<{
  filterKey: string;
  kind: HomeSessionDeleteKind;
  expiresAt: string;
}> = [];
const pendingTrashPurges = new Map<string, { trashKind: 'loom' | 'pi' }>();
const pendingPurgeAllOps: Array<{
  filterKey: string;
  kind: HomeSessionDeleteKind;
}> = [];
let selectAllMatching = false;
let homeDeleteQueue: Promise<void> = Promise.resolve();
let homeSelectableEntries: HomeSelectionEntry[] = [];
let homeRowCheckboxes = new Map<string, HTMLInputElement>();
let homeRowElements = new Map<string, HTMLTableRowElement>();
let homeSessionActionPending = false;
const trashRetentionDays = 7;
function formatTrashBadge(data: HomeSessionRow): string {
  const expiresMs = data.expiresAt ? Date.parse(data.expiresAt) : Number.NaN;
  const daysLeft = Number.isFinite(expiresMs)
    ? Math.max(0, Math.ceil((expiresMs - Date.now()) / 86_400_000))
    : trashRetentionDays;
  const expiryText = daysLeft > 0 ? `剩余 ${daysLeft} 天` : '即将清理';
  const action = data.trashKind === 'pi' ? '双击从 Pi 恢复' : '双击恢复';
  return ` · ${expiryText}（${action}）`;
}
function allFilterKey(query: string, workspace: string, model = '', provider = ''): string {
  return JSON.stringify([query, workspace, model, provider]);
}
function pendingKindsFor(
  ops: ReadonlyArray<{ filterKey: string; kind: HomeSessionDeleteKind }>,
  filterKey: string,
): { loom: boolean; pi: boolean } {
  let loom = false;
  let pi = false;
  for (const op of ops) {
    if (op.filterKey !== filterKey) continue;
    if (op.kind === 'all' || op.kind === 'loom') loom = true;
    if (op.kind === 'all' || op.kind === 'pi') pi = true;
  }
  return { loom, pi };
}
function applyPendingHomeDeletes(
  rows: HomeSessionRow[],
  total: number,
  trashTotal: number,
  selectableTotal: number,
  selectablePiTotal: number | null,
  selectableLoomTotal: number | null,
  query: string,
  workspace: string,
  view: HomeView,
  model = '',
  provider = '',
): {
  rows: HomeSessionRow[];
  total: number;
  trashTotal: number;
  selectableTotal: number;
  selectablePiTotal: number | null;
  selectableLoomTotal: number | null;
} {
  const filterKey = allFilterKey(query, workspace, model, provider);
  if (view === 'trash') {
    const purging = pendingKindsFor(pendingPurgeAllOps, filterKey);
    const purgingAll = purging.loom && purging.pi;
    if (!pendingTrashPurges.size && !purging.loom && !purging.pi) {
      return { rows, total, trashTotal, selectableTotal, selectablePiTotal, selectableLoomTotal };
    }
    if (purgingAll) {
      return {
        rows: [],
        total: 0,
        trashTotal: 0,
        selectableTotal: 0,
        selectablePiTotal: selectablePiTotal === null ? null : 0,
        selectableLoomTotal: selectableLoomTotal === null ? null : 0,
      };
    }
    const nextRows: HomeSessionRow[] = [];
    let purgedNow = 0;
    let purgedPiNow = 0;
    let purgedLoomNow = 0;
    for (const row of rows) {
      const isPi = row.trashKind === 'pi';
      const pending = pendingTrashPurges.get(row.key);
      if (pending || (isPi ? purging.pi : purging.loom)) {
        purgedNow++;
        if (isPi) purgedPiNow++;
        else purgedLoomNow++;
        continue;
      }
      nextRows.push(row);
    }
    const removedPi = purging.pi ? (selectablePiTotal ?? purgedPiNow) : purgedPiNow;
    const removedLoom = purging.loom ? (selectableLoomTotal ?? purgedLoomNow) : purgedLoomNow;
    const removedTotal = purging.pi || purging.loom ? removedPi + removedLoom : purgedNow;
    return {
      rows: nextRows,
      total: Math.max(0, total - removedTotal),
      trashTotal: Math.max(0, trashTotal - removedTotal),
      selectableTotal: Math.max(0, selectableTotal - removedTotal),
      selectablePiTotal:
        selectablePiTotal === null ? null : Math.max(0, selectablePiTotal - removedPi),
      selectableLoomTotal:
        selectableLoomTotal === null ? null : Math.max(0, selectableLoomTotal - removedLoom),
    };
  }
  const purgingTrash = pendingKindsFor(pendingPurgeAllOps, filterKey);
  const adjustedTrashTotal =
    purgingTrash.loom && purgingTrash.pi ? 0 : Math.max(0, trashTotal - pendingTrashPurges.size);
  const deleting = pendingKindsFor(pendingDeleteAllOps, filterKey);
  const deletingAll = deleting.loom && deleting.pi;
  if (!pendingHomeDeletes.size && !deleting.loom && !deleting.pi) {
    return {
      rows,
      total,
      trashTotal: adjustedTrashTotal,
      selectableTotal,
      selectablePiTotal,
      selectableLoomTotal,
    };
  }
  if (deletingAll) {
    return {
      rows: [],
      total: 0,
      trashTotal: adjustedTrashTotal + selectableTotal,
      selectableTotal: 0,
      selectablePiTotal: selectablePiTotal === null ? null : 0,
      selectableLoomTotal: selectableLoomTotal === null ? null : 0,
    };
  }
  const nextRows: HomeSessionRow[] = [];
  let trashedNow = 0;
  let trashedPiNow = 0;
  let trashedLoomNow = 0;
  for (const row of rows) {
    if (row.loomDeleted) continue;
    const isPi = row.source?.status === 'available';
    const pending = pendingHomeDeletes.get(row.key);
    if (pending || (isPi ? deleting.pi : deleting.loom)) {
      trashedNow++;
      if (isPi) trashedPiNow++;
      else trashedLoomNow++;
      continue;
    }
    nextRows.push(row);
  }
  const removedPi = deleting.pi ? (selectablePiTotal ?? trashedPiNow) : trashedPiNow;
  const removedLoom = deleting.loom ? (selectableLoomTotal ?? trashedLoomNow) : trashedLoomNow;
  const removedTotal = deleting.pi || deleting.loom ? removedPi + removedLoom : trashedNow;
  return {
    rows: nextRows,
    total: Math.max(0, total - removedTotal),
    trashTotal: adjustedTrashTotal + removedTotal,
    selectableTotal: Math.max(0, selectableTotal - removedTotal),
    selectablePiTotal:
      selectablePiTotal === null ? null : Math.max(0, selectablePiTotal - removedPi),
    selectableLoomTotal:
      selectableLoomTotal === null ? null : Math.max(0, selectableLoomTotal - removedLoom),
  };
}
function syncHomeSelectionControls() {
  const selectableKeys = new Set(homeSelectableEntries.map((item) => item.key));
  for (const key of [...selectedHomeSessions.keys()]) {
    if (!selectableKeys.has(key)) selectedHomeSessions.delete(key);
  }
  const pageTotal = homeSelectableEntries.length;
  const allTotal = Math.max(homeSelectableTotal, pageTotal);
  const hasMorePages = allTotal > pageTotal;
  if (selectAllMatching && allTotal === 0) selectAllMatching = false;
  if (selectAllMatching) {
    for (const item of homeSelectableEntries) selectedHomeSessions.set(item.key, item);
  }
  const pageSelected = selectedHomeSessions.size;
  const pageAllSelected = pageTotal > 0 && pageSelected === pageTotal;
  const effectiveSelected = selectAllMatching ? allTotal : pageSelected;
  selectAllSessions.disabled = allTotal === 0 || homeSessionActionPending;
  selectAllSessions.checked = selectAllMatching || pageAllSelected;
  selectAllSessions.indeterminate =
    !selectAllMatching && pageSelected > 0 && pageSelected < pageTotal;
  if (selectAllMatching) addClass(selectAllSessions, 'is-select-all-matching');
  else removeClass(selectAllSessions, 'is-select-all-matching');
  const scopeLabel = sessionQuery || sessionWorkspace ? '全部匹配' : '全部';
  const selectAllLabel = selectAllMatching
    ? `已选择${scopeLabel} (${allTotal})，再次点击取消全选`
    : pageTotal === 0 && allTotal > 0
      ? `本页无可选项，点击选择${scopeLabel} (${allTotal})`
      : pageAllSelected && hasMorePages
        ? `已选当前页 (${pageTotal})，再次点击选择${scopeLabel} (${allTotal})`
        : pageAllSelected
          ? `已选当前页 (${pageTotal})，再次点击取消全选`
          : '选择当前页所有项';
  selectAllSessions.title = selectAllLabel;
  selectAllSessions.setAttribute('aria-label', selectAllLabel);
  if (selectAllMatching) {
    sessionSelectionHint.hidden = false;
    sessionSelectionHint.textContent = `已选择${scopeLabel} (${allTotal})，再次点击多选框取消`;
  } else if (pageAllSelected && hasMorePages) {
    sessionSelectionHint.hidden = false;
    sessionSelectionHint.textContent = `已选当前页 (${pageTotal})，再次点击多选框选择${scopeLabel} (${allTotal})`;
  } else {
    sessionSelectionHint.hidden = true;
    sessionSelectionHint.textContent = '';
  }
  deleteSessionsButton.hidden = effectiveSelected === 0;
  deleteSessionsButton.disabled = effectiveSelected === 0 || homeSessionActionPending;
  const actionVerb = homeView === 'trash' ? '永久清空' : '删除';
  deleteSessionsButton.textContent = selectAllMatching
    ? `${actionVerb}${scopeLabel} (${effectiveSelected})`
    : effectiveSelected > 0
      ? `${actionVerb}所选 (${effectiveSelected})`
      : `${actionVerb}所选`;
  for (const [key, checkbox] of homeRowCheckboxes) {
    const selected = selectedHomeSessions.has(key);
    checkbox.checked = selected;
    checkbox.disabled = homeSessionActionPending;
    const rowEl = homeRowElements.get(key);
    if (rowEl) {
      if (selected) addClass(rowEl, 'is-selected');
      else removeClass(rowEl, 'is-selected');
    }
  }
}
selectAllSessions.addEventListener('change', () => {
  if (homeSessionActionPending) {
    syncHomeSelectionControls();
    return;
  }
  const pageTotal = homeSelectableEntries.length;
  const allTotal = Math.max(homeSelectableTotal, pageTotal);
  const pageAllSelected = pageTotal > 0 && selectedHomeSessions.size === pageTotal;
  if (selectAllMatching) {
    selectAllMatching = false;
    selectedHomeSessions.clear();
  } else if (pageTotal === 0 && allTotal > 0) {
    selectAllMatching = true;
  } else if (pageAllSelected && allTotal > pageTotal) {
    selectAllMatching = true;
    for (const item of homeSelectableEntries) selectedHomeSessions.set(item.key, item);
  } else if (pageAllSelected) {
    selectedHomeSessions.clear();
  } else {
    selectAllMatching = false;
    for (const item of homeSelectableEntries) selectedHomeSessions.set(item.key, item);
  }
  syncHomeSelectionControls();
});
interface ConfirmDialogOption {
  id: string;
  label: string;
  count?: number | null;
  checked: boolean;
}
interface ConfirmDialogStep {
  title: string;
  message: string;
  details?: string[];
  optionsTitle?: string;
  options?: ConfirmDialogOption[];
  onOptionToggle?: (id: string, checked: boolean) => void;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmDisabled?: boolean;
  tone?: 'primary' | 'danger';
}
type ConfirmDialogStepInput = ConfirmDialogStep | (() => ConfirmDialogStep);
const confirmModal = el('confirm-modal');
const confirmModalTitle = el('confirm-modal-title');
const confirmModalStep = el('confirm-modal-step');
const confirmModalMessage = el('confirm-modal-message');
const confirmModalOptions = el('confirm-modal-options');
const confirmModalDetails = el('confirm-modal-details');
const confirmModalCancel = el('confirm-modal-cancel') as HTMLButtonElement;
const confirmModalOk = el('confirm-modal-ok') as HTMLButtonElement;
confirmModal.hidden = true;
confirmModalOptions.hidden = true;
let activeConfirmDialog: {
  steps: ConfirmDialogStepInput[];
  index: number;
  resolve: (accepted: boolean) => void;
  previousFocus: HTMLElement | null;
} | null = null;
function resolveConfirmStep(stepInput: ConfirmDialogStepInput): ConfirmDialogStep {
  return typeof stepInput === 'function' ? stepInput() : stepInput;
}
function renderActiveConfirmStep(preserveOptions = false) {
  if (!activeConfirmDialog) return;
  const { steps, index } = activeConfirmDialog;
  const stepInput = steps[index];
  if (!stepInput) return;
  const step = resolveConfirmStep(stepInput);
  const total = steps.length;
  const isFinal = index === total - 1;
  confirmModalTitle.textContent = step.title;
  if (total > 1) {
    confirmModalStep.hidden = false;
    confirmModalStep.textContent = `第 ${index + 1} / ${total} 步`;
    if (isFinal) addClass(confirmModalStep, 'is-final');
    else removeClass(confirmModalStep, 'is-final');
  } else {
    confirmModalStep.hidden = true;
    confirmModalStep.textContent = '';
    removeClass(confirmModalStep, 'is-final');
  }
  confirmModalMessage.textContent = step.message;
  if (!preserveOptions) {
    const options = step.options ?? [];
    if (options.length) {
      confirmModalOptions.hidden = false;
      const children: HTMLElement[] = [];
      if (step.optionsTitle) {
        children.push(node('p', step.optionsTitle, 'modal-options-title'));
      }
      for (const option of options) {
        const label = node('label', undefined, 'modal-option');
        const main = node('span', undefined, 'modal-option-main');
        const checkbox = node('input');
        checkbox.type = 'checkbox';
        checkbox.checked = option.checked;
        checkbox.value = option.id;
        checkbox.dataset.optionId = option.id;
        checkbox.addEventListener('change', () => {
          step.onOptionToggle?.(option.id, checkbox.checked);
          renderActiveConfirmStep(true);
        });
        main.append(checkbox, node('span', option.label));
        label.append(main);
        if (typeof option.count === 'number') {
          label.append(
            node('span', `${option.count.toLocaleString('en-US')} 条`, 'modal-option-count'),
          );
        }
        children.push(label);
      }
      confirmModalOptions.replaceChildren(...children);
    } else {
      confirmModalOptions.hidden = true;
      confirmModalOptions.replaceChildren();
    }
  }
  const details = step.details?.filter(Boolean) ?? [];
  if (details.length) {
    confirmModalDetails.hidden = false;
    confirmModalDetails.replaceChildren(...details.map((text) => node('li', text)));
    if (step.tone === 'danger') addClass(confirmModalDetails, 'is-danger');
    else removeClass(confirmModalDetails, 'is-danger');
  } else {
    confirmModalDetails.hidden = true;
    confirmModalDetails.replaceChildren();
    removeClass(confirmModalDetails, 'is-danger');
  }
  confirmModalCancel.textContent = step.cancelLabel ?? '取消';
  confirmModalOk.textContent = step.confirmLabel ?? (isFinal ? '确定' : '继续');
  confirmModalOk.disabled = Boolean(step.confirmDisabled);
  removeClass(confirmModalOk, 'is-primary');
  removeClass(confirmModalOk, 'is-danger');
  addClass(confirmModalOk, step.tone === 'danger' ? 'is-danger' : 'is-primary');
  if (!preserveOptions) {
    const focusTarget =
      step.tone === 'danger' || confirmModalOk.disabled ? confirmModalCancel : confirmModalOk;
    if (typeof focusTarget.focus === 'function') focusTarget.focus();
  }
}
function closeConfirmDialog(accepted: boolean) {
  const current = activeConfirmDialog;
  if (!current) return;
  activeConfirmDialog = null;
  confirmModal.hidden = true;
  confirmModalOptions.hidden = true;
  confirmModalOptions.replaceChildren();
  confirmModalOk.disabled = false;
  if (typeof document.removeEventListener === 'function') {
    document.removeEventListener('keydown', onConfirmModalKeydown);
  }
  if (current.previousFocus && typeof current.previousFocus.focus === 'function') {
    current.previousFocus.focus();
  }
  current.resolve(accepted);
}
function onConfirmModalKeydown(event: KeyboardEvent) {
  if (!activeConfirmDialog) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeConfirmDialog(false);
  }
}
confirmModalCancel.addEventListener('click', () => {
  closeConfirmDialog(false);
});
confirmModalOk.addEventListener('click', () => {
  if (!activeConfirmDialog || confirmModalOk.disabled) return;
  if (activeConfirmDialog.index + 1 < activeConfirmDialog.steps.length) {
    activeConfirmDialog.index++;
    renderActiveConfirmStep();
    return;
  }
  closeConfirmDialog(true);
});
confirmModal.addEventListener('click', (event) => {
  if (event.target === confirmModal) closeConfirmDialog(false);
});
function confirmDialog(input: ConfirmDialogStepInput | ConfirmDialogStepInput[]): Promise<boolean> {
  const steps = Array.isArray(input) ? input : [input];
  if (!steps.length || activeConfirmDialog) return Promise.resolve(false);
  const active =
    typeof document !== 'undefined' && 'activeElement' in document
      ? (document.activeElement as HTMLElement | null)
      : null;
  return new Promise<boolean>((resolve) => {
    activeConfirmDialog = { steps, index: 0, resolve, previousFocus: active };
    confirmModal.hidden = false;
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onConfirmModalKeydown);
    }
    renderActiveConfirmStep();
  });
}

async function deleteSelectedHomeSessions() {
  if (homeSessionActionPending) return;
  const isTrashPurge = homeView === 'trash';
  const allTotal = Math.max(homeSelectableTotal, homeSelectableEntries.length);
  const isAllMatching = selectAllMatching && allTotal > 0;
  const chosen = [...selectedHomeSessions.values()];
  const count = isAllMatching ? allTotal : chosen.length;
  if (!count) return;
  const allBreakdown =
    isAllMatching && homeSelectablePiTotal !== null && homeSelectableLoomTotal !== null
      ? { piCount: homeSelectablePiTotal, loomOnlyCount: homeSelectableLoomTotal }
      : null;
  const availablePiCount = isAllMatching
    ? (allBreakdown?.piCount ?? null)
    : chosen.filter((item) => item.hasPiHistory).length;
  const availableLoomCount = isAllMatching
    ? (allBreakdown?.loomOnlyCount ?? null)
    : chosen.length - (availablePiCount ?? 0);
  const showCategoryOptions =
    (availablePiCount !== null &&
      availableLoomCount !== null &&
      availablePiCount > 0 &&
      availableLoomCount > 0) ||
    (isAllMatching && allBreakdown === null);
  const categoryChoice = { loom: true, pi: true };
  const filterScopeText = [
    sessionWorkspace ? `路径「${workspaceFilterLabel(sessionWorkspace)}」中` : '',
    sessionModelFilter
      ? `使用过模型「${formatSessionModelLabel(sessionModelFilter, sessionProviderFilter)}」的`
      : '',
    sessionQuery ? `匹配「${sessionQuery}」的` : '',
  ].join('');
  const resolveCategoryState = () => {
    const includeLoom = showCategoryOptions
      ? categoryChoice.loom
      : availableLoomCount === null
        ? true
        : availableLoomCount > 0;
    const includePi = showCategoryOptions
      ? categoryChoice.pi
      : availablePiCount === null
        ? true
        : availablePiCount > 0;
    const kind: HomeSessionDeleteKind | null = !showCategoryOptions
      ? 'all'
      : includeLoom && includePi
        ? 'all'
        : includeLoom
          ? 'loom'
          : includePi
            ? 'pi'
            : null;
    const selectedLoomCount = includeLoom ? availableLoomCount : 0;
    const selectedPiCount = includePi ? availablePiCount : 0;
    const selectedCount =
      kind === null
        ? 0
        : kind === 'all'
          ? count
          : kind === 'loom'
            ? availableLoomCount
            : availablePiCount;
    return {
      includeLoom,
      includePi,
      kind,
      selectedLoomCount,
      selectedPiCount,
      selectedCount,
    };
  };
  const buildBreakdownSuffix = (kind: HomeSessionDeleteKind | null) =>
    kind === 'all' && allBreakdown
      ? `（含 Pi 历史 ${allBreakdown.piCount} 条，Loom 独占 ${allBreakdown.loomOnlyCount} 条）`
      : '';
  const buildTargetPhrase = (kind: HomeSessionDeleteKind, selectedCount: number | null) => {
    if (isAllMatching) {
      if (kind === 'all') return `${filterScopeText}全部 ${count} 个会话`;
      const kindLabel = kind === 'loom' ? 'Loom 独占会话' : '含 Pi 历史会话';
      return `${filterScopeText}${selectedCount !== null ? ` ${selectedCount} 个` : '所有'}${kindLabel}`;
    }
    if (kind === 'all')
      return isTrashPurge ? `选中的 ${count} 个回收站会话` : `选中的 ${count} 个会话`;
    const kindLabel = kind === 'loom' ? 'Loom 独占会话' : '含 Pi 历史会话';
    return `选中的 ${selectedCount ?? 0} 个${kindLabel}`;
  };
  const buildFirstStep = (): ConfirmDialogStep => {
    const state = resolveCategoryState();
    const optionFields = showCategoryOptions
      ? {
          optionsTitle: `按类型选择要${isTrashPurge ? '永久清空' : '移入回收站'}的会话`,
          options: [
            {
              id: 'loom',
              label: 'Loom 独占会话',
              count: availableLoomCount,
              checked: categoryChoice.loom,
            },
            {
              id: 'pi',
              label: '含 Pi 历史会话',
              count: availablePiCount,
              checked: categoryChoice.pi,
            },
          ] as ConfirmDialogOption[],
          onOptionToggle: (id: string, checked: boolean) => {
            if (id === 'loom') categoryChoice.loom = checked;
            else if (id === 'pi') categoryChoice.pi = checked;
          },
        }
      : {};
    if (state.kind === null) {
      return {
        title: isTrashPurge ? '永久清空回收站' : '移入回收站',
        message: `请至少勾选一种要${isTrashPurge ? '永久清空' : '移入回收站'}的会话类型。`,
        ...optionFields,
        confirmLabel: isAllMatching ? '下一步' : isTrashPurge ? '永久清空' : '移入回收站',
        confirmDisabled: true,
        tone: 'danger',
      };
    }
    const details: string[] = [];
    if (isTrashPurge) {
      if (state.includeLoom) {
        details.push(
          state.selectedLoomCount !== null
            ? `${state.selectedLoomCount} 个 Loom 独占会话的数据将被永久删除，无法恢复。`
            : 'Loom 独占会话的数据将被永久删除，无法恢复。',
        );
      }
      if (state.includePi) {
        details.push(
          state.selectedPiCount !== null
            ? `${state.selectedPiCount} 个含 Pi 历史的会话将从回收站永久移除（不会删除磁盘上的 Pi 历史文件）。`
            : '含 Pi 历史的会话将从回收站永久移除（不会删除磁盘上的 Pi 历史文件）。',
        );
      }
      details.push('汇总页中的历史费用统计将继续永久保留。');
      const prefix = isAllMatching ? '回收站中' : '';
      return {
        title: '永久清空回收站',
        message: `确定永久清空${prefix}${buildTargetPhrase(state.kind, state.selectedCount)}？${buildBreakdownSuffix(state.kind)}`,
        ...optionFields,
        details,
        confirmLabel: isAllMatching ? '下一步' : '永久清空',
        tone: 'danger',
      };
    }
    if (state.includeLoom) {
      details.push(
        state.selectedLoomCount !== null
          ? isAllMatching
            ? `${state.selectedLoomCount} 个 Loom 独占会话将在回收站保留 ${trashRetentionDays} 天，期间可双击恢复，到期后自动彻底清理。`
            : `${state.selectedLoomCount} 个 Loom 独占会话将移入回收站保留 ${trashRetentionDays} 天，期间可双击恢复，到期自动清理。`
          : `Loom 独占会话将在回收站保留 ${trashRetentionDays} 天，期间可双击恢复，到期后自动彻底清理。`,
      );
    }
    if (state.includePi) {
      details.push(
        state.selectedPiCount !== null
          ? `${state.selectedPiCount} 个含 Pi 历史的会话将清除 Loom 本地存储（不删除磁盘 Pi 历史文件），${trashRetentionDays} 天内可双击从 Pi 历史恢复。`
          : `含 Pi 历史的会话将清除 Loom 本地存储（不删除磁盘 Pi 历史文件），${trashRetentionDays} 天内可双击从 Pi 历史恢复。`,
      );
    }
    return {
      title: '移入回收站',
      message: `确定将${buildTargetPhrase(state.kind, state.selectedCount)}移入回收站？${buildBreakdownSuffix(state.kind)}`,
      ...optionFields,
      details,
      confirmLabel: isAllMatching ? '下一步' : '移入回收站',
      tone: 'danger',
    };
  };
  const steps: ConfirmDialogStepInput[] = [buildFirstStep];
  if (isAllMatching) {
    steps.push(() => {
      const state = resolveCategoryState();
      const kind = state.kind ?? 'all';
      return isTrashPurge
        ? {
            title: '再次确认永久清空',
            message: `此操作不可恢复，确定永久清空回收站中${buildTargetPhrase(kind, state.selectedCount)}吗？${buildBreakdownSuffix(kind)}`,
            confirmLabel: '确认永久清空',
            tone: 'danger',
          }
        : {
            title: '再次确认移入回收站',
            message: `确定要将${buildTargetPhrase(kind, state.selectedCount)}移入回收站吗？${buildBreakdownSuffix(kind)}`,
            confirmLabel: '确认移入回收站',
            tone: 'danger',
          };
    });
  }
  if (!(await confirmDialog(steps))) return;
  const finalState = resolveCategoryState();
  if (finalState.kind === null) return;
  const selectedKind = finalState.kind;
  const targetChosen = isAllMatching
    ? []
    : chosen.filter((item) => (item.hasPiHistory ? finalState.includePi : finalState.includeLoom));
  if (!isAllMatching && !targetChosen.length) return;
  const expiresAt = new Date(Date.now() + trashRetentionDays * 86_400_000).toISOString();
  const activeQuery = sessionQuery;
  const activeWorkspace = sessionWorkspace;
  const activeModel = sessionModelFilter;
  const activeProvider = sessionProviderFilter;
  const filterKey = allFilterKey(activeQuery, activeWorkspace, activeModel, activeProvider);
  const actionView = homeView;
  selectAllMatching = false;
  selectedHomeSessions.clear();
  const pendingPurgeOp = isTrashPurge && isAllMatching ? { filterKey, kind: selectedKind } : null;
  const pendingDeleteOp =
    !isTrashPurge && isAllMatching ? { filterKey, kind: selectedKind, expiresAt } : null;
  if (isTrashPurge) {
    if (pendingPurgeOp) {
      pendingPurgeAllOps.push(pendingPurgeOp);
    } else {
      for (const item of targetChosen) {
        pendingTrashPurges.set(item.key, { trashKind: item.hasPiHistory ? 'pi' : 'loom' });
      }
    }
  } else if (pendingDeleteOp) {
    pendingDeleteAllOps.push(pendingDeleteOp);
  } else {
    for (const item of targetChosen) {
      pendingHomeDeletes.set(item.key, {
        trashKind: item.hasPiHistory ? 'pi' : 'loom',
        expiresAt,
      });
    }
  }
  if (homeRows !== undefined) {
    const effective = applyPendingHomeDeletes(
      homeRows,
      homeSessionTotal,
      homeTrashTotal,
      homeSelectableTotal,
      homeSelectablePiTotal,
      homeSelectableLoomTotal,
      activeQuery,
      activeWorkspace,
      actionView,
      activeModel,
      activeProvider,
    );
    homeRows = effective.rows;
    homeSessionTotal = effective.total;
    homeTrashTotal = effective.trashTotal;
    homeSelectableTotal = effective.selectableTotal;
    homeSelectablePiTotal = effective.selectablePiTotal;
    homeSelectableLoomTotal = effective.selectableLoomTotal;
    renderList();
  } else {
    syncHomeViewControls();
    syncHomeSelectionControls();
  }
  const payload = isAllMatching
    ? {
        allMatching: true,
        query: activeQuery,
        ...(activeWorkspace ? { cwd: activeWorkspace } : {}),
        ...(selectedKind !== 'all' ? { kind: selectedKind } : {}),
        ...(activeModel ? { model: activeModel } : {}),
        ...(activeProvider ? { provider: activeProvider } : {}),
      }
    : {
        sessions: targetChosen.map((item) => ({
          key: item.key,
          sessionId: item.sessionId,
          sourceId: item.sourceId,
        })),
      };
  const batchKeys = isAllMatching ? [] : targetChosen.map((item) => item.key);
  const errorScope = isTrashPurge ? 'action:purge-sessions' : 'action:delete-sessions';
  const endpoint = isTrashPurge ? '/api/home/sessions/purge' : '/api/home/sessions/delete';
  homeDeleteQueue = homeDeleteQueue.then(async () => {
    try {
      const result = await api<{
        ok: boolean;
        deleted?: string[];
        purged?: Array<string | { sessionId: string; sourceId: string }>;
        blocked?: string[];
      }>(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (result.blocked?.length) {
        showError(
          new Error(
            isTrashPurge
              ? `${result.blocked.length} 个会话存在正在进行的请求，暂未永久清空。`
              : `${result.blocked.length} 个会话存在正在进行的请求，暂未移入回收站。`,
          ),
          errorScope,
        );
      } else {
        clearOperationError(errorScope);
        showToast(isTrashPurge ? '已永久清空所选会话' : '已移入回收站');
      }
    } catch (error) {
      showError(error, errorScope, isTrashPurge ? '清空回收站' : '删除会话');
    } finally {
      if (isTrashPurge) {
        if (pendingPurgeOp) {
          const idx = pendingPurgeAllOps.indexOf(pendingPurgeOp);
          if (idx >= 0) pendingPurgeAllOps.splice(idx, 1);
        }
        for (const key of batchKeys) pendingTrashPurges.delete(key);
      } else {
        if (pendingDeleteOp) {
          const idx = pendingDeleteAllOps.indexOf(pendingDeleteOp);
          if (idx >= 0) pendingDeleteAllOps.splice(idx, 1);
        }
        for (const key of batchKeys) pendingHomeDeletes.delete(key);
      }
      await refresh();
      void refreshPi();
    }
  });
}
deleteSessionsButton.addEventListener('click', () => {
  void deleteSelectedHomeSessions();
});
async function restoreTrashedSession(target: {
  key: string;
  sessionId: string;
  sourceId: string | null;
}) {
  if (homeSessionActionPending) return;
  const errorScope = `action:restore-session:${target.key}`;
  homeSessionActionPending = true;
  syncHomeSelectionControls();
  try {
    await api<{ ok: boolean }>('/api/home/sessions/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(target),
    });
    clearOperationError(errorScope);
    showToast('会话已恢复');
    await refresh();
    void refreshPi();
  } catch (error) {
    showError(error, errorScope, '恢复会话');
  } finally {
    homeSessionActionPending = false;
    syncHomeSelectionControls();
  }
}
function syncSessionSearchClear() {
  sessionSearchClear.hidden = !sessionSearchInput.value;
}
function applySessionSearch(raw: string) {
  if (sessionSearchTimer !== undefined) {
    clearTimeout(sessionSearchTimer);
    sessionSearchTimer = undefined;
  }
  syncSessionSearchClear();
  const next = raw.trim();
  if (next === sessionQuery) return;
  sessionQuery = next;
  selectAllMatching = false;
  selectedHomeSessions.clear();
  sessionPage = 0;
  void refresh();
}
function scheduleSessionSearch() {
  syncSessionSearchClear();
  if (sessionSearchTimer !== undefined) clearTimeout(sessionSearchTimer);
  sessionSearchTimer = setTimeout(() => {
    sessionSearchTimer = undefined;
    applySessionSearch(sessionSearchInput.value);
  }, 200);
}
sessionSearchInput.addEventListener('compositionstart', () => {
  sessionSearchComposing = true;
});
sessionSearchInput.addEventListener('compositionend', () => {
  sessionSearchComposing = false;
  scheduleSessionSearch();
});
sessionSearchInput.addEventListener('input', () => {
  if (sessionSearchComposing) {
    syncSessionSearchClear();
    return;
  }
  scheduleSessionSearch();
});
sessionSearchInput.addEventListener('search', () => {
  applySessionSearch(sessionSearchInput.value);
});
sessionSearchInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    applySessionSearch(sessionSearchInput.value);
  } else if (event.key === 'Escape' && (sessionSearchInput.value || sessionQuery)) {
    sessionSearchInput.value = '';
    applySessionSearch('');
  }
});
sessionSearchClear.addEventListener('click', () => {
  sessionSearchInput.value = '';
  applySessionSearch('');
  sessionSearchInput.focus?.();
});
syncSessionSearchClear();
function renderSessionSort() {
  for (const { key, id } of sessionSortColumns) {
    const active = sessionSort === key;
    el(id).setAttribute(
      'aria-sort',
      active ? (sessionDir === 'asc' ? 'ascending' : 'descending') : 'none',
    );
  }
}
function changeSessionSort(key: SessionSort) {
  if (sessionSort === key) sessionDir = sessionDir === 'desc' ? 'asc' : 'desc';
  else {
    sessionSort = key;
    sessionDir = 'desc';
  }
  sessionPage = 0;
  renderSessionSort();
  void refresh();
}
for (const { key, id } of sessionSortColumns)
  el(id).addEventListener('click', () => changeSessionSort(key));
renderSessionSort();

class ApiResponseError extends Error {
  constructor(status: number) {
    super(`读取失败（${status}）`);
    this.status = status;
  }
  readonly status: number;
}
function readDeadline(signal?: AbortSignal | null): AbortSignal {
  const deadline = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}
async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const method = options?.method?.toUpperCase() ?? 'GET';
  const signal = method === 'GET' ? readDeadline(options?.signal) : undefined;
  try {
    const response = await fetch(path, signal ? { ...options, signal } : options);
    if (!response.ok) throw new ApiResponseError(response.status);
    return (response.status === 204 ? null : await response.json()) as T;
  } catch (error) {
    // 浏览器读取响应正文时可能把超时表现为 AbortError，使用请求信号的原始原因。
    throw signal?.aborted ? signal.reason : error;
  }
}
function isTimeout(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'TimeoutError';
}
// 切换选择后旧请求的结果不能再覆写新选择；调用方 abort 后要能认出这次失败不是真错误。
function isAbort(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'AbortError';
}
function newAbortController(): AbortController | undefined {
  return typeof AbortController === 'function' ? new AbortController() : undefined;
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
interface ContentViewState {
  open: boolean;
  raw?: boolean;
  wrapped?: boolean;
}
interface ContentViewControl {
  key: string;
  read(): Partial<ContentViewState>;
  restore(state: ContentViewState): void;
}
const contentViewControls = new WeakMap<HTMLElement, ContentViewControl>();
interface ContentViews {
  states: Map<string, ContentViewState>;
  restored: WeakSet<HTMLElement>;
}
let restoringContentViews: ContentViews | undefined;
// Message positions and block paths stay stable when a reply or backfilled thinking is added.
// Include the parent folds, so a tool definition and a message never share view state.
function visitContentViews(
  root: HTMLElement,
  visit: (box: HTMLDetailsElement, key: string) => void,
) {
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
function restoreContentViews(root: HTMLElement, views: ContentViews) {
  visitContentViews(root, (box, key) => {
    const state = views.states.get(key);
    if (!state || views.restored.has(box)) return;
    views.restored.add(box);
    box.open = state.open;
    if (state.open) groupPopulate.get(box)?.();
    contentViewControls.get(box)?.restore(state);
  });
}
function preserveContentViews(draw: () => void) {
  const content = el('content');
  // A metrics frame can arrive before the previous redraw has appended its final groups.
  const pending = appendingGeneration === appendGeneration ? appendingContentViews : undefined;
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
function dump(title: string, value: unknown, lazy = true) {
  const box = node('details');
  box.append(node('summary', title));
  const state: JsonWrapState = { wrapped: false };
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
    read: () => ({ wrapped: state.wrapped }),
    restore: (view) => {
      state.wrapped = view.wrapped ?? false;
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
type JsonWrapState = { wrapped: boolean };
// 只对对象／数组启用；超过上限直接按纯文本显示，避免一次展开卡住页面。
function jsonText(text: string, pretty = false): string | undefined {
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
function createCopyButton(getText: () => string, label = '复制内容'): HTMLButtonElement {
  const button = node('button', undefined, 'copy-btn') as HTMLButtonElement;
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.title = label;
  let copyEpoch = 0;
  button.addEventListener('click', (event) => {
    event?.stopPropagation?.();
    void copyTextToClipboard(getText()).then((ok) => {
      if (!ok) return;
      const epoch = ++copyEpoch;
      button.dataset.copied = 'true';
      button.title = '已复制';
      showToast('已复制到剪贴板');
      scheduleUiReset(() => {
        if (copyEpoch === epoch) {
          delete button.dataset.copied;
          button.title = label;
        }
      }, 1600);
    });
  });
  button.addEventListener('dblclick', (event) => event?.stopPropagation?.());
  return button;
}
function jsonView(text: string, state: JsonWrapState = { wrapped: false }): HTMLElement {
  const wrap = node('div', undefined, 'json-view-wrap');
  const pre = node('pre', undefined, 'json-view');
  pre.dataset.wrap = String(state.wrapped);
  const button = node('button', undefined, 'json-wrap');
  button.type = 'button';
  button.setAttribute('aria-label', '自动换行');
  button.setAttribute('aria-pressed', String(state.wrapped));
  button.title = state.wrapped ? '取消自动换行' : '自动换行';
  button.addEventListener('click', () => {
    state.wrapped = !state.wrapped;
    pre.dataset.wrap = String(state.wrapped);
    button.setAttribute('aria-pressed', String(state.wrapped));
    button.title = state.wrapped ? '取消自动换行' : '自动换行';
  });
  button.addEventListener('dblclick', (event) => event.stopPropagation());
  const copy = createCopyButton(() => text, '复制 JSON');
  const toolbar = node('div', undefined, 'json-toolbar');
  toolbar.append(button, copy);
  wrap.append(toolbar, pre);
  if (text.length > jsonHighlightLimit) {
    pre.textContent = text;
    return wrap;
  }
  const token =
    /("(?:\\.|[^"\\])*")(?=\s*:)|("(?:\\.|[^"\\])*")|\b(true|false)\b|\b(null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\],:])/g;
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    const row = node('span', undefined, 'json-line');
    row.dataset.line = String(index + 1);
    let offset = 0;
    for (const match of line.matchAll(token)) {
      if (match.index > offset) row.append(node('span', line.slice(offset, match.index)));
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
      row.append(node('span', match[0], className));
      offset = match.index + match[0].length;
    }
    if (offset < line.length) row.append(node('span', line.slice(offset)));
    pre.append(row);
    // 纯展示用的换行：复制时仍是完整 JSON，但不会占一个可见行。
    if (index < lines.length - 1) pre.append(node('span', '\n', 'json-eol'));
  }
  return wrap;
}
function jsonOrPre(text: string, pretty = false, state?: JsonWrapState): HTMLElement {
  const json = jsonText(text, pretty);
  return json === undefined ? node('pre', text) : jsonView(json, state);
}
function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
// 长列表分批插入：每帧只做几毫秒，输入和点击不会排在一整次同步渲染后面。新一轮渲染开始后
// 旧批次立刻作废，避免旧内容补进已经换过的页面。
const appendChunk = 8;
let appendGeneration = 0;
let appendingGeneration: number | undefined;
let appendingContentViews: ContentViews | undefined;
function appendBatched(target: HTMLElement, items: HTMLElement[], generation: number): void {
  const views = restoringContentViews;
  const append = (batch: HTMLElement[]) => {
    target.append(...batch);
    if (views) for (const item of batch) restoreContentViews(item, views);
  };
  appendingGeneration = undefined;
  appendingContentViews = undefined;
  if (items.length <= appendChunk || typeof requestAnimationFrame !== 'function') {
    append(items);
    return;
  }
  appendingGeneration = generation;
  appendingContentViews = views;
  let index = 0;
  const step = () => {
    if (generation !== appendGeneration) return;
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    while (index < items.length) {
      append(items.slice(index, index + appendChunk));
      index += appendChunk;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - started >= 8) break;
    }
    if (index < items.length) requestAnimationFrame(step);
    else {
      appendingGeneration = undefined;
      appendingContentViews = undefined;
    }
  };
  step();
}
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? String(value));
}
// 标题预览只读开头一段：正文可能上百万字符，整段 split/压平会让渲染本身变成瓶颈。
const previewHeadLimit = 4096;
function previewOf(text: string): string {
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
  if (clipped) return `${snippet} · ${text.length} 字符`;
  return text.length ? `空白字符 · ${text.length} 字符` : '';
}
// 分组标题里的字符数只要数量级：递归累加字符串长度，不必对每条消息做一遍 JSON 序列化。
// 图片按 token 计数（图片块自己显示 token），base64 本体不计入字符，否则一轮的字符数会被图片撑到几万。
const imagePartTypes = ['image', 'image_url', 'input_image'];
function isImagePart(data: Record<string, unknown> | undefined): boolean {
  return data !== undefined && imagePartTypes.includes(String(data.type));
}
function messageChars(value: unknown): number {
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
function messageImages(value: unknown): number {
  if (Array.isArray(value))
    return value.reduce<number>((total, item) => total + messageImages(item), 0);
  const data = object(value);
  if (!data) return 0;
  const self = isImagePart(data) ? 1 : 0;
  return Object.values(data).reduce<number>((total, item) => total + messageImages(item), self);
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
let tokenImageUnits: Record<string, number> = {};
let tokenUnknownImages: string[] = [];
let tokenUnknownReasoning: string[] = [];
let tokenProfile: BackendProfile = { hidden: null, messages: 1, tools: 1 };
// 旧服务只返回一个数，没有按后端标定的基线估算值与工具口径，页面据实说明而不是装作已标定。
let tokenLegacy = false;
let tokenReady = false;
// 各块百分比的基准：有实测输入就用实测值，请求还没结束（没有 usage）时退回分块估算合计，
// 这样流式过程中占比不会整片消失，请求完成后刷新又换成实测口径。
let tokenBase: number | undefined;
let tokenBaseMeasured = false;
function formatTokens(value: number): string {
  if (value >= 3_000_000_000) return `${(value / 1_000_000_000).toFixed(3)}B`;
  if (value >= 3_000_000) return `${(value / 1_000_000).toFixed(3)}M`;
  return value.toLocaleString('en-US');
}
function formatAxisNumber(scaled: number): string {
  const fixed =
    scaled >= 100 ? scaled.toFixed(0) : scaled >= 10 ? scaled.toFixed(1) : scaled.toFixed(2);
  return fixed.replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
}
function formatAxisTokens(value: number, axisMax: number): string {
  const rounded = Math.round(value);
  if (rounded === 0) return '0';
  const scale = Math.max(axisMax, rounded);
  if (scale >= 1_000_000_000_000) return `${formatAxisNumber(value / 1_000_000_000_000)}T`;
  if (scale >= 1_000_000_000) return `${formatAxisNumber(value / 1_000_000_000)}B`;
  if (scale >= 1_000_000) return `${formatAxisNumber(value / 1_000_000)}M`;
  if (scale >= 10_000) return `${formatAxisNumber(value / 1_000)}K`;
  return rounded.toLocaleString('en-US');
}
function formatBytes(value: number | undefined): string {
  if (value === undefined) return '未知';
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(2)} KiB`;
  return `${value} B`;
}
function formatTokenChange(value: number): string {
  return `${value < 0 ? '-' : '+'}${formatTokens(Math.abs(value))}`;
}
function tokenOrUnknown(value: number | undefined): string {
  return value === undefined ? '未知' : formatTokens(value);
}
function tokenLabel(tokens: number): string {
  return `≈${formatTokens(tokens)} token`;
}
function blockTokenLabel(tokens: number | undefined): string {
  return tokens === undefined ? '' : `${formatTokens(tokens)} token`;
}
function blockShare(tokens: number | undefined, override?: string): HTMLElement {
  const ratio =
    tokens !== undefined && tokenBase !== undefined && tokenBase > 0
      ? (tokens / tokenBase) * 100
      : undefined;
  // 非零但不足 0.1% 的块不显示成 0.0%：那看起来像算错了。
  const share =
    ratio === undefined ? '' : ratio > 0 && ratio < 0.1 ? '<0.1%' : `${ratio.toFixed(1)}%`;
  const label = node('span', share, 'block-share');
  label.title = share
    ? (override ??
      (tokenBaseMeasured
        ? '估算占输入 token 的比例'
        : mode === 'pi-current'
          ? '估算占当前 Pi 上下文估算合计的比例，尚无实际请求 usage'
          : '估算占分块估算合计的比例（本次请求尚未返回 usage）'))
    : '';
  return label;
}
// 分块估算只覆盖能显示和编辑的上下文；服务端模板、隐藏内容与估算误差没有对应的块，
// 单独列一行，屏幕上各块的百分比之和才等于 100%，同时不把它们伪装成上下文块。
function contextRemainder(
  total: number | undefined,
  input: number | undefined,
): HTMLElement | null {
  if (total === undefined || input === undefined || input <= 0 || total >= input) return null;
  const missing = input - total;
  const share = (missing / input) * 100;
  return node(
    'p',
    `未归入内容块 ≈${formatTokens(missing)} token · ${share.toFixed(1)}%：服务端模板、隐藏内容与估算残差，无法归到具体块。`,
    'context-remainder',
  );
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

function estimatedContextTokens(estimate: TokenEstimate): number {
  const profile = profileOf(estimate.scale);
  const tools = estimate.units.tools ?? 0;
  const images = Object.values(estimate.imageUnits ?? {}).reduce((sum, count) => sum + count, 0);
  return (
    Math.round(tools * profile.tools) +
    Math.round((estimate.estimated - tools - images) * profile.messages) +
    images
  );
}

// 内容块与 JSON 路径一一对应；拿不到路径（例如本次响应、图片）就不显示数字。
function unitTokens(path: string | undefined): number | undefined {
  if (path === undefined || tokenUnknownImages.includes(path)) return undefined;
  if (tokenImageUnits[path] !== undefined) return tokenImageUnits[path];
  const value = tokenUnits[path];
  if (value === undefined) return undefined;
  const factor =
    path === 'tools' || path.startsWith('tools[') ? tokenProfile.tools : tokenProfile.messages;
  return Math.round(value * factor);
}
// Index each unit once: collapsed rounds must not rescan every token unit for every message.
let indexedTokenUnits: typeof tokenUnits | undefined;
let indexedImageUnits: typeof tokenImageUnits | undefined;
let indexedUnknownImages: typeof tokenUnknownImages | undefined;
let indexedUnknownReasoning: typeof tokenUnknownReasoning | undefined;
let tokensByMessage = new Map<number, { text: number; images: number; unknown: boolean }>();
function indexMessageTokens() {
  if (
    indexedTokenUnits === tokenUnits &&
    indexedImageUnits === tokenImageUnits &&
    indexedUnknownImages === tokenUnknownImages &&
    indexedUnknownReasoning === tokenUnknownReasoning
  )
    return;
  indexedTokenUnits = tokenUnits;
  indexedImageUnits = tokenImageUnits;
  indexedUnknownImages = tokenUnknownImages;
  indexedUnknownReasoning = tokenUnknownReasoning;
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
  for (const [path, count] of Object.entries(tokenUnits)) {
    if (/\.skills\[\d+\]$/.test(path)) continue;
    const value = unit(path);
    if (value) value.text += count;
  }
  for (const [path, count] of Object.entries(tokenImageUnits)) {
    const value = unit(path);
    if (value) value.images += count;
  }
  for (const path of [...tokenUnknownImages, ...tokenUnknownReasoning]) {
    const value = unit(path);
    if (value) value.unknown = true;
  }
}
// 一条消息的估算值 = 该消息名下所有单元之和（正文分段、思考、工具调用等）。
function messageTokens(indexes: number[]): number | undefined {
  if (!tokenReady) return undefined;
  indexMessageTokens();
  let total = 0;
  let images = 0;
  for (const index of indexes) {
    const value = tokensByMessage.get(index);
    if (value?.unknown) return undefined;
    // 补显示的思考没进请求，units 里没有它，单独加上才和消息块的显示对得上。
    total += (value?.text ?? 0) + (backfilledTokens[index] ?? 0);
    images += value?.images ?? 0;
  }
  return Math.round(total * tokenProfile.messages) + images;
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
const renderedContentLimit = 200_000;
// A small safe Markdown subset: never interpret model output as HTML.
function renderedContent(text: string, jsonState?: JsonWrapState): HTMLElement {
  const json = jsonText(text, true);
  if (json !== undefined) return jsonView(json, jsonState);
  if (text.length > renderedContentLimit) return node('pre', text);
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
  const appendCodeBlock = (lines: string[]) => {
    const snippet = lines.join('\n');
    const wrap = node('div', undefined, 'code-block-wrap');
    const toolbar = node('div', undefined, 'code-toolbar');
    toolbar.append(createCopyButton(() => snippet, '复制代码'));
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
    inline(paragraph, heading?.[2] ?? (bullet ? `• ${bullet[1]}` : line));
    body.append(paragraph);
  }
  if (code !== null) appendCodeBlock(code);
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
    contentViewControls.set(item, {
      key: `skill:${index}:${name}`,
      read: () => ({ raw }),
      restore: (view) => {
        raw = view.open && (view.raw ?? false);
        render();
      },
    });
    render();
    item.append(summary, body);
    list.append(item);
    offset = entry.index + entry[0].length;
  }
  if (offset < text.length) list.append(node('pre', text.slice(offset)));
  return list;
}
function addClass(element: HTMLElement, name: string) {
  const names = element.className ? element.className.split(' ') : [];
  if (!names.includes(name)) element.className = [...names, name].join(' ');
}
function removeClass(element: HTMLElement, name: string) {
  if (!element.className) return;
  element.className = element.className
    .split(' ')
    .filter((item) => item && item !== name)
    .join(' ');
}
function findElement(
  root: HTMLElement,
  predicate: (item: HTMLElement) => boolean,
): HTMLElement | undefined {
  if (predicate(root)) return root;
  for (const child of Array.from(root.children)) {
    const found = findElement(child as HTMLElement, predicate);
    if (found) return found;
  }
  return undefined;
}
function collectElements(
  root: HTMLElement,
  predicate: (item: HTMLElement) => boolean,
  out: HTMLElement[] = [],
): HTMLElement[] {
  if (predicate(root)) out.push(root);
  for (const child of Array.from(root.children)) {
    collectElements(child as HTMLElement, predicate, out);
  }
  return out;
}
const blockPopulate = new WeakMap<HTMLElement, () => void>();

type RequestTextChange = {
  path: string;
  kind: 'edit' | 'append';
  before?: string;
  after?: string;
  prefix?: string;
  suffix?: string;
  range?: { start: number; end: number };
};
type RequestComparison =
  | {
      status: 'compared';
      previousId?: string;
      previousCreatedAt: string;
      changes: RequestTextChange[];
      contextChanges?: RequestTextChange[];
    }
  | { status: 'no-previous' | 'not-captured' | 'previous-not-captured' };

type ContextDiffIndex = {
  status: RequestComparison['status'] | 'loading';
  toolsHasEdit: boolean;
  toolsWholeChanges: RequestTextChange[];
  toolEdits: Map<number, RequestTextChange[]>;
  appendedMessages: Set<number>;
  messageAppends: Set<number>;
  editedMessages: Set<number>;
  messageEdits: Map<number, RequestTextChange[]>;
  deletedMessages: { index: number; change: RequestTextChange }[];
  pathChanges: Map<string, RequestTextChange[]>;
  allChanges: RequestTextChange[];
};

function buildContextDiff(result?: RequestComparison): ContextDiffIndex {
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

type BlockDiffInfo = {
  textChanges: RequestTextChange[];
  extraChanges: RequestTextChange[];
  addedWhole?: boolean;
};

function matchingPathChanges(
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
      if (end < sectionRange.start || start > sectionRange.end) continue;
      if (start === end && (start < sectionRange.start || start > sectionRange.end)) continue;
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

function renderDiffText(text: string, changes: RequestTextChange[]): HTMLElement {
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
      del.title = '较上次请求删除或替换的旧内容';
      pre.append(del);
    }
    if (end > start) {
      const mark = node(
        'mark',
        text.slice(start, end),
        change.kind === 'append' ? 'context-diff-append' : 'context-diff-edit',
      );
      mark.title = change.kind === 'append' ? '本次末尾追加内容' : '较上次请求改动的新内容';
      pre.append(mark);
    }
    cursor = end;
  }
  if (cursor < text.length) pre.append(text.slice(cursor));
  return pre;
}

function renderUnclaimedMessageDiff(changes: RequestTextChange[], base: string): HTMLElement {
  const wrap = node('div', undefined, 'context-diff-inline-list context-diff-unclaimed');
  const insertedWhole = changes.some(
    (c) => c.path === base && c.before === undefined && c.after !== undefined,
  );
  if (insertedWhole) {
    wrap.append(
      node('p', '较上次请求在前文位置新增了此条消息（非末尾追加）。', 'context-diff-note'),
    );
  }
  for (const change of changes) {
    if (change.path === base && change.before === undefined && change.after !== undefined) continue;
    const row = node('div', undefined, 'context-diff-inline-row');
    const rel = change.path.startsWith(`${base}.`)
      ? change.path.slice(base.length + 1)
      : change.path === base
        ? '消息整体'
        : change.path;
    const label =
      change.before !== undefined && change.after === undefined
        ? `已删除字段：${rel}`
        : change.before === undefined && change.after !== undefined
          ? `新增字段：${rel}`
          : `字段变动：${rel}`;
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

function renderInlineDiffList(changes: RequestTextChange[]): HTMLElement {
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

function parseDeletedMessage(before?: string): Record<string, unknown> | undefined {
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

function deletedMessageCard(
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
      heading.textContent = `已删除 · ${heading.textContent}`;
      heading.append(node('span', '前文删除', 'diff-tag diff-tag-edit'));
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
  const heading = node('h3', `已删除的历史消息（原位置 #${originalIndex + 1}）`);
  heading.append(node('span', '前文删除', 'diff-tag diff-tag-edit'));
  item.append(heading);
  const pre = node('pre', undefined, 'context-diff-text');
  pre.append(node('del', change.before ?? '', 'context-diff-del'));
  item.append(pre);
  return item;
}

function block(
  kind: string,
  value: unknown,
  description = '',
  rawValue: unknown = value,
  expanded = false,
  tokens?: number,
  path?: string,
  shareTitle?: string,
  diffInfo?: BlockDiffInfo,
) {
  let shownValue = value;
  let shownRaw = rawValue;
  const box = node('details', undefined, `content-block block-${kind}`);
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
    node('span', blockLabels[kind] ?? kind, `badge badge-${kind}`),
    ...(hasBlockEdit
      ? [node('span', '前文差异', 'diff-tag diff-tag-edit')]
      : hasBlockAppend
        ? [node('span', diffInfo?.addedWhole ? '新增' : '末尾追加', 'diff-tag diff-tag-new')]
        : []),
    node('span', description, 'block-description'),
    previewNode,
    node('span', blockTokenLabel(tokens), 'block-tokens'),
  );
  const body = node('div', undefined, 'block-body');
  body.tabIndex = 0;
  const jsonState: JsonWrapState = { wrapped: false };
  let raw = false;
  let remoteImageLoaded = false;
  let populated = false;
  // Compact current-context images arrive as path-addressed stubs; fetch the exact part on first
  // expansion and leave the legacy full-payload rendering untouched.
  let compactImageLoaded = false;
  let compactImageState: 'idle' | 'loading' | 'error' = 'idle';
  let compactImageError = '';
  const loadCompactImage = async (ref: string) => {
    const expected = piCurrentSnapshotId;
    const version = piCurrentVersion;
    const params = new URLSearchParams({
      session: sessionId ?? '',
      snapshot: expected ?? '',
      path: ref,
    });
    if (piCurrentInstance) params.set('instance', piCurrentInstance);
    try {
      const loaded = await api<{ snapshotId: string; value: unknown }>(
        `/api/pi/current/content?${params}`,
      );
      if (version !== piCurrentVersion || expected !== piCurrentSnapshotId) return;
      shownValue = loaded.value;
      shownRaw = loaded.value;
      text = undefined;
      rawText = undefined;
      compactImageLoaded = true;
      compactImageState = 'idle';
      renderBody();
    } catch (error) {
      if (version !== piCurrentVersion || expected !== piCurrentSnapshotId || isAbort(error))
        return;
      compactImageState = 'error';
      compactImageError =
        error instanceof ApiResponseError && error.status === 409
          ? '当前上下文已更新，请刷新页面'
          : error instanceof Error
            ? error.message
            : String(error);
      renderBody();
    }
  };
  const renderBody = () => {
    populated = true;
    body.dataset.view = raw ? 'raw' : 'rendered';
    box.dataset.view = body.dataset.view;
    body.title = raw ? '原文 · 双击或按 Enter 返回渲染内容' : '渲染内容 · 双击或按 Enter 查看原文';
    body.setAttribute('aria-label', body.title);
    const image = kind === 'image' ? object(shownValue) : undefined;
    const loom = object(image?.loom);
    const loomRef = typeof loom?.ref === 'string' ? loom.ref : undefined;
    if (kind === 'image' && loomRef && !compactImageLoaded) {
      if (compactImageState === 'idle') {
        compactImageState = 'loading';
        void loadCompactImage(loomRef);
      }
      if (!raw) {
        if (compactImageState === 'error') {
          const retry = node('button', '重新加载图片');
          retry.type = 'button';
          retry.addEventListener('click', () => {
            compactImageState = 'idle';
            compactImageError = '';
            renderBody();
          });
          body.replaceChildren(node('p', `图片按需加载失败：${compactImageError}`, 'note'), retry);
        } else body.replaceChildren(node('p', '正在加载图片…', 'muted'));
        return;
      }
    }
    const source = object(image?.source);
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
    if (!raw && /^https?:\/\//i.test(src) && !remoteImageLoaded) {
      const load = node('button', '加载外部图片');
      load.setAttribute('type', 'button');
      load.addEventListener('click', () => {
        remoteImageLoaded = true;
        renderBody();
      });
      const urlText = node('span', src, 'muted');
      const wrap = node('div', undefined, 'remote-image-guard');
      wrap.append(load, urlText);
      body.replaceChildren(wrap);
    } else if (!raw && /^(?:https?:\/\/|data:image\/(?:png|jpeg|gif|webp);base64,)/i.test(src)) {
      const preview = node('img', undefined, 'image-preview');
      preview.setAttribute('referrerpolicy', 'no-referrer');
      preview.setAttribute('src', src);
      preview.setAttribute('alt', '图片');
      preview.addEventListener('error', () => body.replaceChildren(node('pre', textOfRaw())));
      body.replaceChildren(preview);
    } else {
      const textChanges =
        !raw && typeof shownValue === 'string' ? (diffInfo?.textChanges ?? []) : [];
      const extraChanges = !raw ? (diffInfo?.extraChanges ?? []) : [];
      const main =
        textChanges.length > 0
          ? renderDiffText(textOfValue(), textChanges)
          : raw || typeof shownValue !== 'string'
            ? jsonOrPre(textOfRaw(), false, jsonState)
            : kind === 'skills'
              ? (skillsContent(textOfValue(), path) ?? renderedContent(textOfValue(), jsonState))
              : renderedContent(textOfValue(), jsonState);
      if (extraChanges.length > 0) body.replaceChildren(renderInlineDiffList(extraChanges), main);
      else body.replaceChildren(main);
    }
  };
  blockPopulate.set(box, () => {
    if (!populated) renderBody();
  });
  const toggle = () => {
    raw = !raw;
    renderBody();
  };
  // Closing the block hides the content, so the dashed raw border must not survive it.
  box.addEventListener('toggle', () => {
    // 第一次展开才建正文；已经建过就保持用户当前的视图。
    if (box.open) {
      if (!populated) renderBody();
      return;
    }
    if (!raw) return;
    raw = false;
    renderBody();
  });
  summary.addEventListener('dblclick', (event) => {
    event.preventDefault();
    event.stopPropagation();
    // 折叠状态下双击标题：展开并切到原文，否则只能看到虚线边框却没有内容。
    box.open = true;
    raw = !raw;
    renderBody();
  });
  body.addEventListener('dblclick', toggle);
  body.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target === body) {
      event.preventDefault();
      toggle();
    }
  });
  // 折叠时也要能看出当前视图；正文节点等真正展开时再建。
  body.dataset.view = 'rendered';
  box.dataset.view = 'rendered';
  body.title = '渲染内容 · 双击或按 Enter 查看原文';
  body.setAttribute('aria-label', body.title);
  contentViewControls.set(box, {
    key: `block:${kind}:${path ?? description}`,
    read: () => ({ raw, wrapped: jsonState.wrapped }),
    restore: (view) => {
      const nextRaw = view.open && (view.raw ?? false);
      const wrapped = view.wrapped ?? false;
      const changed = raw !== nextRaw || jsonState.wrapped !== wrapped;
      raw = nextRaw;
      jsonState.wrapped = wrapped;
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
function toolEntry(tool: unknown, index: number, tokens?: number, edits?: RequestTextChange[]) {
  const call = object(tool);
  const fn = object(call?.function) ?? call;
  const name = String(fn?.name ?? call?.name ?? `工具 ${index + 1}`);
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
    ...(hasEdit ? [node('span', '前文差异', 'diff-tag diff-tag-edit')] : []),
    node('span', blockTokenLabel(tokens), 'block-tokens'),
  );
  const body = node('div', undefined, 'tool-body');
  body.tabIndex = 0;
  const jsonState: JsonWrapState = { wrapped: false };
  let raw = false;
  let populated = false;
  const descPathA = `tools[${index}].function.description`;
  const descPathB = `tools[${index}].description`;
  const descChanges = (edits ?? []).filter(
    (c) => (c.path === descPathA || c.path === descPathB) && c.range !== undefined,
  );
  const otherEdits = (edits ?? []).filter((c) => !descChanges.includes(c));
  const renderBody = () => {
    populated = true;
    body.dataset.view = raw ? 'raw' : 'rendered';
    item.dataset.view = body.dataset.view;
    body.title = raw ? '原文 · 双击或按 Enter 返回渲染内容' : '渲染内容 · 双击或按 Enter 查看原文';
    body.setAttribute('aria-label', body.title);
    if (raw) {
      body.replaceChildren(jsonOrPre(textOf(tool), false, jsonState));
      return;
    }
    const parts: HTMLElement[] = [];
    if (otherEdits.length > 0) parts.push(renderInlineDiffList(otherEdits));
    if (descChanges.length > 0 && description) {
      const descWrap = node('div', undefined, 'tool-description');
      descWrap.append(renderDiffText(description, descChanges));
      parts.push(descWrap);
    } else {
      parts.push(node('p', description || '无描述', 'tool-description'));
    }
    parts.push(jsonOrPre(textOf(fn?.parameters ?? {}), false, jsonState));
    body.replaceChildren(...parts);
  };
  blockPopulate.set(item, () => {
    if (!populated) renderBody();
  });
  const toggle = () => {
    raw = !raw;
    renderBody();
  };
  // Closing the block hides the content, so the dashed raw border must not survive it.
  item.addEventListener('toggle', () => {
    if (item.open) {
      // 工具定义可能很大（几十个参数）：第一次展开才序列化。
      if (!populated) renderBody();
      return;
    }
    if (!raw) return;
    raw = false;
    renderBody();
  });
  summary.addEventListener('dblclick', (event) => {
    event.preventDefault();
    event.stopPropagation();
    item.open = true;
    raw = !raw;
    renderBody();
  });
  body.addEventListener('dblclick', toggle);
  body.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target === body) {
      event.preventDefault();
      toggle();
    }
  });
  body.dataset.view = 'rendered';
  item.dataset.view = 'rendered';
  contentViewControls.set(item, {
    key: `tool:${index}:${name}`,
    read: () => ({ raw, wrapped: jsonState.wrapped }),
    restore: (view) => {
      const nextRaw = view.open && (view.raw ?? false);
      const wrapped = view.wrapped ?? false;
      const changed = raw !== nextRaw || jsonState.wrapped !== wrapped;
      raw = nextRaw;
      jsonState.wrapped = wrapped;
      if (view.open && (!populated || changed)) renderBody();
      else if (!view.open) populated = false;
    },
  });
  item.append(summary, body);
  return item;
}
// Tool definitions are context too: one block in their request position, one entry per tool.
function toolsBlock(value: unknown, diff?: ContextDiffIndex) {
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
    node('span', blockLabels.tools, 'badge badge-tools'),
    ...(diff?.toolsHasEdit ? [node('span', '前文差异', 'diff-tag diff-tag-edit')] : []),
    node('span', `${tools.length} 个工具，按请求顺序`, 'block-description'),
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
// A foldable group of messages: one shared shape for the leading instructions and for one turn of
// the conversation. The heading says what the group holds; the messages inside keep their own
// headings and content blocks, so nothing is flattened or reordered.
// 描述由若干段拼成，个别段（如图片张数）带自己的样式，所以用文本节点而不是大段字符串。
function descriptionSpan(description: string | (string | HTMLElement)[]) {
  const span = node('span', undefined, 'block-description');
  if (typeof description === 'string') {
    span.textContent = description;
    return span;
  }
  for (const part of description) span.append(typeof part === 'string' ? node('span', part) : part);
  return span;
}
function groupBlock(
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
) {
  const box = node('details', undefined, `content-block ${boxClass}`);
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
// 跳转前要知道目标在哪一组：折叠组按标题里的轮次信息回答，命中后再展开并建内容。
const groupCovers = new WeakMap<HTMLElement, (key: string) => boolean>();
const groupPopulate = new WeakMap<HTMLElement, () => void>();
const groupStateKeys = new WeakMap<HTMLElement, string>();
function groupKeyOf(box: HTMLElement): string | undefined {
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
function revealGroups(key: string | undefined): void {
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
// The leading instructions fold as one unit, like the tool definitions: pi folds every plugin section
// (skills, mcp, memory, project instructions) into the leading system/developer text, so the whole
// prefix is one block on the page.
function instructionsBlock(
  messages: Record<string, unknown>[],
  calls: Map<string, string>,
  lastUser: number,
  tokens?: number,
  diff?: ContextDiffIndex,
  deleted: { index: number; change: RequestTextChange }[] = [],
) {
  const chars = messages.reduce((total, message) => total + messageChars(message), 0);
  const hasEdit =
    deleted.length > 0 || messages.some((_, index) => diff?.editedMessages.has(index));
  const tags = hasEdit ? [node('span', '前文差异', 'diff-tag diff-tag-edit')] : [];
  const box = groupBlock(
    'block-instructions',
    'badge-system',
    '系统指令',
    `${messages.length} 条消息 · ${chars} 字符`,
    false,
    (body) => {
      messages.forEach((message, index) => {
        body.append(renderMessage(message, index, calls, index === lastUser, false, diff));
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
  if (hasEdit) addClass(box, 'diff-has-edit');
  return box;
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
  diff?: ContextDiffIndex,
  deleted: { index: number; change: RequestTextChange }[] = [],
) {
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
  const counts = `${userPreview(first)} · ${indexes.length} 条消息`;
  const description = images
    ? [counts, node('span', ` · ${images} 张图片`, 'round-images'), ` · ${chars} 字符`]
    : `${counts} · ${chars} 字符`;
  const tags: HTMLElement[] = [];
  if (hasEdit) tags.push(node('span', '前文差异', 'diff-tag diff-tag-edit'));
  if (hasNew) tags.push(node('span', '最新收发', 'diff-tag diff-tag-new'));
  const box = groupBlock(
    'block-round',
    'badge-round',
    `第 ${number} 轮`,
    description,
    opened,
    (body) => {
      const deletedByPos = new Map<number, { index: number; change: RequestTextChange }[]>();
      const trailingDeleted: { index: number; change: RequestTextChange }[] = [];
      for (const item of deleted) {
        const anchor = indexes.find((idx) => idx >= item.index);
        if (anchor === undefined) trailingDeleted.push(item);
        else {
          const list = deletedByPos.get(anchor) ?? [];
          list.push(item);
          deletedByPos.set(anchor, list);
        }
      }
      for (const index of indexes) {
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
          ),
        );
      }
      for (const item of trailingDeleted) {
        body.append(deletedMessageCard(item.change, item.index, calls));
      }
      if (!reply.length) return;
      body.append(
        node('div', `本次响应 · ${reply.length} 条消息（下一次请求才进入上下文）`, 'turn-response'),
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
  if (hasEdit) addClass(box, 'diff-has-edit');
  if (hasNew) addClass(box, 'diff-has-new');
  return box;
}
// pi 原始请求（bili 改写前）只在展开时去取：它能直接说明模型到底收到了什么。
function piOriginalRequestBlock(key: string) {
  const box = node('details', undefined, 'content-block');
  box.append(node('summary', 'pi 原始请求（bili 改写前）'));
  const body = node('div', undefined, 'block-body');
  let loaded = false;
  box.addEventListener('toggle', async () => {
    if (!box.open || loaded) return;
    loaded = true;
    body.replaceChildren(node('p', '读取中…', 'muted'));
    try {
      body.replaceChildren(
        dump('请求体', await api<unknown>(`/api/pi/payload/${encodeURIComponent(key)}`), false),
      );
    } catch (error) {
      loaded = false;
      body.replaceChildren(node('p', `原始请求读取失败：${String(error)}`, 'note'));
    }
  });
  box.append(body);
  return box;
}
function callDescription(value: unknown): string {
  const call = object(value);
  const fn = object(call?.function);
  return `${fn?.name ?? call?.name ?? '未知工具'}`;
}
// 工具调用的参数可能是 JSON 字符串（OpenAI），也可能已经是对象（pi／Anthropic）。
function callArguments(value: unknown): unknown {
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
function callPreview(value: unknown): string {
  const args = callArguments(value);
  const data = object(args);
  const command = data?.command ?? data?.cmd;
  if (typeof command === 'string') return command;
  if (typeof args === 'string') return args;
  return args === undefined ? '' : textOf(args);
}
function renderMessage(
  message: Record<string, unknown>,
  index: number,
  calls: Map<string, string>,
  expanded = false,
  excluded = false,
  diff?: ContextDiffIndex,
  isReply = false,
  initialNew = false,
) {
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
  const tool = typeof toolName === 'string' ? toolName : '未知工具';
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
      node('span', insertedEarlier ? '前文新增' : '前文差异', 'diff-tag diff-tag-edit'),
    );
  if (isReply) heading.append(node('span', '本次回复', 'diff-tag diff-tag-new'));
  else if (isAppended) heading.append(node('span', '本次新增', 'diff-tag diff-tag-new'));
  else if (hasAppend) heading.append(node('span', '末尾追加', 'diff-tag diff-tag-new'));
  else if (initialNew) heading.append(node('span', '本次发送', 'diff-tag diff-tag-new'));
  item.append(heading);
  const bodyNodes: HTMLElement[] = [];
  const claimed = new Set<RequestTextChange>();
  // 请求里这条消息没带思考，但 pi 侧有：按原位置补显示，和普通思考块一样，
  // token 与占比用服务端为这段思考单独估的值（它不在请求的 units 里）。
  const dropped = excluded ? undefined : droppedThinking[String(index)];
  const droppedTokens = excluded ? undefined : backfilledTokens[index];
  // 这一段没进请求，占比是「按实测输入估算」的对照值：悬停时说清，免得块加起来超过 100% 让人困惑。
  if (dropped)
    bodyNodes.push(
      block(
        'thinking',
        dropped,
        '',
        dropped,
        expanded,
        droppedTokens === undefined ? undefined : Math.round(droppedTokens * tokenProfile.messages),
        undefined,
        '这段思考没随本次请求发送；占比按估算对照，模型并没收到',
      ),
    );
  if (
    !excluded &&
    role === 'user' &&
    detail?.inferredUserTokens?.index === index &&
    !historyViewLeaf
  ) {
    bodyNodes.push(
      node(
        'p',
        `基于相邻请求差值反推 ≈${formatTokens(detail.inferredUserTokens.tokens)} token`,
        'muted',
      ),
    );
  }
  const add = (
    kind: string,
    value: unknown,
    description = '',
    rawValue: unknown = value,
    path?: string,
    sectionRange?: { start: number; end: number },
  ) =>
    bodyNodes.push(
      block(
        kind,
        value,
        description,
        rawValue,
        expanded,
        excluded ? undefined : unitTokens(path),
        path,
        undefined,
        !isReply && diff ? matchingPathChanges(diff, path, sectionRange, claimed) : undefined,
      ),
    );
  const addReasoning = (value: unknown, description: string, path: string | undefined) => {
    if (value == null || value === '') return;
    if (Array.isArray(value)) {
      value.forEach((part, index) => {
        addReasoning(part, description, path === undefined ? undefined : `${path}[${index}]`);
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
      readableReasoning(value) || '未提供可读思考文本。',
      opaque ? '加密推理状态或签名 · token 未知；数字仅为可读部分估算' : description,
      value,
      path,
    );
  };
  function content(value: unknown, envelope?: unknown, path?: string) {
    if (Array.isArray(value)) {
      value.forEach((part, position) => {
        content(part, undefined, path === undefined ? undefined : `${path}[${position}]`);
      });
      return;
    }
    if (typeof value === 'string') {
      // Empty placeholders carry no text; whitespace is retained because it can consume tokens.
      if (!value.length) return;
      if (role === 'system' || role === 'developer') {
        // A structured part is one source object, even when its text contains section markers.
        if (envelope !== undefined) {
          add('system', value, '', undefined, path);
          return;
        }
        // Explicit section delimiters only. Untagged plugin additions cannot be attributed.
        const markers =
          /<(skills|available_skills|project_context|project_instructions|mcp|mcp_servers|mcp_instructions|plugin|plugins|plugin_message|plugin_reference)(?:\s+[^<>]*?)?>[\s\S]*?<\/\1>/g;
        let offset = 0;
        let section = 0;
        const sectionPath = () =>
          path === undefined ? undefined : `${path}.sections[${section++}]`;
        for (const match of value.matchAll(markers)) {
          if (match.index > offset)
            add('system', value.slice(offset, match.index), '', undefined, sectionPath(), {
              start: offset,
              end: match.index,
            });
          const tag = match[1] ?? '';
          const kind = ['skills', 'available_skills'].includes(tag)
            ? 'skills'
            : tag.startsWith('mcp')
              ? 'mcp'
              : tag.startsWith('plugin')
                ? 'plugin'
                : 'memory';
          add(kind, match[0], tag, undefined, sectionPath(), {
            start: match.index,
            end: match.index + match[0].length,
          });
          offset = match.index + match[0].length;
        }
        if (offset < value.length || !value.length)
          add('system', value.slice(offset), '', undefined, sectionPath(), {
            start: offset,
            end: value.length,
          });
      } else add(result ? 'result' : 'text', value, association, undefined, path);
      return;
    }
    const part = object(value);
    const type = String(part?.type ?? 'unknown');
    if (type === 'text' && typeof part?.text === 'string') {
      content(part.text, part, path);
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
            : 'unknown';
      // 非文本分段也带上路径，分块 token 才能落到思考、工具调用、图片这些子块上。
      const description =
        kind === 'call'
          ? callDescription(value)
          : kind === 'image' && path && tokenUnknownImages.includes(path)
            ? '图片 token 未知'
            : type;
      add(kind, value, description, value, path);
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
    } else if (key === 'output') {
      add('result', value, association, value, `${base}.${key}`);
    } else if (['reasoning', 'reasoning_content', 'thinking', 'reasoning_details'].includes(key)) {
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
  for (const child of bodyNodes) item.append(child);
  return item;
}
type TokenMapKind =
  | 'system'
  | 'tools'
  | 'thinking'
  | 'output'
  | 'calls'
  | 'results'
  | 'user'
  | 'plugins'
  | 'unknown'
  | 'unattributed';
interface TokenMapBlock {
  key: string;
  kind: TokenMapKind;
  label: string;
  tokens: number;
  order: number;
  values: Map<string, unknown>;
  tokensByValue: Map<string, number>;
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
        if (match.index > offset) sections.push(value.slice(offset, match.index));
        sections.push(match[0]);
        offset = match.index + match[0].length;
      }
      if (offset < value.length || !value.length) sections.push(value.slice(offset));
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
  origins?: Readonly<Record<number, unknown>>,
): TokenMapBlock[] {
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
function renderTokenMap(
  request: Record<string, unknown>,
  input?: number,
  origins?: Readonly<Record<number, unknown>>,
): HTMLElement {
  const section = node('section', undefined, 'token-map');
  const heading = node('div', undefined, 'token-map-heading');
  const title = node('h2', '上下文 Token 分布');
  const back = node('button', '返回上一级');
  back.type = 'button';
  back.hidden = true;
  heading.append(title, back);
  section.append(heading);
  const blocks = tokenMapBlocks(request, origins);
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
  summaryParts.push('画布按已知内容占比绘制 · 逐层点开查看内容 · 双击最底层块定位上下文');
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
        button.title += ' · 双击定位上下文，Alt + ← 返回，Alt + → 前进';
        if (sizeClass.includes('token-map-micro')) button.setAttribute('aria-label', button.title);
        else
          button.setAttribute(
            'aria-description',
            `${share(rect.item.tokens)} · 双击定位上下文，Alt + ← 返回，Alt + → 前进`,
          );
        button.addEventListener('dblclick', () => {
          const path = entry?.key ?? entries(block)[0]?.key;
          if (path) void jumpToTokenPath(path);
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

let contextJumpHistory:
  | { left: number; top: number; generation: number; key: 'ArrowLeft' | 'ArrowRight' }
  | undefined;

function scrollToContextTarget(target: HTMLElement, left: number, top: number): void {
  contextJumpHistory = { left, top, generation: appendGeneration, key: 'ArrowLeft' };
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function jumpToTokenPath(path: string): Promise<void> {
  const left = window.scrollX;
  const top = window.scrollY;
  if (mode === 'raw') {
    mode = 'conversation';
    render();
  }
  const generation = appendGeneration;
  const index = /^messages\[(\d+)\]/.exec(path)?.[1];
  const content = el('content');
  while (generation === appendGeneration) {
    revealGroups(index);
    const details = Array.from(content.querySelectorAll<HTMLElement>('details'));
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
    if (appendingGeneration !== generation) break;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  if (generation === appendGeneration)
    setMetaText('无法在当前上下文中定位该内容，可能已被移除或修改。');
}

function readableReasoning(value: unknown): string {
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

let toolbarPrevTarget: string | undefined;
let toolbarNextTarget: string | undefined;
function syncToolbarNav() {
  const nav = document.getElementById('toolbar-nav');
  if (!nav) return;
  const prevBtn = document.getElementById('toolbar-prev') as HTMLButtonElement | null;
  const nextBtn = document.getElementById('toolbar-next') as HTMLButtonElement | null;
  const requests = currentRecords()
    .slice()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const show = mode !== 'pi-current' && requests.length > 1;
  nav.hidden = !show;
  const idx = requests.findIndex((item) => item.id === selected);
  toolbarPrevTarget = idx > 0 ? requests[idx - 1]?.id : undefined;
  toolbarNextTarget = idx >= 0 && idx < requests.length - 1 ? requests[idx + 1]?.id : undefined;
  if (prevBtn) prevBtn.disabled = !toolbarPrevTarget;
  if (nextBtn) nextBtn.disabled = !toolbarNextTarget;
}
function renderTabs() {
  el('conversation').setAttribute('aria-pressed', String(mode === 'conversation'));
  el('raw').setAttribute('aria-pressed', String(mode === 'raw'));
  el('pi-current').setAttribute('aria-pressed', String(mode === 'pi-current'));
  deleteButton.hidden = mode === 'pi-current';
  syncToolbarNav();
}
function showPiCurrent(result: PiCurrentView): void {
  if (mode !== 'pi-current') return;
  const key = JSON.stringify([result.state, result.snapshotId, result.instances, result.error]);
  if (piCurrentKey === key) return;
  const preserve = piCurrentKey !== '';
  piCurrentKey = key;
  if (preserve) preserveContentViews(() => drawPiCurrent(result));
  else drawPiCurrent(result);
}
function drawPiCurrent(result: PiCurrentView): void {
  appendGeneration++;
  const build = node('div', undefined, 'pi-current-view');
  const refresh = node('button', '刷新当前上下文');
  refresh.type = 'button';
  refresh.addEventListener('click', () => {
    cancelPiCurrent();
    piCurrentKey = '';
    void renderPiCurrent(true);
  });
  build.append(node('h2', 'Pi 当前上下文'), refresh);
  if (result.instances.length > 1) {
    const label = node('label', 'Pi 运行实例 ');
    const select = node('select');
    select.setAttribute('aria-label', 'Pi 运行实例');
    const placeholder = node('option', '请选择实例');
    placeholder.value = '';
    select.append(placeholder);
    for (const instance of result.instances) {
      const option = node(
        'option',
        `${instance.instanceId.slice(0, 8)} · 分支 ${instance.branchId ?? '空'}`,
      );
      option.value = instance.instanceId;
      select.append(option);
    }
    select.value = piCurrentInstance ?? '';
    select.addEventListener('change', () => {
      cancelPiCurrent();
      piCurrentInstance = select.value || undefined;
      piCurrentSnapshotId = undefined;
      piCurrentSnapshot = undefined;
      piCurrentKey = '';
      void renderPiCurrent(true);
    });
    label.append(select);
    build.append(label);
  }
  const snapshot = result.state === 'ready' ? piCurrentSnapshot : undefined;
  if (!snapshot) {
    el('token-map').replaceChildren();
    const reason =
      result.state === 'offline'
        ? '没有找到该会话的 Pi 本地记录。请确认会话文件仍在配置的 Pi 会话目录中；无需保持 Pi 在线或重新加载扩展。'
        : result.state === 'unsupported'
          ? '当前 Pi 版本没有提供实时上下文接口，请更新 Pi 后重新加载扩展。'
          : result.state === 'conflict'
            ? '这个会话有多个运行中的 Pi，请选择要查看的实例。'
            : result.state === 'error'
              ? `当前上下文读取失败：${result.error ?? '未知错误'}`
              : '正在向 Pi 读取当前上下文，通常在 2 秒内更新…';
    setMetaText('');
    build.append(node('p', reason, result.state === 'waiting' ? 'note' : 'note note-warn'));
  } else {
    setMetaPills([
      { text: new Date(snapshot.capturedAt).toLocaleString(), tone: 'muted' },
      { text: snapshot.model?.id ?? '未知模型', tone: 'mono' },
      { text: `思考 ${snapshot.thinkingLevel ?? '默认'}`, tone: 'accent' },
      { text: `当前分支 ${snapshot.branchId ?? '空'}`, tone: 'mono' },
    ]);
    build.append(
      node(
        'p',
        snapshot.source === 'session-file'
          ? '直接读取 Pi 会话记录，已应用记录中的分支、上下文编辑与压缩。读取结果不写入 Loom 数据库；尚未写入记录的运行时变化不在此视图中。'
          : '来自 Pi 当前活动分支，已应用上下文编辑与压缩。发送时扩展仍可能调整请求；页面在此保留的是当前原生上下文。',
        'note',
      ),
    );
    if (snapshot.sourcePath)
      build.append(
        node(
          'p',
          `Pi 记录：${snapshot.sourcePath} · 记录更新 ${new Date(snapshot.recordedAt ?? snapshot.capturedAt).toLocaleString()}`,
          'muted',
        ),
      );
    if (snapshot.partial)
      build.append(
        node('p', '记录末尾尚未写完，显示最后一条完整记录；写入完成后自动更新。', 'note note-warn'),
      );
    if (snapshot.busy)
      build.append(node('p', 'Pi 正在运行，显示目前已提交的上下文；完成后自动更新。', 'muted'));
    if (snapshot.omitted?.images)
      build.append(
        node(
          'p',
          `已省略 ${snapshot.omitted.images} 张内联图片（约 ${formatBytes(snapshot.omitted.bytes)}），展开消息时按需加载原图；文字与消息顺序保持不变。`,
          'muted',
        ),
      );
    const estimate = piCurrentTokens;
    droppedThinking = {};
    backfilledTokens = {};
    tokenUnits = estimate?.units ?? {};
    tokenImageUnits = estimate?.imageUnits ?? {};
    tokenUnknownImages = estimate?.unknownImages ?? [];
    tokenUnknownReasoning = estimate?.unknownReasoning ?? [];
    tokenProfile = profileOf(estimate?.scale);
    tokenLegacy = typeof estimate?.scale === 'number';
    tokenReady = estimate !== undefined;
    tokenBaseMeasured = false;
    piInferredUserTokens = {};
    const total = estimate ? estimatedContextTokens(estimate) : undefined;
    tokenBase = tokenUnknownImages.length || tokenUnknownReasoning.length ? undefined : total;
    build.append(
      node(
        'p',
        total === undefined
          ? 'Token 估算暂不可用。'
          : `分块估算合计 ${tokenLabel(total)}${tokenUnknownImages.length || tokenUnknownReasoning.length ? '（仅含已知部分，未知图片或推理状态不计算占比）' : ' · 占比按当前上下文估算合计计算'}；当前没有实际请求 usage。`,
        'request-metadata',
      ),
    );
    // Both sources use renderContext. Only an old server still needs the native adapter here.
    const legacyCalls = new Map<string, string>();
    const messages =
      snapshot.contextFormat === 'request'
        ? snapshot.messages
        : [
            ...(snapshot.systemPrompt ? [{ role: 'system', content: snapshot.systemPrompt }] : []),
            ...snapshot.messages
              .map((value) => object(value))
              .filter(
                (message): message is Record<string, unknown> =>
                  message !== undefined && message.role !== 'system',
              )
              .map((message) => piDisplay(message, legacyCalls)),
          ];
    const tools =
      snapshot.contextFormat === 'request'
        ? snapshot.tools
        : snapshot.tools.map((tool) => ({ type: 'function', function: tool }));
    el('token-map').replaceChildren(
      renderTokenMap(
        { model: snapshot.model?.id, messages, tools },
        undefined,
        snapshot.messageOrigins ??
          (snapshot.contextFormat === 'request'
            ? undefined
            : [
                ...(snapshot.systemPrompt ? [{ role: 'system' }] : []),
                ...snapshot.messages
                  .map((message) => object(message) ?? {})
                  .filter((message) => message.role !== 'system'),
              ]),
      ),
    );
    renderContext(build, { model: snapshot.model?.id, messages, tools }, [], {
      title: '当前上下文',
      contextTotal: total,
    });
  }
  el('pi-context-bar').hidden = true;
  el('content').replaceChildren(build);
}
async function renderPiCurrent(force = false): Promise<void> {
  if (
    sessionId === null ||
    pageSuspended ||
    document.visibilityState === 'hidden' ||
    piCurrentLoading
  )
    return;
  piCurrentLoading = true;
  const version = piCurrentVersion;
  const controller = newAbortController();
  piCurrentAbort = controller;
  const query = new URLSearchParams({ session: sessionId });
  if (piCurrentInstance) query.set('instance', piCurrentInstance);
  if (piCurrentSnapshotId && piCurrentSnapshot) query.set('since', piCurrentSnapshotId);
  if (force) query.set('refresh', '1');
  // Opt in to the bounded payload; older servers ignore the unknown parameter and stay legacy.
  query.set('compact', '1');
  try {
    const result = await api<PiCurrentView>(`/api/pi/current?${query}`, {
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (version !== piCurrentVersion) return;
    clearOperationError('pi-current');
    if (result.state === 'ready' && result.snapshot) {
      piCurrentSnapshot = result.snapshot;
      piCurrentTokens = result.tokens;
      piCurrentSnapshotId = result.snapshotId;
    } else if (result.state !== 'ready') {
      piCurrentTokens = undefined;
      piCurrentSnapshot = undefined;
      piCurrentSnapshotId = undefined;
    }
    piCurrentView = result;
    applySessionTitle(records);
    showPiCurrent(result);
  } catch (error) {
    if (version !== piCurrentVersion || isAbort(error)) return;
    piCurrentView = {
      state: 'error',
      instances: [],
      error: error instanceof Error ? error.message : String(error),
    };
    piCurrentKey = '';
    if (mode === 'pi-current') {
      showPiCurrent(piCurrentView);
      showError(error, 'pi-current');
    }
  } finally {
    if (piCurrentAbort === controller) {
      piCurrentAbort = undefined;
      piCurrentLoading = false;
    }
  }
}
type RequestComparisonState = {
  id: string;
  block: HTMLDetailsElement;
  body: HTMLElement;
  state: 'idle' | 'loading' | 'loaded' | 'error';
  abort?: AbortController | undefined;
  result?: RequestComparison;
  diff?: ContextDiffIndex;
};
let requestComparison: RequestComparisonState | undefined;

function renderComparison(body: HTMLElement, result: RequestComparison) {
  if (result.status !== 'compared') {
    const messages = {
      'no-previous': '此会话没有更早的请求记录。',
      'not-captured': '本次请求没有实际转发记录。',
      'previous-not-captured': '上一条记录缺少实际转发请求，无法比较。',
    };
    body.replaceChildren(node('p', messages[result.status], 'muted'));
    return;
  }
  const previous = new Date(result.previousCreatedAt).toLocaleString();
  body.replaceChildren(node('p', `对比同会话上一条请求 · ${previous}`, 'muted'));
  if (!result.changes.length) {
    body.append(node('p', '两次实际转发请求的内容一致。', 'muted'));
    return;
  }
  const legend = node('p', undefined, 'request-diff-legend');
  legend.append(
    node('mark', '末尾追加', 'request-diff-append'),
    node('mark', '前文改动', 'request-diff-edit'),
    node('del', '删除或被替换的旧内容', 'request-diff-edit'),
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

async function loadRequestComparison(entry: RequestComparisonState, force = false): Promise<void> {
  if (entry.state === 'loading') return;
  if (entry.state === 'loaded' && !force) return;
  entry.abort?.abort();
  const controller = newAbortController();
  entry.abort = controller;
  entry.state = 'loading';
  entry.body.replaceChildren(node('p', '正在读取请求差异…', 'muted'));
  try {
    const result = await api<RequestComparison>(
      `/api/requests/${encodeURIComponent(entry.id)}?compare=previous`,
      controller ? { signal: controller.signal } : {},
    );
    if (requestComparison !== entry || controller?.signal.aborted) return;
    entry.state = 'loaded';
    entry.result = result;
    entry.diff = buildContextDiff(result);
    renderComparison(entry.body, result);
    if (mode === 'conversation' && detail?.id === entry.id) {
      preserveContentViews(render);
    }
  } catch (error) {
    if (requestComparison !== entry || isAbort(error)) return;
    entry.state = 'error';
    entry.diff = buildContextDiff({ status: 'not-captured' });
    entry.body.replaceChildren(node('p', '请求差异读取失败。收起后重新展开可重试。', 'muted'));
  } finally {
    if (entry.abort === controller) entry.abort = undefined;
  }
}

function ensureRequestComparison(id: string, canCompare: boolean): RequestComparisonState {
  if (requestComparison?.id === id) {
    if (canCompare && requestComparison.state === 'idle') {
      void loadRequestComparison(requestComparison);
    }
    return requestComparison;
  }
  requestComparison?.abort?.abort();
  const block = node('details', undefined, 'request-comparison');
  const body = node('div', undefined, 'request-diff-body');
  block.append(node('summary', '与上一次发送对比'), body);
  const entry: RequestComparisonState = {
    id,
    block,
    body,
    state: canCompare ? 'idle' : 'loaded',
    ...(canCompare
      ? { diff: buildContextDiff(undefined) }
      : {
          result: { status: 'not-captured' },
          diff: buildContextDiff({ status: 'not-captured' }),
        }),
  };
  if (!canCompare && entry.result) renderComparison(body, entry.result);
  block.addEventListener('toggle', () => {
    if (!block.open) return;
    if (entry.state === 'idle' || entry.state === 'error') {
      void loadRequestComparison(entry, true);
    }
  });
  requestComparison = entry;
  if (canCompare) void loadRequestComparison(entry);
  return entry;
}

type DiffJumpTarget =
  | { kind: 'tools' }
  | { kind: 'tool'; toolIndex: number }
  | { kind: 'message'; messageIndex: number; groupKey?: string }
  | { kind: 'deleted'; deletedIndex: number; groupKey?: string };

let lastDiffJumpFocus: HTMLElement | undefined;

function highlightJumpFocus(target: HTMLElement) {
  if (lastDiffJumpFocus) removeClass(lastDiffJumpFocus, 'diff-jump-focus');
  addClass(target, 'diff-jump-focus');
  lastDiffJumpFocus = target;
  target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
}

let diffJumpSequence = 0;

async function jumpToDiffTarget(target: DiffJumpTarget, modeKind: 'new' | 'edit') {
  const jumpId = ++diffJumpSequence;
  const generation = appendGeneration;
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
  while (!card && appendingGeneration === generation && jumpId === diffJumpSequence) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    if (jumpId !== diffJumpSequence || generation !== appendGeneration) return;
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

function renderDiffJumpBar(
  newTargets: DiffJumpTarget[],
  editTargets: DiffJumpTarget[],
  loading: boolean,
): HTMLElement {
  const bar = node('div', undefined, 'diff-jump-bar');
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', '快速跳转到高亮区域');

  let newCursor = -1;
  let editCursor = -1;

  const newBtn = node('button', undefined, 'diff-jump-btn diff-jump-new') as HTMLButtonElement;
  newBtn.type = 'button';
  const newLabel = node('span', `最新收发 (${newTargets.length})`, 'diff-jump-label');
  newBtn.append(node('span', undefined, 'diff-swatch diff-swatch-new'), newLabel);
  newBtn.disabled = newTargets.length === 0;
  newBtn.title = newTargets.length
    ? '点击依次跳转到本次最新发送和收到的消息'
    : '当前请求没有可跳转的最新收发消息';
  newBtn.addEventListener('click', () => {
    if (!newTargets.length) return;
    newCursor = (newCursor + 1) % newTargets.length;
    newLabel.textContent = `最新收发 ${newCursor + 1}/${newTargets.length}`;
    const target = newTargets[newCursor];
    if (target) jumpToDiffTarget(target, 'new');
  });

  const editBtn = node('button', undefined, 'diff-jump-btn diff-jump-edit') as HTMLButtonElement;
  editBtn.type = 'button';
  const editLabel = node(
    'span',
    loading ? '前文差异 …' : `前文差异 (${editTargets.length})`,
    'diff-jump-label',
  );
  editBtn.append(node('span', undefined, 'diff-swatch diff-swatch-edit'), editLabel);
  editBtn.disabled = loading || editTargets.length === 0;
  editBtn.title = loading
    ? '正在与上一次请求对比…'
    : editTargets.length
      ? '点击依次跳转到与上一次请求不同的前文区域'
      : '前文与上一次请求无差异';
  editBtn.addEventListener('click', () => {
    if (!editTargets.length) return;
    editCursor = (editCursor + 1) % editTargets.length;
    editLabel.textContent = `前文差异 ${editCursor + 1}/${editTargets.length}`;
    const target = editTargets[editCursor];
    if (target) jumpToDiffTarget(target, 'edit');
  });

  bar.append(newBtn, editBtn);
  return bar;
}

function render() {
  if (mode === 'pi-current' || !detail) return;
  lastDiffJumpFocus = undefined;
  // 分块 token 由服务端估算并随响应下发；页面只负责按路径取值和换算。
  const estimate = detail.tokens;
  const reconstructed = detail.source === 'pi-history';
  const offline = detail.source === 'pi-offline';
  const missingForwarded = detail.forwardedRequest == null;
  const request = object(missingForwarded ? detail.request : detail.forwardedRequest) ?? {};
  droppedThinking = detail.piThinking ?? {};
  backfilledTokens = estimate?.backfilled ?? {};
  tokenUnits = estimate?.units ?? {};
  tokenImageUnits = estimate?.imageUnits ?? {};
  tokenUnknownImages = estimate?.unknownImages ?? [];
  tokenUnknownReasoning = estimate?.unknownReasoning ?? [];
  tokenLegacy = typeof estimate?.scale === 'number';
  tokenProfile = profileOf(estimate?.scale);
  tokenReady =
    Object.keys(tokenUnits).length > 0 ||
    Object.keys(tokenImageUnits).length > 0 ||
    Object.keys(backfilledTokens).length > 0;
  renderTabs();
  const httpStatus = detail.status;
  const statusTone: MetaTone =
    reconstructed || offline
      ? 'warn'
      : typeof httpStatus === 'number' && httpStatus >= 500
        ? 'danger'
        : typeof httpStatus === 'number' && httpStatus >= 400
          ? 'warn'
          : typeof httpStatus === 'number' && httpStatus >= 200 && httpStatus < 300
            ? 'ok'
            : 'muted';
  const captureText = piCaptureLabel(detail.piCapture);
  setMetaPills([
    { text: new Date(detail.createdAt).toLocaleString(), tone: 'muted' },
    { text: String(request.model ?? '未知模型'), tone: 'mono' },
    {
      text: reconstructed ? 'Pi 记录还原' : offline ? 'Pi 临时存档补录' : `HTTP ${detail.status}`,
      tone: statusTone,
    },
    ...(captureText ? [{ text: captureText, tone: 'accent' as const }] : []),
    { text: `分支 ${detail.branchId ?? '未提供'}`, tone: 'mono' },
  ]);
  markNoHistorySession(el('meta'), {
    source: currentPiSource(),
    piCapture: detail.piCapture,
    requests: 1,
  });
  // 选中请求时，pi 来源行仍贴在上下文区上方；没有来源或已隐藏就收起。
  renderPiBar();
  const content = el('content');
  content.replaceChildren();
  if (reconstructed)
    content.append(
      node(
        'p',
        '这条请求由 Pi 记录按模型响应边界还原，已转换为 Loom 的统一存储格式；未记录真实的上游请求参数、实际转发内容或原始响应流。',
        'note',
      ),
    );
  if (offline)
    content.append(
      node(
        'p',
        '这条请求来自 Pi 插件的临时存档，服务恢复后已补录；输入和最终回复来自插件，未捕获实际转发字节和原始响应流。',
        'note',
      ),
    );
  if (missingForwarded)
    content.append(
      node(
        'p',
        '未保存实际转发请求；以下显示收到的请求，无法确认与实际转发内容一致。',
        'note note-warn',
      ),
    );
  else if (!object(detail.forwardedRequest))
    content.append(
      node(
        'p',
        '实际转发请求的格式不是对象，无法按分块显示；请查看原始请求视图。',
        'note note-warn',
      ),
    );
  // 下一次回到「没有选中请求」的状态时要重新构建历史（它自己的缓存键已经不成立了）。
  piDetailKey = '';
  const state = records.find((item) => item.id === detail?.id)?.state ?? detail.state;
  if (state === 'in_progress')
    content.append(
      node(
        'p',
        '请求进行中，响应尚未完成；用量暂按已知内容估算，收到响应 usage 后自动更新本次请求。',
        'note note-info',
      ),
    );
  else if (state === 'interrupted' || !detail.response.complete || detail.error)
    content.append(
      node(
        'p',
        `记录不完整：${detail.error ?? '响应未正常结束或无法完整解析'}。原始响应仍可查看。`,
        'note note-warn',
      ),
    );
  const cache = cacheStats(detail.response.usage);
  const input = cache.input;
  // 先用实测输入占位；没有 usage 时下面会用分块估算合计兜底。
  tokenBase = input;
  tokenBaseMeasured = input !== undefined;
  const output = cache.output;
  const cached = cache.cached;
  const rate = cache.rate === undefined ? '未知' : `${cache.rate.toFixed(1)}%`;
  const stats = node('section', undefined, 'request-metadata');
  const usageStrip = node('div', undefined, 'usage-strip');
  const usageCell = (label: string, value: string, extraClass = '') => {
    const cell = node('div', label, extraClass ? `usage-cell ${extraClass}` : 'usage-cell');
    cell.append(node('strong', value, 'usage-value'));
    return cell;
  };
  const sep = () => {
    const s = node('span', ' · ', 'usage-sep');
    s.setAttribute('aria-hidden', 'true');
    return s;
  };
  const sizeCell = usageCell(
    '本次请求体大小：',
    `${formatBytes(detail.requestBodyBytes)}${reconstructed ? '（还原体）' : offline ? '（插件存档）' : ''}`,
    'usage-size',
  );
  sizeCell.title = `${detail.requestBodyBytes === undefined ? '字节数未知' : `${detail.requestBodyBytes.toLocaleString('en-US')} 字节`}；按保存的${reconstructed ? '还原请求' : offline ? '插件存档请求' : '转发请求'} JSON 重新序列化后的 UTF-8 字节数计算，不含 HTTP 头及原始空白；不是 token 数。`;
  usageStrip.append(
    usageCell('输入 token：', tokenOrUnknown(input)),
    sep(),
    usageCell('输出 token：', tokenOrUnknown(output)),
    sep(),
    usageCell('缓存命中 token：', tokenOrUnknown(cached)),
    sep(),
    usageCell('缓存命中率：', rate, cache.rate !== undefined ? 'usage-rate' : ''),
    sep(),
    sizeCell,
  );
  stats.append(node('h2', '本次请求用量'), usageStrip);
  let contextTotal: number | undefined;
  const helpNotes: HTMLElement[] = [];
  if (estimate) {
    const images = Object.values(tokenImageUnits).reduce((sum, count) => sum + count, 0);
    const total = estimatedContextTokens(estimate);
    contextTotal = tokenUnknownImages.length || tokenUnknownReasoning.length ? undefined : total;
    // 请求还在进行（没有 usage）时占比按分块估算合计算，避免整片空白；
    // 已经结束但缺 usage 的记录仍不显示占比，避免把估算值当成实测口径。
    if (input === undefined && state === 'in_progress') tokenBase = contextTotal;
    const hidden = tokenProfile.hidden ?? 0;
    const parts = [
      `分块估算合计 ${tokenLabel(total)}${tokenUnknownImages.length || tokenUnknownReasoning.length ? '（仅含已知部分，不含未知图片或推理状态）' : ''}`,
    ];
    if (images) parts.push('图片按 GPT-5.4 规则参考估算');
    if (hidden > 0) parts.push(`基线估算值 ≈${formatTokens(hidden)} token`);
    if (input !== undefined) {
      const diff = input - total - hidden;
      parts.push(
        `实测输入 ${formatTokens(input)} token`,
        `${tokenUnknownReasoning.length ? '未归因差额' : '残差'} ${formatTokenChange(diff)} token`,
      );
    }
    stats.append(node('p', parts.join(' · '), 'usage-summary'));
    helpNotes.push(
      node(
        'p',
        `上游实际后端：${estimate.backend ?? '未知（响应里没有模型名）'}${estimate.backend && request.model ? `（请求里写的是 ${request.model}）` : ''} · 换算 = 本地分词器计数 × 该后端口径（消息 × ${tokenProfile.messages}、工具定义 × ${tokenProfile.tools}）${hidden > 0 ? ` + 基线估算值 ${formatTokens(hidden)}` : ''}；系数与基线估算值都是本机实测标定，换上游或换版本要重新量，所以分块值只是估算，总量以 usage 为准。`,
        'muted',
      ),
    );
    const calibrationNote = node(
      'p',
      tokenLegacy
        ? 'Loom 服务还在用旧的估算口径（只返回一个系数，没有基线估算值与工具口径），重启服务后才会显示按后端实测标定的数值。'
        : tokenProfile.hidden === null
          ? '这个后端还没标定：本机只量过 gpt-6.1-terra、deepseek-flash、deepseek-v4.1-flash、glm-5.3-flash。未标定的后端按 1:1 估算，残差里既有它自己的基线估算值，也有不同的分词口径。'
          : tokenProfile.hidden > 0
            ? `基线估算来自极小请求：只含一句「hi」时 ${estimate.backend} 报告 ${formatTokens(tokenProfile.hidden + 1)} 个输入 token。差额的具体来源、位置及缓存作用尚未确定。`
            : '这个后端的基线估算值为零；具体分词和模板开销仍取决于上游。',
      tokenLegacy ? 'usage-warning' : 'muted',
    );
    // 旧口径服务提醒属于异常提示，始终可见；其余口径说明收入折叠区。
    if (tokenLegacy) stats.append(calibrationNote);
    else helpNotes.push(calibrationNote);
  }
  helpNotes.push(
    node(
      'p',
      '以接口返回的 usage 为准；命中率 = 缓存命中 token / 输入 token。接口未提供具体命中内容的位置，不能据此标记某个内容块是否命中。',
      'muted',
    ),
  );
  const helpToggle = node('button', '估算与口径说明', 'inline-help-toggle');
  helpToggle.type = 'button';
  helpToggle.setAttribute('aria-expanded', 'false');
  const helpBody = node('div', undefined, 'inline-help-body');
  helpBody.hidden = true;
  helpBody.append(...helpNotes);
  helpToggle.addEventListener('click', () => {
    const open = helpBody.hidden;
    helpBody.hidden = !open;
    helpToggle.setAttribute('aria-expanded', String(open));
  });
  stats.append(helpToggle, helpBody);
  el('token-map').replaceChildren(renderTokenMap(request, input, detail.messageOrigins));
  const meta = requestMeta(request);
  if (meta) content.append(meta);
  content.append(stats);
  if (mode === 'raw') {
    if (reconstructed) {
      content.append(
        dump('还原的请求（统一格式）', detail.request),
        dump('记录中的模型输出（统一格式）', detail.response.messages),
        dump('记录中的用量', detail.response.usage),
      );
      return;
    }
    if (detail.requestProtocol) {
      const protocol =
        detail.requestProtocol === 'responses'
          ? 'Responses'
          : detail.requestProtocol === 'google-interactions'
            ? 'Google Interactions'
            : 'Anthropic Messages';
      const native = node('a', `查看收到和转发的 ${protocol} 原生 JSON`);
      native.setAttribute('href', `/api/requests/${encodeURIComponent(detail.id)}?native=1`);
      native.setAttribute('target', '_blank');
      native.setAttribute('rel', 'noopener');
      content.append(native);
    }
    content.append(
      dump(detail.requestProtocol ? '收到的请求（显示转换）' : '收到的原始请求', detail.request),
      dump(
        detail.requestProtocol ? '实际转发的请求（显示转换）' : '实际转发的请求',
        detail.forwardedRequest,
      ),
      dump('模型输出（解析后）', detail.response.messages),
      dump('原始响应', detail.response.raw),
      dump('用量', detail.response.usage),
    );
    return;
  }
  content.append(
    node(
      'p',
      '按页面整理顺序显示所选请求携带的上下文：工具定义 → 系统指令 → 对话，并追加本次模型回复。上游如何组织模型输入取决于服务端。切换请求可查看此前快照；分支和裁剪后的历史不会混合拼接。',
      'note',
    ),
  );
  const comparison = ensureRequestComparison(
    detail.id,
    !reconstructed && !offline && !missingForwarded,
  );
  content.append(comparison.block);
  if (detail.piRequest) content.append(piOriginalRequestBlock(detail.piRequest));
  renderContext(content, request, detail.response.messages, {
    input,
    contextTotal,
    diff: comparison.diff,
  });
}
function renderContext(
  content: HTMLElement,
  request: Record<string, unknown>,
  replyMessages: Record<string, unknown>[] = [],
  options: {
    title?: string;
    input?: number | undefined;
    contextTotal?: number | undefined;
    diff?: ContextDiffIndex | undefined;
  } = {},
) {
  const { title = '请求上下文', input, contextTotal, diff } = options;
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
  const instructionsDeleted: { index: number; change: RequestTextChange }[] = [];
  const leadingDeleted: { index: number; change: RequestTextChange }[] = [];
  const roundDeleted: { index: number; change: RequestTextChange }[][] = rounds.map(() => []);
  const orphanDeleted: { index: number; change: RequestTextChange }[] = [];
  for (const item of diff?.deletedMessages ?? []) {
    if (split > 0 && item.index < split) {
      instructionsDeleted.push(item);
      continue;
    }
    const leadingEnd = leading.length ? (leading[leading.length - 1] ?? split) + 1 : split;
    if (leading.length > 0 && item.index < leadingEnd) {
      leadingDeleted.push(item);
      continue;
    }
    if (rounds.length > 0) {
      let placed = false;
      for (let i = 0; i < rounds.length; i++) {
        const round = rounds[i] ?? [];
        const nextStart = rounds[i + 1]?.[0];
        if (nextStart === undefined || item.index < nextStart) {
          roundDeleted[i]?.push(item);
          placed = true;
          break;
        }
        if (round.length && item.index <= (round[round.length - 1] ?? 0)) {
          roundDeleted[i]?.push(item);
          placed = true;
          break;
        }
      }
      if (!placed) roundDeleted[rounds.length - 1]?.push(item);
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
      `${title} · ${toolCount ? `${toolCount} 个工具 · ` : ''}${messages.length} 条消息 · ${imageCount} 张图片${
        rounds.length ? ` · ${rounds.length} 轮对话` : ''
      }`,
    ),
  );
  if (diff) {
    content.append(renderDiffJumpBar(newTargets, editTargets, diff.status === 'loading'));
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
      ),
    );
  }
  for (const index of leading) {
    received.append(
      renderMessage(
        messages[index] ?? {},
        index,
        calls,
        index === lastUser || Boolean(diff?.appendedMessages.has(index)),
        false,
        diff,
      ),
    );
  }
  for (const item of leadingDeleted) {
    received.append(deletedMessageCard(item.change, item.index, calls));
  }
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
        diff,
        roundDeleted[position] ?? [],
      ),
    );
  });
  for (const item of orphanDeleted) {
    received.append(deletedMessageCard(item.change, item.index, calls));
  }
  const remainder = contextRemainder(contextTotal, input);
  if (remainder) received.append(remainder);
  // 一轮长会话可能有几百个块：先插首屏，再按帧补齐，点击和输入不用排队等整棵 DOM。
  const generation = ++appendGeneration;
  const parts = Array.from(received.children, (item) => item as HTMLElement);
  received.replaceChildren();
  content.append(received);
  appendBatched(received, parts, generation);
  // A request without a user message has no turn to attach the reply to, so it keeps its own section.
  if (!rounds.length && replyMessages.length) {
    const reply = node('section', undefined, 'message-section');
    reply.append(node('h2', `本次响应 · ${replyMessages.length} 条消息`));
    for (const [index, message] of replyMessages.entries())
      reply.append(renderMessage(message, messages.length + index, calls, true, false, diff, true));
    content.append(reply);
  }
}
const SVG_NS = 'http://www.w3.org/2000/svg';
const chartBox = { width: 640, height: 280, top: 28, right: 14, bottom: 44, left: 46 };
function svg<K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] {
  return document.createElementNS(SVG_NS, tag);
}
// 旧服务的列表没有 usage。用量跟随当前摘要对象，只保留图表需要的数字；
// 摘要移出列表后，补载结果也可以被回收。
const legacyUsage = new WeakMap<Summary, CacheStats>();
const usageBatchSize = 8;
let usageLoad: { controller: AbortController | undefined } | undefined;
function summaryCacheStats(item: Summary): CacheStats {
  return legacyUsage.get(item) ?? cacheStats(item.usage);
}
function replaceSessionRecords(next: Summary[]) {
  usageLoad?.controller?.abort();
  usageLoad = undefined;
  let previousById: Map<string, Summary> | undefined;
  for (const item of next) {
    if (Object.hasOwn(item, 'usage')) continue;
    previousById ??= new Map(records.map((record) => [record.id, record]));
    const previous = previousById.get(item.id);
    const stats = previous && legacyUsage.get(previous);
    if (stats && JSON.stringify(previous) === JSON.stringify(item)) legacyUsage.set(item, stats);
  }
  records = next;
}
async function fillUsage(items: Summary[]) {
  if (usageLoad) return;
  const missing = items.filter((item) => !Object.hasOwn(item, 'usage') && !legacyUsage.has(item));
  if (!missing.length) return;
  const load = { controller: newAbortController() };
  usageLoad = load;
  const signal = load.controller?.signal;
  for (let offset = 0; offset < missing.length && usageLoad === load; offset += usageBatchSize) {
    await Promise.all(
      missing.slice(offset, offset + usageBatchSize).map(async (item) => {
        let usage: unknown;
        try {
          usage = (await api<Detail>(`/api/requests/${item.id}`, signal ? { signal } : undefined))
            .response.usage;
        } catch {
          // Keep unavailable usage unknown until the summary changes.
        }
        if (usageLoad === load) legacyUsage.set(item, cacheStats(usage));
      }),
    );
  }
  if (usageLoad !== load) return;
  usageLoad = undefined;
  renderChart();
}
let modelChartMetric: 'tokens' | 'amount' | 'count' = 'tokens';
let modelChartSplit: 'provider' | 'modelAt' | 'model' = 'provider';
// 首页默认只看最近 30 天：全量数据点太密，读不出近期趋势；需要时再手动切「所有」。
let modelChartDays: 1 | 7 | 30 | undefined = 30;
let selectedChartModel: string | undefined;
let selectedChartDrillModel: string | undefined;
let modelChartOtherExpanded = false;

// 图表分类色直接引用样式表里的主题变量，切换配色主题时无需重绘整张图。
const CHART_PALETTE = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
  'var(--chart-7)',
] as const;
const CHART_OTHER_COLOR = 'var(--chart-other)';
const CHART_TOP_LIMIT = CHART_PALETTE.length;

const PROVIDER_NAMES: Record<string, string> = {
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

function inferRowProvider(row: ModelUsage): string {
  if (typeof row.provider === 'string' && row.provider.trim()) return row.provider.trim();
  let model = row.model.trim();
  if (model.toLowerCase().startsWith('magpie/') && model.slice(7).includes('/')) {
    model = model.slice(7).trim();
  }
  if (model.toLowerCase().startsWith('group/')) return '未知供应商';
  const slash = model.indexOf('/');
  if (slash > 0) {
    const prefix = model.slice(0, slash).trim();
    if (prefix && prefix.toLowerCase() !== 'models') return prefix;
  }
  for (const [pattern, vendor] of FRONTEND_MODEL_PROVIDERS) {
    if (pattern.test(model)) return vendor;
  }
  return '未知供应商';
}

function providerDisplayName(provider: string): string {
  return PROVIDER_NAMES[provider.toLowerCase()] ?? provider;
}

/** Round Y-axis ceiling into 4 clean steps (borrowed from Magpie's ledAxis). */
function chartAxisTop(max: number): number {
  if (!(max > 0)) return 4;
  const exponent = 10 ** Math.floor(Math.log10(max / 4));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * exponent * 4 >= max) return step * exponent * 4;
  }
  return 10 * exponent * 4;
}

/** Assign each top series a hash-stable color slot so ranks changing never swaps colors. */
function assignSeriesColors(ids: readonly string[]): Map<string, string> {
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

function focusChartButton(panel: HTMLElement, match: (button: HTMLButtonElement) => boolean) {
  Array.from(panel.querySelectorAll<HTMLButtonElement>('button')).find(match)?.focus();
}

function modelUsageChart(panel = node('section', undefined, 'model-chart')) {
  captureModelChartScroll();
  activeModelChartPanel = panel;
  activeModelChartLegend = null;
  activeModelChartScroller = null;
  panel.replaceChildren();
  const header = node('div', undefined, 'model-chart-header');
  const leftControls = node('div', undefined, 'model-chart-left');
  leftControls.append(node('h3', '用量分布'));
  const switcher = node('div', undefined, 'model-chart-switch');
  switcher.setAttribute('role', 'group');
  switcher.setAttribute('aria-label', '统计指标');
  for (const [metric, label] of [
    ['tokens', 'Token'],
    ['amount', '费用'],
    ['count', '请求数'],
  ] as const) {
    const button = node('button', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(modelChartMetric === metric));
    button.addEventListener('click', () => {
      modelChartMetric = metric;
      modelUsageChart(panel);
      focusChartButton(panel, (candidate) => candidate.textContent === label);
    });
    switcher.append(button);
  }
  leftControls.append(switcher);

  const controls = node('div', undefined, 'model-chart-controls');
  const splitGroup = node('div', undefined, 'model-chart-split');
  splitGroup.append(node('span', '拆分维度', 'model-chart-split-label'));
  const splitSwitch = node('div', undefined, 'model-chart-switch');
  splitSwitch.setAttribute('role', 'group');
  splitSwitch.setAttribute('aria-label', '拆分维度');
  for (const [split, label] of [
    ['provider', '供应商'],
    ['modelAt', '模型 · 供应商'],
    ['model', '模型'],
  ] as const) {
    const button = node('button', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(modelChartSplit === split));
    button.addEventListener('click', () => {
      if (modelChartSplit !== split) {
        modelChartSplit = split;
        selectedChartModel = undefined;
        selectedChartDrillModel = undefined;
        modelChartOtherExpanded = false;
        modelChartLegendScrollTop = 0;
      }
      modelUsageChart(panel);
      focusChartButton(panel, (candidate) => candidate.textContent === label);
      syncHomeModelFilter();
    });
    splitSwitch.append(button);
  }
  splitGroup.append(splitSwitch);

  const ranges = node('div', undefined, 'model-chart-switch');
  ranges.setAttribute('role', 'group');
  ranges.setAttribute('aria-label', '时间范围（UTC）');
  for (const [days, label] of [
    [1, '1天'],
    [7, '7天'],
    [30, '30天'],
    [undefined, '所有'],
  ] as const) {
    const button = node('button', label);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(modelChartDays === days));
    button.addEventListener('click', () => {
      modelChartDays = days;
      modelUsageChart(panel);
      focusChartButton(panel, (candidate) => candidate.textContent === label);
    });
    ranges.append(button);
  }
  controls.append(splitGroup, ranges);
  header.append(leftControls, controls);
  panel.append(header);

  type NormalizedRow = ModelUsage & { provider: string };
  const rawGroups = new Map<string, NormalizedRow>();
  for (const item of homeCostTotals ?? []) {
    for (const row of item.modelUsage ?? []) {
      const hasExplicitProvider = typeof row.provider === 'string' && row.provider.trim() !== '';
      const provider = inferRowProvider(row);
      const rawModel = row.model.trim();
      const slash = !hasExplicitProvider ? rawModel.indexOf('/') : -1;
      const model =
        slash > 0 && rawModel.slice(0, slash).trim() === provider
          ? rawModel.slice(slash + 1).trim() || rawModel
          : row.model;
      const key = JSON.stringify([row.day, provider, model]);
      const value = rawGroups.get(key) ?? {
        ...row,
        provider,
        model,
        tokens: 0,
        tokenCount: 0,
        amount: 0,
        costCount: 0,
        count: 0,
      };
      value.tokens += row.tokens;
      value.tokenCount += row.tokenCount;
      value.amount += row.amount;
      value.costCount += row.costCount;
      value.count += row.count;
      rawGroups.set(key, value);
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  const start =
    modelChartDays === undefined
      ? undefined
      : new Date(Date.parse(`${today}T00:00:00Z`) - (modelChartDays - 1) * 86_400_000)
          .toISOString()
          .slice(0, 10);
  const periodRaw = [...rawGroups.values()].filter(
    (row) => start === undefined || (row.day >= start && row.day <= today),
  );
  // Hide zero-token groups in token/cost views while retaining unknown usage and count view.
  const visibleRaw = periodRaw.filter(
    (row) =>
      row.tokens > 0 ||
      row.tokenCount < row.count ||
      (modelChartMetric === 'amount' && row.amount > 0) ||
      (modelChartMetric === 'count' && row.count > 0),
  );

  if (!visibleRaw.length) {
    panel.append(
      node(
        'p',
        homeCostError
          ? '用量读取失败。'
          : homeCostTotals === null
            ? '正在加载用量分布…'
            : '暂无可按日期统计的用量记录。',
        'muted',
      ),
    );
    if (selectedChartModel) {
      const reset = node('button', '显示全部', 'model-chart-reset');
      reset.type = 'button';
      reset.addEventListener('click', () => {
        selectedChartModel = undefined;
        selectedChartDrillModel = undefined;
        modelChartOtherExpanded = false;
        modelChartLegendScrollTop = 0;
        modelUsageChart(panel);
        syncHomeModelFilter();
      });
      panel.append(reset);
    }
    return panel;
  }

  // Provider drilldown: clicking a provider in "provider" split inspects that provider's models.
  const drillingProvider = modelChartSplit === 'provider' ? selectedChartModel : undefined;
  const scopedPeriodRaw = drillingProvider
    ? periodRaw.filter((row) => row.provider === drillingProvider)
    : periodRaw;
  const scopedVisibleRaw = drillingProvider
    ? visibleRaw.filter((row) => row.provider === drillingProvider)
    : visibleRaw;
  const effectiveSplit: 'provider' | 'modelAt' | 'model' = drillingProvider
    ? 'model'
    : modelChartSplit;
  const activeFilter = drillingProvider ? selectedChartDrillModel : selectedChartModel;

  type SeriesBucket = {
    id: string;
    label: string;
    at?: string;
    tokens: number;
    tokenCount: number;
    amount: number;
    costCount: number;
    count: number;
    models: Set<string>;
  };
  const seriesKey = (row: NormalizedRow) =>
    effectiveSplit === 'provider'
      ? row.provider
      : effectiveSplit === 'modelAt'
        ? `${row.provider}\0${row.model}`
        : row.model;
  const seriesDisplay = (row: NormalizedRow): { label: string; at?: string } =>
    effectiveSplit === 'provider'
      ? { label: providerDisplayName(row.provider) }
      : effectiveSplit === 'modelAt'
        ? { label: row.model, at: ` · ${providerDisplayName(row.provider)}` }
        : { label: row.model };

  const metricOf = (bucket: { tokens: number; amount: number; count: number }) =>
    bucket[modelChartMetric];
  const coveredOf = (bucket: { tokenCount: number; costCount: number; count: number }) =>
    modelChartMetric === 'tokens'
      ? bucket.tokenCount
      : modelChartMetric === 'amount'
        ? bucket.costCount
        : bucket.count;

  const byDaySeries = new Map<string, SeriesBucket>();
  const seriesTotals = new Map<string, SeriesBucket>();
  const coverageBySeries = new Map<string, { covered: number; count: number }>();

  for (const row of scopedPeriodRaw) {
    const id = seriesKey(row);
    const cov = coverageBySeries.get(id) ?? { covered: 0, count: 0 };
    cov.covered += coveredOf(row);
    cov.count += row.count;
    coverageBySeries.set(id, cov);
  }

  for (const row of scopedVisibleRaw) {
    const id = seriesKey(row);
    const { label, at } = seriesDisplay(row);
    const dayKey = JSON.stringify([row.day, id]);
    const dayBucket = byDaySeries.get(dayKey) ?? {
      id,
      label,
      ...(at ? { at } : {}),
      tokens: 0,
      tokenCount: 0,
      amount: 0,
      costCount: 0,
      count: 0,
      models: new Set<string>(),
    };
    dayBucket.tokens += row.tokens;
    dayBucket.tokenCount += row.tokenCount;
    dayBucket.amount += row.amount;
    dayBucket.costCount += row.costCount;
    dayBucket.count += row.count;
    dayBucket.models.add(row.model);
    byDaySeries.set(dayKey, dayBucket);

    const totalBucket = seriesTotals.get(id) ?? {
      id,
      label,
      ...(at ? { at } : {}),
      tokens: 0,
      tokenCount: 0,
      amount: 0,
      costCount: 0,
      count: 0,
      models: new Set<string>(),
    };
    totalBucket.tokens += row.tokens;
    totalBucket.tokenCount += row.tokenCount;
    totalBucket.amount += row.amount;
    totalBucket.costCount += row.costCount;
    totalBucket.count += row.count;
    totalBucket.models.add(row.model);
    seriesTotals.set(id, totalBucket);
  }

  const rankedAll = [...seriesTotals.values()].sort(
    (a, b) =>
      metricOf(b) - metricOf(a) ||
      b.tokens - a.tokens ||
      b.count - a.count ||
      a.label.localeCompare(b.label),
  );
  const topSeries = rankedAll.slice(0, CHART_TOP_LIMIT);
  const restSeries = rankedAll.slice(CHART_TOP_LIMIT);
  const topIds = new Set(topSeries.map((entry) => entry.id));
  const colorMap = assignSeriesColors(topSeries.map((entry) => entry.id));
  const seriesColor = (id: string) =>
    id === '__other__' ? CHART_OTHER_COLOR : (colorMap.get(id) ?? CHART_OTHER_COLOR);

  const days = [...new Set(visibleRaw.map((row) => row.day))].sort();
  const plottedRows = activeFilter
    ? scopedVisibleRaw.filter((row) => seriesKey(row) === activeFilter)
    : scopedVisibleRaw;

  const dayTotals = days.map((day) =>
    plottedRows.filter((row) => row.day === day).reduce((sum, row) => sum + metricOf(row), 0),
  );
  const max = Math.max(...dayTotals, 0);
  const axisTop = max > 0 ? chartAxisTop(max) : 0;

  const formatMetric = (value: number) =>
    modelChartMetric === 'tokens'
      ? formatTokens(value)
      : modelChartMetric === 'amount'
        ? value > 0 && value < 0.0001
          ? '<$0.0001'
          : `$${value.toFixed(4)}`
        : `${value.toLocaleString('en-US')} 次`;
  const formatAxis = (value: number) =>
    modelChartMetric === 'tokens'
      ? formatAxisTokens(value, axisTop)
      : modelChartMetric === 'amount'
        ? value === 0
          ? '$0'
          : value >= 10
            ? `$${value.toFixed(0)}`
            : `$${value.toFixed(2)}`
        : formatAxisTokens(value, axisTop);
  const formatCompactCost = (amount: number) =>
    amount > 0 && amount < 0.0001 ? '<$0.0001' : `$${amount.toFixed(4)}`;

  const panelWidth = el('home-overview').clientWidth - 32;
  const plotWidth =
    typeof window !== 'undefined' && window.innerWidth > 900 ? panelWidth - 332 : panelWidth;
  const width = Math.max(600, days.length * 36 + 64, plotWidth);
  const slot = (width - 64) / days.length;
  const barWidth = Math.max(4, Math.min(30, slot * 0.68));
  const chart = svg('svg');
  chart.setAttribute('viewBox', `0 0 ${width} 240`);
  chart.setAttribute('role', 'group');
  chart.setAttribute(
    'aria-label',
    `按 UTC 日期与${effectiveSplit === 'provider' ? '供应商' : effectiveSplit === 'modelAt' ? '模型 · 供应商' : '模型'}统计${modelChartMetric === 'tokens' ? ' token' : modelChartMetric === 'amount' ? '估算费用' : '请求数'}`,
  );
  chart.style.width = `${width}px`;

  for (let i = 0; i <= 4; i++) {
    const y = 190 - i * 40;
    const line = svg('line');
    line.setAttribute('x1', '56');
    line.setAttribute('x2', String(width - 8));
    line.setAttribute('y1', String(y));
    line.setAttribute('y2', String(y));
    line.setAttribute('class', 'chart-grid');
    chart.append(line);
    const label = svg('text');
    label.setAttribute('x', '50');
    label.setAttribute('y', String(y + 4));
    label.setAttribute('text-anchor', 'end');
    label.setAttribute('class', 'chart-axis-label');
    label.textContent = formatAxis((axisTop * i) / 4);
    chart.append(label);
  }

  const hotColumn = svg('rect');
  hotColumn.setAttribute('class', 'model-chart-hot');
  hotColumn.setAttribute('y', '26');
  hotColumn.setAttribute('height', '164');
  hotColumn.setAttribute('width', String(slot));
  hotColumn.setAttribute('rx', '4');
  hotColumn.style.display = 'none';
  chart.append(hotColumn);

  const tooltip = node('div', undefined, 'model-chart-tooltip');
  tooltip.hidden = true;
  tooltip.setAttribute('role', 'tooltip');
  let tooltipTimer: ReturnType<typeof setTimeout> | undefined;
  tooltip.addEventListener('mouseenter', () => clearTimeout(tooltipTimer));
  tooltip.addEventListener('mouseleave', () => {
    tooltip.hidden = true;
    hotColumn.style.display = 'none';
  });
  panel.append(tooltip);

  const barSegments: Array<{ element: SVGElement; seriesId: string }> = [];
  const emphasize = (seriesId: string | null) => {
    for (const seg of barSegments) {
      seg.element.style.opacity = seriesId !== null && seg.seriesId !== seriesId ? '0.22' : '';
    }
  };

  const stackOrder = activeFilter
    ? topIds.has(activeFilter)
      ? [activeFilter]
      : [activeFilter]
    : [...topSeries.map((entry) => entry.id), ...(restSeries.length ? ['__other__'] : [])];

  const tickEvery = Math.max(
    1,
    Math.ceil(days.length / Math.max(2, Math.floor((width - 64) / 56))),
  );

  days.forEach((day, index) => {
    let y = 190;
    const drawSegment = (
      id: string,
      titleName: string,
      value: number,
      covered: number,
      count: number,
    ) => {
      if (!(value > 0) || !(axisTop > 0)) return;
      const height = Math.max(1, (value / axisTop) * 160);
      y -= height;
      const bar = svg('rect');
      bar.setAttribute('class', 'model-chart-bar');
      bar.setAttribute('x', String(56 + slot * (index + 0.5) - barWidth / 2));
      bar.setAttribute('y', String(y));
      bar.setAttribute('width', String(barWidth));
      bar.setAttribute('height', String(height));
      bar.setAttribute('rx', '2');
      bar.setAttribute('fill', seriesColor(id));
      const title = svg('title');
      title.textContent = `${day} UTC · ${titleName} · ${formatMetric(value)} · ${covered}/${count} 条有数据`;
      bar.append(title);
      chart.append(bar);
      barSegments.push({ element: bar, seriesId: id });
    };

    for (const id of stackOrder) {
      if (id === '__other__') {
        let otherValue = 0,
          otherCovered = 0,
          otherCount = 0;
        for (const entry of restSeries) {
          const cell = byDaySeries.get(JSON.stringify([day, entry.id]));
          if (!cell) continue;
          otherValue += metricOf(cell);
          otherCovered += coveredOf(cell);
          otherCount += cell.count;
        }
        drawSegment(
          '__other__',
          `其他 (${restSeries.length})`,
          otherValue,
          otherCovered,
          otherCount,
        );
      } else {
        const cell = byDaySeries.get(JSON.stringify([day, id]));
        if (!cell) continue;
        drawSegment(
          id,
          `${cell.label}${cell.at ?? ''}`,
          metricOf(cell),
          coveredOf(cell),
          cell.count,
        );
      }
    }

    const hit = svg('rect');
    hit.setAttribute('class', 'model-chart-hit');
    hit.setAttribute('x', String(56 + slot * index));
    hit.setAttribute('y', '26');
    hit.setAttribute('width', String(slot));
    hit.setAttribute('height', '164');
    hit.setAttribute('tabindex', '0');
    hit.setAttribute('role', 'button');
    hit.setAttribute('aria-label', `${day} UTC 用量明细`);
    const show = () => {
      clearTimeout(tooltipTimer);
      hotColumn.setAttribute('x', String(56 + slot * index));
      hotColumn.style.display = '';
      const dailyEntries: Array<{
        id: string;
        label: string;
        at?: string;
        value: number;
        valid: number;
      }> = [];
      let otherVal = 0,
        otherValid = 0;
      for (const entry of rankedAll) {
        if (activeFilter && entry.id !== activeFilter) continue;
        const cell = byDaySeries.get(JSON.stringify([day, entry.id]));
        if (!cell) continue;
        if (!activeFilter && !topIds.has(entry.id)) {
          otherVal += metricOf(cell);
          otherValid += coveredOf(cell);
        } else {
          dailyEntries.push({
            id: entry.id,
            label: cell.label,
            ...(cell.at ? { at: cell.at } : {}),
            value: metricOf(cell),
            valid: coveredOf(cell),
          });
        }
      }
      if (!activeFilter && restSeries.length && (otherVal > 0 || otherValid > 0)) {
        dailyEntries.push({
          id: '__other__',
          label: `其他 (${restSeries.length})`,
          value: otherVal,
          valid: otherValid,
        });
      }
      dailyEntries.sort((a, b) => b.value - a.value || a.label.localeCompare(b.label));

      const coverageRows = scopedPeriodRaw.filter(
        (row) => row.day === day && (!activeFilter || seriesKey(row) === activeFilter),
      );
      const count = coverageRows.reduce((sum, row) => sum + row.count, 0);
      const covered = coverageRows.reduce((sum, row) => sum + coveredOf(row), 0);
      const total = dailyEntries.reduce((sum, entry) => sum + entry.value, 0);

      const heading = node('div', undefined, 'model-tooltip-heading');
      heading.append(
        node('strong', `${day} UTC`),
        node('strong', covered ? formatMetric(total) : '未知'),
      );
      tooltip.replaceChildren(
        heading,
        node(
          'p',
          `${count.toLocaleString('en-US')} 条记录 · ${covered.toLocaleString('en-US')}/${count.toLocaleString('en-US')} 条有数据`,
          'model-tooltip-count',
        ),
      );
      if (!dailyEntries.length) {
        tooltip.append(node('p', '当日没有匹配记录。', 'model-tooltip-count'));
      }
      for (const entry of dailyEntries) {
        const item = node('div', undefined, 'model-tooltip-row');
        const swatch = node('span', undefined, 'model-chart-swatch');
        swatch.style.backgroundColor = seriesColor(entry.id);
        const name = node('span', `${entry.label}${entry.at ?? ''}`, 'model-tooltip-name');
        item.append(swatch, name, node('strong', entry.valid ? formatMetric(entry.value) : '未知'));
        tooltip.append(item);
      }
      tooltip.hidden = false;
      const anchor = hit.getBoundingClientRect();
      const box = tooltip.getBoundingClientRect();
      tooltip.style.left = `${Math.max(8, Math.min(anchor.right + 10, window.innerWidth - box.width - 8))}px`;
      tooltip.style.top = `${Math.max(8, Math.min(anchor.top, window.innerHeight - box.height - 8))}px`;
    };
    hit.addEventListener('mouseenter', show);
    hit.addEventListener('focus', show);
    hit.addEventListener('mouseleave', () => {
      tooltipTimer = setTimeout(() => {
        tooltip.hidden = true;
        hotColumn.style.display = 'none';
      }, 200);
    });
    hit.addEventListener('blur', () => {
      tooltip.hidden = true;
      hotColumn.style.display = 'none';
    });
    chart.append(hit);

    if (index % tickEvery === 0 || index === days.length - 1) {
      const label = svg('text');
      label.setAttribute('x', String(56 + slot * (index + 0.5)));
      label.setAttribute('y', '210');
      label.setAttribute('text-anchor', 'middle');
      label.setAttribute('class', 'chart-axis-label');
      label.textContent = day.slice(5);
      chart.append(label);
    }
  });

  const scroller = node('div', undefined, 'model-chart-scroll');
  scroller.append(chart);

  const legend = node('div', undefined, 'model-chart-legend');
  const legendHeading = node('div', undefined, 'model-chart-legend-heading');
  const headingTitle = drillingProvider
    ? `${providerDisplayName(drillingProvider)} · 模型分布`
    : effectiveSplit === 'provider'
      ? '供应商排行'
      : effectiveSplit === 'modelAt'
        ? '模型 · 供应商排行'
        : '模型排行';
  legendHeading.append(node('h4', headingTitle));
  if (selectedChartModel || selectedChartDrillModel) {
    const resetLabel =
      drillingProvider && selectedChartDrillModel
        ? '显示全部模型'
        : drillingProvider
          ? '← 全部供应商'
          : effectiveSplit === 'model'
            ? '显示全部模型'
            : '显示全部';
    const reset = node('button', resetLabel, 'model-chart-reset');
    reset.type = 'button';
    reset.addEventListener('click', () => {
      if (drillingProvider && selectedChartDrillModel) {
        selectedChartDrillModel = undefined;
      } else {
        if (drillingProvider) modelChartOtherExpanded = false;
        selectedChartModel = undefined;
        selectedChartDrillModel = undefined;
      }
      modelChartLegendScrollTop = 0;
      modelUsageChart(panel);
      focusChartButton(panel, (candidate) => candidate.dataset.chartModel !== undefined);
      syncHomeModelFilter();
    });
    legendHeading.append(reset);
  }
  legend.append(legendHeading);

  const grandTotal = rankedAll.reduce((sum, entry) => sum + metricOf(entry), 0);
  const leaderValue = Math.max(1, rankedAll[0] ? metricOf(rankedAll[0]) : 0);

  const renderLegendRow = (
    entry: SeriesBucket,
    color: string,
    covered: number,
    totalCount: number,
    interactive: boolean,
    options?: {
      container?: HTMLElement;
      emphasizeId?: string;
      toggleOther?: boolean;
    },
  ) => {
    const value = metricOf(entry);
    const toggleOther = options?.toggleOther === true;
    const item = node(
      'button',
      undefined,
      `model-chart-legend-item${toggleOther ? ' is-other-toggle' : interactive ? '' : ' is-plain'}`,
    );
    item.type = 'button';
    item.dataset.chartModel = entry.id;
    if (toggleOther) {
      item.setAttribute('aria-expanded', String(modelChartOtherExpanded));
      item.addEventListener('click', () => {
        modelChartOtherExpanded = !modelChartOtherExpanded;
        modelUsageChart(panel);
        focusChartButton(panel, (candidate) => candidate.dataset.chartModel === '__other__');
      });
    } else if (interactive) {
      const pressed = activeFilter === entry.id;
      item.setAttribute('aria-pressed', String(pressed));
      item.addEventListener('click', () => {
        if (drillingProvider) {
          selectedChartDrillModel = selectedChartDrillModel === entry.id ? undefined : entry.id;
        } else {
          selectedChartModel = selectedChartModel === entry.id ? undefined : entry.id;
          selectedChartDrillModel = undefined;
          if (modelChartSplit === 'provider') {
            modelChartOtherExpanded = false;
            modelChartLegendScrollTop = 0;
          }
        }
        modelUsageChart(panel);
        focusChartButton(
          panel,
          (candidate) =>
            candidate.dataset.chartModel === entry.id || candidate.dataset.chartModel !== undefined,
        );
        syncHomeModelFilter();
      });
    } else {
      item.setAttribute('aria-pressed', 'false');
      item.disabled = true;
    }
    const hoverId = options?.emphasizeId ?? entry.id;
    item.addEventListener('mouseenter', () => emphasize(hoverId));
    item.addEventListener('focus', () => emphasize(hoverId));
    item.addEventListener('mouseleave', () => emphasize(null));
    item.addEventListener('blur', () => emphasize(null));

    const labelRow = node('div', undefined, 'model-chart-legend-label');
    const swatch = node('span', undefined, 'model-chart-swatch');
    swatch.style.backgroundColor = color;
    const nameWrap = node('span', undefined, 'model-chart-model');
    nameWrap.title = `${entry.label}${entry.at ?? ''}`;
    nameWrap.append(node('span', entry.label, 'model-chart-name-main'));
    if (entry.at) nameWrap.append(node('span', entry.at, 'model-chart-at'));
    if (toggleOther) {
      nameWrap.append(node('span', modelChartOtherExpanded ? '▾' : '▸', 'model-chart-other-caret'));
    }
    const valueLabel = node(
      'strong',
      covered ? formatMetric(value) : '未知',
      'model-chart-model-value',
    );
    labelRow.append(swatch, nameWrap, valueLabel);

    const track = node('div', undefined, 'model-chart-track');
    const fill = node('span', undefined, 'model-chart-track-fill');
    fill.style.backgroundColor = color;
    fill.style.width = `${value > 0 ? Math.max(1.5, (value / leaderValue) * 100) : 0}%`;
    track.append(fill);

    const sharePct =
      covered && grandTotal > 0 ? `${((value / grandTotal) * 100).toFixed(1)}%` : '占比未知';
    const metaParts: string[] = [];
    if (effectiveSplit === 'provider' && entry.models.size > 0) {
      metaParts.push(`${entry.models.size} 个模型`);
    }
    if (modelChartMetric !== 'count') {
      metaParts.push(`${totalCount.toLocaleString('en-US')} 次请求`);
    }
    if (modelChartMetric !== 'tokens' && entry.tokenCount > 0) {
      metaParts.push(`${formatTokens(entry.tokens)} token`);
    }
    if (modelChartMetric !== 'amount' && entry.costCount > 0) {
      metaParts.push(formatCompactCost(entry.amount));
    }
    metaParts.push(sharePct);
    if (covered < totalCount) {
      metaParts.push(`${covered}/${totalCount} 条有数据`);
    }
    const details = node('small', metaParts.join(' · '), 'model-chart-model-detail');
    item.append(labelRow, track, details);
    (options?.container ?? legend).append(item);
  };

  for (const entry of topSeries) {
    if (activeFilter && entry.id !== activeFilter) continue;
    const cov = coverageBySeries.get(entry.id) ?? {
      covered: coveredOf(entry),
      count: entry.count,
    };
    renderLegendRow(entry, seriesColor(entry.id), cov.covered, cov.count, true);
  }
  if (!activeFilter && restSeries.length) {
    const restCombined: SeriesBucket = {
      id: '__other__',
      label: `其他 (${restSeries.length})`,
      tokens: 0,
      tokenCount: 0,
      amount: 0,
      costCount: 0,
      count: 0,
      models: new Set<string>(),
    };
    let restCovered = 0,
      restTotalCount = 0;
    for (const entry of restSeries) {
      restCombined.tokens += entry.tokens;
      restCombined.tokenCount += entry.tokenCount;
      restCombined.amount += entry.amount;
      restCombined.costCount += entry.costCount;
      restCombined.count += entry.count;
      for (const m of entry.models) restCombined.models.add(m);
      const cov = coverageBySeries.get(entry.id);
      restCovered += cov?.covered ?? coveredOf(entry);
      restTotalCount += cov?.count ?? entry.count;
    }
    renderLegendRow(restCombined, CHART_OTHER_COLOR, restCovered, restTotalCount, true, {
      toggleOther: true,
    });
    if (modelChartOtherExpanded) {
      const otherList = node('div', undefined, 'model-chart-other-list');
      for (const entry of restSeries) {
        const cov = coverageBySeries.get(entry.id) ?? {
          covered: coveredOf(entry),
          count: entry.count,
        };
        renderLegendRow(entry, CHART_OTHER_COLOR, cov.covered, cov.count, true, {
          container: otherList,
          emphasizeId: '__other__',
        });
      }
      legend.append(otherList);
    }
  } else if (activeFilter && !topIds.has(activeFilter)) {
    const chosen = restSeries.find((entry) => entry.id === activeFilter);
    if (chosen) {
      const cov = coverageBySeries.get(chosen.id) ?? {
        covered: coveredOf(chosen),
        count: chosen.count,
      };
      renderLegendRow(chosen, seriesColor(chosen.id), cov.covered, cov.count, true);
    }
  }

  const layout = node('div', undefined, 'model-chart-layout');
  layout.append(scroller, legend);
  scroller.addEventListener('scroll', () => {
    modelChartScrollLeft = scroller.scrollLeft;
  });
  legend.addEventListener('scroll', () => {
    modelChartLegendScrollTop = legend.scrollTop;
  });
  activeModelChartScroller = scroller;
  activeModelChartLegend = legend;
  const chartHint =
    effectiveSplit === 'provider'
      ? '点击任意供应商可下钻查看其模型分布，再点击模型可联动筛选下方会话；按 UTC 日期统计，费用为估算值。'
      : '点击任意模型可单独查看并联动筛选下方会话；按 UTC 日期统计，费用为估算值。';
  panel.append(layout, node('p', chartHint, 'muted overview-hint'));
  restoreModelChartScroll();
  return panel;
}
function renderOverview(
  items: Summary[],
  stats: CacheStats[],
  home = false,
  costItems: Summary[] = items,
  capturedCount = items.length,
  legacyErrorNote = false,
) {
  const section = el(home ? 'home-overview' : 'session-overview');
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
  if (home) {
    const histories = piSources.filter((source) => !source.hidden);
    const signature = JSON.stringify([
      homeOverviewGeneratedAt,
      homeCostStale,
      homeCostError,
      capturedCount,
      histories.length > 0,
      legacyErrorNote,
      homeCostTotals,
    ]);
    if (section.children.length > 0 && homeOverviewRenderedSignature === signature) return;
    captureModelChartScroll();
    const head = node('div', undefined, 'overview-head');
    head.append(node('h2', '所有会话总览'));
    const statusParts: string[] = [];
    if (homeOverviewGeneratedAt) {
      statusParts.push(
        `快照时间：${new Date(homeOverviewGeneratedAt).toLocaleString()}${homeCostStale ? ' · 待更新' : ''}`,
      );
    }
    if (homeCostStale && homeCostTotals !== null) {
      statusParts.push(
        homeCostError
          ? '显示上次汇总；更新失败，将继续重试。'
          : '显示上次汇总，待更新，将在后台重算。',
      );
    }
    if (statusParts.length) {
      head.append(node('p', statusParts.join(' · '), 'muted overview-head-meta'));
    }
    section.replaceChildren(head);

    const totalsList = homeCostTotals ?? [];
    const totalsUnavailable = homeCostTotals === null;
    const unavailableLabel = homeCostError ? '汇总读取失败' : '正在加载汇总…';
    const recordCount = sum(totalsList.map((item) => item.count));
    const cloneMetric = (
      valueKey: 'inputTokens' | 'outputTokens' | 'totalTokens' | 'cachedTokens',
      countKey: 'inputCount' | 'outputCount' | 'totalCount' | 'cachedCount',
    ) => {
      const count = sum(totalsList.map((item) => item[countKey] ?? 0));
      return {
        count,
        value: count ? formatTokens(sum(totalsList.map((item) => item[valueKey] ?? 0))) : '未知',
      };
    };
    const cloneInput = cloneMetric('inputTokens', 'inputCount');
    const cloneOutput = cloneMetric('outputTokens', 'outputCount');
    const cloneTotal = cloneMetric('totalTokens', 'totalCount');
    const cloneCached = cloneMetric('cachedTokens', 'cachedCount');
    const pairedInput = sum(totalsList.map((item) => item.pairedInputTokens ?? 0));
    const cachedTokens = sum(totalsList.map((item) => item.cachedTokens ?? 0));
    const hitRate = pairedInput > 0 ? cachedTokens / pairedInput : null;
    const totalCost = sum(totalsList.map((item) => item.amount));
    const coveredCost = sum(totalsList.map((item) => item.covered));
    const providers = new Set<string>();
    for (const item of totalsList) {
      for (const row of item.modelUsage ?? []) {
        if (row.count > 0) providers.add(inferRowProvider(row));
      }
    }

    const strip = node('div', undefined, 'overview-strip');

    // Cell 1: Total tokens + input/output breakdown
    const tokenCell = node('div', undefined, 'overview-cell');
    const tokenSub = node('div', undefined, 'overview-sub');
    // 标签与数值分开成节点，由样式留出间距，文本内容保持「输入 token1,000」以兼容读屏与测试。
    const subItem = (label: string, value: string) => {
      const item = node('span');
      item.append(node('span', label), node('span', value, 'overview-sub-value'));
      return item;
    };
    tokenSub.append(
      subItem('输入 token', totalsUnavailable ? '未知' : cloneInput.value),
      node('span', ' · ', 'overview-sep'),
      subItem('输出 token', totalsUnavailable ? '未知' : cloneOutput.value),
    );
    tokenCell.append(
      node('span', '总 token', 'overview-label'),
      node('strong', totalsUnavailable ? '未知' : cloneTotal.value, 'overview-value'),
      tokenSub,
      node(
        'small',
        totalsUnavailable ? unavailableLabel : `${cloneTotal.count}/${recordCount} 条记录有数据`,
        'overview-coverage',
      ),
    );
    strip.append(tokenCell);

    // Cell 2: Cache hit rate + meter bar + cached tokens
    const cacheCell = node('div', undefined, 'overview-cell');
    const hitText =
      totalsUnavailable || hitRate === null ? '未知' : `${(hitRate * 100).toFixed(1)}%`;
    const meter = node('div', undefined, 'overview-meter');
    const meterFill = node('span', undefined, 'overview-meter-fill');
    if (meterFill.style) {
      meterFill.style.width =
        totalsUnavailable || hitRate === null
          ? '0%'
          : `${Math.min(100, hitRate * 100).toFixed(1)}%`;
    }
    meter.append(meterFill);
    cacheCell.append(
      node('span', '总缓存命中率', 'overview-label'),
      node('strong', hitText, 'overview-value'),
      meter,
      node(
        'small',
        totalsUnavailable
          ? unavailableLabel
          : `缓存命中 ${cloneCached.value} · ${cloneCached.count}/${recordCount} 条有数据`,
        'overview-coverage',
      ),
    );
    strip.append(cacheCell);

    // Cell 3: Estimated cost
    const costCell = node('div', undefined, 'overview-cell');
    const costText = totalsUnavailable
      ? '未知'
      : coveredCost
        ? totalCost > 0 && totalCost < 0.0001
          ? '<$0.0001'
          : `$${totalCost.toFixed(4)}`
        : '未知';
    costCell.append(
      node('span', '估算费用（美元）', 'overview-label'),
      node('strong', costText, 'overview-value is-cost'),
      node(
        'small',
        totalsUnavailable ? unavailableLabel : `${coveredCost}/${recordCount} 条记录有费用`,
        'overview-coverage',
      ),
    );
    strip.append(costCell);

    // Cell 4: Providers & request count
    const providerCell = node('div', undefined, 'overview-cell');
    const providerHeadline = totalsUnavailable
      ? '未知'
      : providers.size > 0
        ? `${providers.size} 个供应商`
        : `${recordCount.toLocaleString('en-US')} 条记录`;
    providerCell.append(
      node('span', '供应商与记录', 'overview-label'),
      node('strong', providerHeadline, 'overview-value'),
      node(
        'small',
        totalsUnavailable
          ? unavailableLabel
          : `${recordCount.toLocaleString('en-US')} 条累计记录 · 当前页 ${capturedCount} 次请求`,
        'overview-coverage',
      ),
    );
    strip.append(providerCell);

    const note = node(
      'p',
      `当前页 ${capturedCount} 次请求；总量为各次请求累计，按官方价格快照估算（非实际账单）。${histories.length ? '已合并 pi 历史上报用量，无法确认的重复记录可能重复计入。' : ''}${!homeCostTotals ? ' 汇总数据尚未加载。' : ''}`,
      'muted overview-hint',
    );
    note.title =
      '历史上下文会重复计入；缓存命中率按有完整缓存数据的输入 token 加权；缺少价格、时段或用量的记录未计入对应总额。';

    section.append(strip, modelUsageChart(), note);
    if (legacyErrorNote) section.append(node('p', '费用汇总读取失败。', 'muted overview-hint'));
    homeOverviewRenderedSignature = signature;
    restoreModelChartScroll();
    return;
  }

  section.replaceChildren(node('h2', '会话总览'));
  const grid = node('div', undefined, 'overview-grid');
  const metric = (label: string, value: string, count: number) => {
    const card = node('div', undefined, 'overview-metric');
    card.append(
      node('span', label, 'overview-label'),
      node('strong', value, 'overview-value'),
      node('small', `${count}/${items.length} 条记录有数据`, 'overview-coverage'),
    );
    grid.append(card);
  };
  const format = (values: number[]) => (values.length ? formatTokens(sum(values)) : '未知');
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
  const selectedSource = currentPiSource();
  if (selectedSource?.parentPath) {
    const inherited = tokenCount(selectedSource.inheritedTokens);
    const total = tokenCount(selectedSource.totalTokens);
    const complete =
      selectedSource.inheritedReplies != null &&
      selectedSource.inheritedTokenReplies === selectedSource.inheritedReplies &&
      selectedSource.tokenReplies === selectedSource.replies;
    const details = !selectedSource.parentAvailable
      ? '原会话不可用，无法确认继承用量。'
      : inherited === undefined || !complete
        ? '部分 pi 历史缺少 token 用量，无法完整区分继承与新增。'
        : `原会话继承 ${formatTokens(inherited)} token；本次新增 ${total !== undefined && total >= inherited ? formatTokens(total - inherited) : '未知'} token。`;
    section.append(node('p', `克隆会话 · ${details}`, 'muted overview-hint'));
    if (selectedSource.cloneCosts) {
      const price = (item: { amount: number; covered: number; count: number }) =>
        `${item.count === 0 ? '$0.0000' : item.covered ? (item.amount > 0 && item.amount < 0.0001 ? '<$0.0001' : `$${item.amount.toFixed(4)}`) : '未知'}（${item.covered}/${item.count} 条有费用）`;
      section.append(
        node(
          'p',
          `估算费用 · 继承 ${price(selectedSource.cloneCosts.inherited)}；新增 ${price(selectedSource.cloneCosts.current)}。按当前历史分支与捕获记录统计。`,
          'muted overview-hint',
        ),
      );
    }
  }
  const histories = selectedSource && !selectedSource.hidden ? [selectedSource] : [];
  metric('输入 token', format(input), input.length);
  metric('输出 token', format(output), output.length);
  metric('总 token', format(totals), totals.length);
  const displayedCached = sum(cached);
  metric('缓存命中 token', format(cached), cached.length);
  metric(
    '总缓存命中率',
    pairedInput > 0 ? `${((displayedCached / pairedInput) * 100).toFixed(1)}%` : '未知',
    paired.length,
  );
  {
    const values = costItems.flatMap((item) => {
      const amount = item.cost?.amount;
      return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? [amount] : [];
    });
    const total = sum(values);
    const covered = values.length;
    const count = costItems.length;
    const card = node('div', undefined, 'overview-metric');
    card.append(
      node('span', '估算费用（美元）', 'overview-label'),
      node(
        'strong',
        covered ? (total > 0 && total < 0.0001 ? '<$0.0001' : `$${total.toFixed(4)}`) : '未知',
        'overview-value',
      ),
      node('small', `${covered}/${count} 条记录有费用`, 'overview-coverage'),
    );
    grid.append(card);
  }
  section.append(
    grid,
    node(
      'p',
      `共 ${capturedCount} 次请求；总量为各次请求累计，历史上下文会重复计入。缓存命中率按有完整缓存数据的输入 token 加权。${histories.length ? ' 已合并 pi 历史上报用量；无法确认的重复记录可能重复计入，输入包含缓存读取与写入，缺失数据未计入。' : ''}${selectedSource && !selectedSource.hidden && piChart?.sourceId !== selectedSource.id ? ' 历史用量尚未加载。' : ''}`,
      'muted overview-hint',
    ),
  );
  section.append(
    node(
      'p',
      '费用按当前已保存的官方价格快照估算，并非实际账单；仅包含所选 pi 分支和捕获记录。无法确认重复时可能重复计入，缺少价格、时段或用量的记录未计入。',
      'muted overview-hint',
    ),
  );
}
function mergeCostRecords(actual: Summary[], historyItems: Summary[]): Summary[] {
  const matching = (item: Summary, record: Summary) => {
    if (item.responseId && record.responseId) return item.responseId === record.responseId;
    if (!item.historyParentId || item.historyParentId !== record.branchId || !record.complete)
      return false;
    const h = cacheStats(item.usage);
    const a = summaryCacheStats(record);
    const start = Date.parse(record.createdAt),
      end = Date.parse(item.createdAt);
    return (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      end >= start &&
      h.input !== undefined &&
      h.cached !== undefined &&
      h.output !== undefined &&
      h.input === a.input &&
      h.cached === a.cached &&
      h.output === a.output
    );
  };
  const fallbackKey = (item: Summary, historical: boolean): string | undefined => {
    const branch = historical ? item.historyParentId : item.branchId;
    const stats = summaryCacheStats(item);
    if (
      !branch ||
      (!historical && !item.complete) ||
      stats.input === undefined ||
      stats.cached === undefined ||
      stats.output === undefined
    )
      return undefined;
    return JSON.stringify([branch, stats.input, stats.cached, stats.output]);
  };
  const index = (items: Summary[], historical: boolean) => {
    const ids = new Map<string, Summary[]>(),
      keys = new Map<string, Summary[]>();
    const add = (map: Map<string, Summary[]>, key: string, item: Summary) => {
      const bucket = map.get(key);
      if (bucket) bucket.push(item);
      else map.set(key, [item]);
    };
    for (const item of items) {
      if (item.responseId) add(ids, item.responseId, item);
      const key = fallbackKey(item, historical);
      if (key) add(keys, key, item);
    }
    return { ids, keys };
  };
  const actualIndex = index(actual, false),
    historyIndex = index(historyItems, true);
  const candidatesFor = (item: Summary, historical: boolean) => {
    const other = historical ? actualIndex : historyIndex;
    const key = fallbackKey(item, historical);
    const candidates = new Set<Summary>([
      ...(item.responseId ? (other.ids.get(item.responseId) ?? []) : []),
      ...(key ? (other.keys.get(key) ?? []) : []),
    ]);
    return [...candidates].filter((candidate) =>
      historical ? matching(item, candidate) : matching(candidate, item),
    );
  };
  const history = historyItems.filter((item) => {
    const candidates = candidatesFor(item, true);
    const candidate = candidates[0];
    return candidates.length !== 1 || !candidate || candidatesFor(candidate, false).length !== 1;
  });
  const actualForChart = actual.map((record) => {
    const candidates = candidatesFor(record, false);
    const candidate = candidates[0];
    if (!candidate || candidates.length !== 1 || candidatesFor(candidate, true).length !== 1)
      return record;
    const historyUsage = cacheStats(candidate.usage);
    const capturedUsage = summaryCacheStats(record);
    const hasUsage =
      capturedUsage.input !== undefined ||
      capturedUsage.output !== undefined ||
      capturedUsage.cached !== undefined ||
      historyUsage.input !== undefined ||
      historyUsage.output !== undefined ||
      historyUsage.cached !== undefined;
    const combined = {
      ...record,
      historyEntryId: candidate.id,
      ...(hasUsage
        ? {
            usage: {
              ...object(candidate.usage),
              ...object(record.usage),
              ...(capturedUsage.input === undefined && historyUsage.input !== undefined
                ? { prompt_tokens: historyUsage.input }
                : {}),
              ...(capturedUsage.output === undefined && historyUsage.output !== undefined
                ? { completion_tokens: historyUsage.output }
                : {}),
              ...(capturedUsage.cached === undefined && historyUsage.cached !== undefined
                ? { cached_tokens: historyUsage.cached }
                : {}),
            },
          }
        : {}),
      ...(candidate.model && !record.responseModel && !record.model
        ? { model: candidate.model }
        : {}),
      cost: record.cost ?? candidate.cost ?? null,
    };
    if (!Object.hasOwn(combined, 'usage')) legacyUsage.set(combined, capturedUsage);
    return combined;
  });
  return [...history, ...actualForChart].sort((a, b) => {
    const left = Date.parse(a.createdAt),
      right = Date.parse(b.createdAt);
    return Number.isFinite(left) && Number.isFinite(right) ? left - right : 0;
  });
}
// Undefined means the whole session; a zoomed view keeps its size when new requests arrive.
let chartWindowCount: number | undefined;
let chartWindowStart = 0;
let cancelChartDrag: (() => void) | undefined;
let chartDots: { element: SVGCircleElement; item: Summary; dip: boolean; unknown: boolean }[] = [];
function refreshChartDots() {
  for (const { element, item, dip, unknown } of chartDots) {
    element.setAttribute(
      'class',
      `chart-dot${unknown ? ' unknown' : ''}${dip ? ' dip' : ''}${item.id === selected ? ' selected' : ''}${item.complete ? '' : ' incomplete'}`,
    );
    element.setAttribute('r', item.id === selected ? '5' : dip ? '3.5' : '2.5');
    if (!item.history) element.setAttribute('aria-pressed', String(item.id === selected));
  }
}
function renderChart(retry = true) {
  cancelChartDrag?.();
  const actual = currentRecords().reverse();
  const source = currentPiSource();
  const historyItems =
    source && !source.hidden && piChart?.sourceId === source.id ? piChart.items : [];
  const items = mergeCostRecords(actual, historyItems);
  const stats = items.map((item) => {
    const stats = summaryCacheStats(item);
    // Pi keeps its initial zero counters when a failed reply never reports usage.
    if (
      (item.source === 'pi-offline' || item.source === 'pi-history') &&
      !item.complete &&
      stats.input === 0 &&
      stats.output === 0 &&
      stats.cached === 0
    ) {
      return cacheStats(undefined);
    }
    return stats;
  });
  renderOverview(items, stats, false, items, actual.length);
  chartDots = [];
  const cacheWidth = renderMetricChart(
    'cache',
    items,
    stats,
    actual.length,
    historyItems.length > 0,
  );
  const contextWidth = renderMetricChart(
    'context',
    items,
    stats,
    actual.length,
    historyItems.length > 0,
  );
  if (actual.length) void fillUsage(actual);
  // Adding either chart can introduce a scrollbar and change the other chart's width.
  const widthChanged = () =>
    (cacheWidth > 0 && Math.round(el('cache-chart').clientWidth) !== cacheWidth) ||
    (contextWidth > 0 && Math.round(el('context-chart').clientWidth) !== contextWidth);
  if (retry && typeof requestAnimationFrame === 'function' && widthChanged())
    requestAnimationFrame(() => {
      if (widthChanged()) renderChart(false);
    });
}
const chartHoverDismissers = new Map<'cache' | 'context', () => void>();
if (typeof window !== 'undefined') {
  window.addEventListener(
    'scroll',
    () => {
      for (const hide of chartHoverDismissers.values()) hide();
    },
    { passive: true },
  );
}
function renderMetricChart(
  metric: 'cache' | 'context',
  items: Summary[],
  stats: CacheStats[],
  actualCount: number,
  hasHistory: boolean,
): number {
  const section = el(`${metric}-chart`);
  const title = metric === 'cache' ? '缓存命中率走势' : '上下文大小走势';
  section.replaceChildren(
    node('h2', `${title} · ${items.length} 条记录（捕获 ${actualCount} 次）`),
  );
  if (!items.length) {
    section.append(node('p', '此会话暂无请求记录。', 'muted'));
    return 0;
  }
  if (metric === 'cache') {
    const requests = items.filter((item) => !item.history);
    if (requests.length) {
      const index = requests.findIndex((item) => item.id === selected);
      const controls = node('div', undefined, 'chart-navigation');
      for (const [label, target] of [
        ['上一条请求', index > 0 ? requests[index - 1] : undefined],
        ['下一条请求', index >= 0 ? requests[index + 1] : undefined],
      ] as const) {
        const button = node('button', label);
        button.type = 'button';
        button.disabled = !target;
        if (target) button.addEventListener('click', () => void select(target.id));
        controls.append(button);
      }
      section.append(controls);
    }
  }
  // The plot fills the column; measuring the real width keeps axis text at its own size.
  const measured = Math.round(section.clientWidth);
  const width = measured > 0 ? measured : chartBox.width;
  const innerWidth = Math.max(1, width - chartBox.left - chartBox.right);
  const innerHeight = chartBox.height - chartBox.top - chartBox.bottom;
  const count = Math.min(items.length, Math.max(2, chartWindowCount ?? items.length));
  // A transiently shorter list must not erase the user's chosen window.
  const start = Math.max(0, Math.min(chartWindowStart, items.length - count));
  const end = start + count - 1;
  const x = (index: number) =>
    chartBox.left + (count === 1 ? innerWidth / 2 : ((index - start) / (count - 1)) * innerWidth);
  const plotted: { item: Summary; index: number; value: number }[] = [];
  items.forEach((item, index) => {
    const value = metric === 'cache' ? stats[index]?.rate : stats[index]?.input;
    if (value !== undefined) plotted.push({ item, index, value });
  });
  const firstVisible = plotted.findIndex((point) => point.index >= start);
  const afterVisible = plotted.findIndex((point) => point.index > end);
  const first = firstVisible < 0 ? plotted.length : firstVisible;
  const after = afterVisible < 0 ? plotted.length : afterVisible;
  const visiblePoints = plotted.slice(first, after);
  // Keep the neighbouring measurements so a line spanning the viewport stays visible.
  const linePoints = plotted.slice(Math.max(0, first - 1), Math.min(plotted.length, after + 1));
  const maxValue =
    metric === 'cache'
      ? 100
      : (visiblePoints.length ? visiblePoints : linePoints).reduce(
          (maximum, point) => Math.max(maximum, point.value),
          0,
        ) || 1;
  const y = (value: number) => chartBox.top + (1 - value / maxValue) * innerHeight;
  const chart = svg('svg');
  chart.setAttribute('class', 'chart');
  chart.setAttribute('viewBox', `0 0 ${width} ${chartBox.height}`);
  chart.setAttribute('role', 'group');
  chart.setAttribute('aria-label', `${title}，共 ${items.length} 次请求`);
  // An invisible background makes empty plot areas draggable as well as the lines and dots.
  const hit = svg('rect');
  hit.setAttribute('class', 'chart-hit');
  hit.setAttribute('x', String(chartBox.left));
  hit.setAttribute('y', String(chartBox.top));
  hit.setAttribute('width', String(innerWidth));
  hit.setAttribute('height', String(innerHeight));
  chart.append(hit);
  for (const fraction of [1, 0.75, 0.5, 0.25, 0]) {
    const value = maxValue * fraction;
    const grid = svg('line');
    grid.setAttribute('class', 'chart-grid');
    grid.setAttribute('x1', String(chartBox.left));
    grid.setAttribute('x2', String(width - chartBox.right));
    grid.setAttribute('y1', String(y(value)));
    grid.setAttribute('y2', String(y(value)));
    const label = svg('text');
    label.setAttribute('class', 'chart-axis-label');
    label.setAttribute('x', String(chartBox.left - 8));
    label.setAttribute('y', String(y(value) + 4));
    label.setAttribute('text-anchor', 'end');
    label.textContent = metric === 'cache' ? `${value}%` : formatAxisTokens(value, maxValue);
    chart.append(grid, label);
  }
  // The x axis carries request numbers plus the wall clock at both ends.
  const yTitle = svg('text');
  yTitle.setAttribute('class', 'chart-axis-label');
  yTitle.setAttribute('x', String(chartBox.left - 8));
  yTitle.setAttribute('y', String(chartBox.top - 10));
  yTitle.setAttribute('text-anchor', 'end');
  yTitle.textContent = metric === 'cache' ? '命中率' : 'token';
  chart.append(yTitle);
  // Thin the tick labels so they stay readable when a session grows long.
  const step = Math.max(1, Math.ceil(count / 12));
  for (let index = start; index <= end; index++) {
    if ((index - start) % step !== 0 && index !== end) continue;
    const tick = svg('text');
    tick.setAttribute('class', 'chart-axis-label');
    tick.setAttribute('x', String(x(index)));
    tick.setAttribute('y', String(chartBox.height - 28));
    tick.setAttribute('text-anchor', 'middle');
    tick.textContent = String(index + 1);
    chart.append(tick);
  }
  // The range in wall-clock time, so a session's span is readable at a glance.
  const clock = (value: string) => {
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) return '时间未知';
    const pad = (part: number) => String(part).padStart(2, '0');
    return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  };
  for (const [edge, anchor] of [
    ['first', 'start'],
    ['last', 'end'],
  ] as const) {
    const source = edge === 'first' ? items[start] : items[end];
    if (!source) continue;
    const label = svg('text');
    label.setAttribute('class', 'chart-axis-label');
    label.setAttribute('x', String(edge === 'first' ? chartBox.left : width - chartBox.right));
    label.setAttribute('y', String(chartBox.height - 6));
    label.setAttribute('text-anchor', anchor);
    label.textContent = clock(source.createdAt);
    chart.append(label);
  }
  // The 10px minimum leaves enough room to distinguish and double-click neighbouring markers.
  const showDots = visiblePoints.every((point, index) => {
    const previous = visiblePoints[index - 1];
    return !previous || x(point.index) - x(previous.index) >= 10;
  });
  const showUnknownDots = count <= 1 || innerWidth / (count - 1) >= 10;
  if (count < items.length || metric === 'context') {
    const defs = svg('defs');
    if (count < items.length) {
      const clip = svg('clipPath');
      clip.setAttribute('id', `${metric}-chart-plot-clip`);
      const rect = svg('rect');
      rect.setAttribute('x', String(chartBox.left));
      rect.setAttribute('y', String(chartBox.top));
      rect.setAttribute('width', String(innerWidth));
      rect.setAttribute('height', String(innerHeight));
      clip.append(rect);
      defs.append(clip);
    }
    if (metric === 'context') {
      const grad = svg('linearGradient');
      grad.setAttribute('id', 'context-chart-cache-grad');
      grad.setAttribute('x1', '0');
      grad.setAttribute('y1', '0');
      grad.setAttribute('x2', '0');
      grad.setAttribute('y2', '1');
      const topStop = svg('stop');
      topStop.setAttribute('offset', '0%');
      topStop.setAttribute('stop-color', 'var(--accent)');
      topStop.setAttribute('stop-opacity', '0.26');
      const bottomStop = svg('stop');
      bottomStop.setAttribute('offset', '100%');
      bottomStop.setAttribute('stop-color', 'var(--accent)');
      bottomStop.setAttribute('stop-opacity', '0.03');
      grad.append(topStop, bottomStop);
      defs.append(grad);
    }
    chart.append(defs);
  }
  const clipLine = (line: SVGElement) => {
    if (count < items.length) line.setAttribute('clip-path', `url(#${metric}-chart-plot-clip)`);
  };
  // Cached tokens are a measured part of the input; shade each unbroken run at the same scale,
  // and tint intervals whose cache count is unknown with the special unknown color.
  if (metric === 'context') {
    const appendBand = (
      className: 'chart-cache-area' | 'chart-cache-unknown',
      points: { index: number; value: number }[],
    ) => {
      const first = points[0];
      const last = points[points.length - 1];
      if (points.length > 1 && first !== undefined && last !== undefined) {
        const area = svg('path');
        area.setAttribute('class', className);
        area.setAttribute(
          'd',
          `M${x(first.index)},${y(first.value)} ${points
            .slice(1)
            .map((point) => `L${x(point.index)},${y(point.value)}`)
            .join(' ')} L${x(last.index)},${y(0)} L${x(first.index)},${y(0)} Z`,
        );
        clipLine(area);
        chart.append(area);
      }
    };
    let cachedRun: { index: number; value: number }[] = [];
    let unknownRun: { index: number; value: number }[] = [];
    const flushCached = () => {
      appendBand('chart-cache-area', cachedRun);
      cachedRun = [];
    };
    const flushUnknown = () => {
      appendBand('chart-cache-unknown', unknownRun);
      unknownRun = [];
    };
    const validCached = (point: { index: number; value: number }) => {
      const cached = stats[point.index]?.cached;
      // A count above the input is inconsistent, not a full cache hit.
      return cached !== undefined && cached <= point.value ? cached : undefined;
    };
    linePoints.forEach((point, order) => {
      const previous = linePoints[order - 1];
      const share = validCached(point);
      const consecutive = previous !== undefined && point.index === previous.index + 1;
      if (share === undefined) {
        flushCached();
      } else {
        if (!consecutive) flushCached();
        cachedRun.push({ index: point.index, value: share });
      }
      if (!consecutive) {
        flushUnknown();
      } else if (
        previous !== undefined &&
        (share === undefined || validCached(previous) === undefined)
      ) {
        if (!unknownRun.length) unknownRun.push({ index: previous.index, value: previous.value });
        unknownRun.push({ index: point.index, value: point.value });
      } else {
        flushUnknown();
      }
    });
    flushCached();
    flushUnknown();
  }
  // Missing measurements are bridged with a distinct-color solid line, without inventing zero.
  let run: string[] = [];
  const flush = () => {
    if (run.length > 1) {
      const line = svg('polyline');
      line.setAttribute('class', 'chart-line');
      line.setAttribute('points', run.join(' '));
      clipLine(line);
      chart.append(line);
    }
    run = [];
  };
  linePoints.forEach((point, order) => {
    const previous = linePoints[order - 1];
    if (previous !== undefined && point.index !== previous.index + 1) {
      flush();
      const bridge = svg('polyline');
      bridge.setAttribute('class', 'chart-line chart-gap');
      bridge.setAttribute(
        'points',
        `${x(previous.index)},${y(previous.value)} ${x(point.index)},${y(point.value)}`,
      );
      clipLine(bridge);
      chart.append(bridge);
    }
    run.push(`${x(point.index)},${y(point.value)}`);
  });
  flush();
  // A cache drop of 5 points or more is marked against the previous measured request.
  // Requests with unknown measurements get a distinct-color marker so both charts stay aligned.
  const plottedByIndex = new Map<number, { order: number; value: number }>();
  plotted.forEach((point, order) => {
    plottedByIndex.set(point.index, { order, value: point.value });
  });
  let nextMeasured = first;
  let visibleUnknownCount = 0;
  for (let index = start; index <= end; index++) {
    const item = items[index];
    if (!item) continue;
    const measuredPoint = plottedByIndex.get(index);
    const unknown = measuredPoint === undefined;
    if (unknown) {
      visibleUnknownCount++;
      if (!showUnknownDots) continue;
    } else {
      while (nextMeasured < plotted.length && (plotted[nextMeasured]?.index ?? -1) <= index) {
        nextMeasured++;
      }
      if (!showDots) continue;
    }
    const previousMeasured = unknown ? plotted[nextMeasured - 1] : plotted[measuredPoint.order - 1];
    const followingMeasured = unknown ? plotted[nextMeasured] : undefined;
    const dip =
      !unknown &&
      metric === 'cache' &&
      previousMeasured !== undefined &&
      measuredPoint.value <= previousMeasured.value - 5;
    let cy: number;
    if (!unknown) {
      cy = y(measuredPoint.value);
    } else if (previousMeasured !== undefined && followingMeasured !== undefined) {
      const ratio =
        (index - previousMeasured.index) / (followingMeasured.index - previousMeasured.index);
      cy = y(previousMeasured.value + (followingMeasured.value - previousMeasured.value) * ratio);
    } else {
      cy = chartBox.top + innerHeight / 2;
    }
    if (dip) {
      const drop = svg('line');
      drop.setAttribute('class', 'chart-drop');
      drop.setAttribute('x1', String(x(index)));
      drop.setAttribute('x2', String(x(index)));
      drop.setAttribute('y1', String(cy));
      drop.setAttribute('y2', String(y(0)));
      chart.append(drop);
    }
    const dot = svg('circle');
    dot.setAttribute(
      'class',
      `chart-dot${unknown ? ' unknown' : ''}${dip ? ' dip' : ''}${item.id === selected ? ' selected' : ''}${item.complete ? '' : ' incomplete'}`,
    );
    dot.setAttribute('cx', String(x(index)));
    dot.setAttribute('cy', String(cy));
    dot.setAttribute('r', item.id === selected ? '5' : dip ? '3.5' : '2.5');
    dot.dataset.id = item.id;
    if (!item.history) dot.setAttribute('tabindex', '0');
    const title = svg('title');
    const pointStats = stats[index];
    const cachedShare =
      metric === 'context' && pointStats?.rate !== undefined
        ? ` · 缓存占比 ${pointStats.rate.toFixed(1)}%`
        : '';
    const model = item.responseModel || item.model || '未知模型';
    const rateLabel =
      metric === 'cache'
        ? ` · 命中率 ${unknown ? '未知' : `${measuredPoint.value.toFixed(1)}%`}`
        : '';
    title.textContent = `${index + 1}. ${item.createdAt ? new Date(item.createdAt).toLocaleString() : '时间未知'} · ${model}${item.complete ? '' : ' · 记录残缺'}${dip ? ' · 掉点' : ''}${rateLabel} · 输入 ${tokenOrUnknown(pointStats?.input)} · 缓存 ${tokenOrUnknown(pointStats?.cached)}${cachedShare}`;
    dot.append(title);
    if (!item.history) {
      dot.setAttribute('role', 'button');
      dot.setAttribute('aria-label', title.textContent);
      dot.setAttribute('aria-pressed', String(item.id === selected));
    }
    chartDots.push({ element: dot, item, dip, unknown });
    if (!item.history) {
      dot.addEventListener('click', () => {
        void select(item.id, false);
        refreshChartDots();
      });
      dot.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        void select(item.id);
      });
    }
    dot.addEventListener('dblclick', () => void jumpToChartPoint(item));
    chart.append(dot);
  }
  const dotsHidden = !showDots || (visibleUnknownCount > 0 && !showUnknownDots);
  // Match the chart's SVG coordinates even when CSS scales it to a different width.
  const localX = (event: MouseEvent) => {
    const bounds = chart.getBoundingClientRect();
    if (bounds.width <= 0) return undefined;
    const position = ((event.clientX - bounds.left) / bounds.width) * width;
    return Math.max(chartBox.left, Math.min(width - chartBox.right, position));
  };
  const crosshair = svg('path');
  crosshair.setAttribute('class', 'chart-crosshair');
  crosshair.setAttribute('visibility', 'hidden');
  chart.append(crosshair);
  const brush = svg('rect');
  brush.setAttribute('class', 'chart-brush');
  brush.setAttribute('visibility', 'hidden');
  brush.setAttribute('y', String(chartBox.top));
  brush.setAttribute('height', String(innerHeight));
  chart.append(brush);
  const tooltip = node('div', undefined, 'chart-tooltip');
  tooltip.hidden = true;
  tooltip.setAttribute('role', 'tooltip');
  let hoveredIndex = -1;
  let dragging = false;
  const hideHover = () => {
    hoveredIndex = -1;
    crosshair.setAttribute('visibility', 'hidden');
    tooltip.hidden = true;
  };
  chartHoverDismissers.set(metric, hideHover);
  chart.addEventListener('mousemove', (event) => {
    if (dragging) return;
    const pos = localX(event);
    if (pos === undefined) {
      hideHover();
      return;
    }
    const rel = count <= 1 ? 0 : Math.round(((pos - chartBox.left) / innerWidth) * (count - 1));
    const idx = Math.max(start, Math.min(end, start + rel));
    const item = items[idx];
    if (!item) {
      hideHover();
      return;
    }
    if (idx !== hoveredIndex) {
      hoveredIndex = idx;
      const cx = x(idx);
      crosshair.setAttribute('d', `M${cx},${chartBox.top} V${chartBox.top + innerHeight}`);
      crosshair.setAttribute('visibility', 'visible');
      const s = stats[idx];
      const model = item.responseModel || item.model || '未知模型';
      const head = node('div', undefined, 'model-tooltip-heading');
      const primary =
        metric === 'cache'
          ? s?.rate !== undefined
            ? `${s.rate.toFixed(1)}%`
            : '未知'
          : tokenOrUnknown(s?.input);
      head.append(
        node('strong', `#${idx + 1} · ${clock(item.createdAt)}`),
        node('strong', primary),
      );
      const sub = [model];
      if (item.history) sub.push('Pi 历史');
      if (!item.complete) sub.push('记录残缺');
      const row = (label: string, val: string) => {
        const line = node('div', undefined, 'model-tooltip-row');
        line.append(node('span', label, 'muted'), node('strong', val));
        return line;
      };
      tooltip.replaceChildren(
        head,
        node('p', sub.join(' · '), 'model-tooltip-count'),
        row('输入 token', tokenOrUnknown(s?.input)),
        row('缓存命中', tokenOrUnknown(s?.cached)),
        row('命中率', s?.rate !== undefined ? `${s.rate.toFixed(1)}%` : '未知'),
      );
      tooltip.hidden = false;
    }
    const box = tooltip.getBoundingClientRect();
    const winW = typeof window !== 'undefined' ? window.innerWidth : 1200;
    const winH = typeof window !== 'undefined' ? window.innerHeight : 800;
    const left =
      event.clientX + 16 + box.width > winW - 8
        ? Math.max(8, event.clientX - box.width - 14)
        : event.clientX + 16;
    const top = Math.max(8, Math.min(event.clientY - 12, winH - box.height - 8));
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  });
  chart.addEventListener('mouseleave', hideHover);
  chart.addEventListener('mousedown', (event) => {
    if (event.button !== 0 || count < 5) return;
    const origin = localX(event);
    if (origin === undefined) return;
    event.preventDefault();
    cancelChartDrag?.();
    dragging = true;
    hideHover();
    const move = (next: MouseEvent) => {
      const position = localX(next);
      if (position === undefined) return;
      brush.setAttribute('x', String(Math.min(origin, position)));
      brush.setAttribute('width', String(Math.abs(position - origin)));
      brush.setAttribute('visibility', 'visible');
    };
    const cancel = () => {
      dragging = false;
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', finish);
      brush.setAttribute('visibility', 'hidden');
      if (cancelChartDrag === cancel) cancelChartDrag = undefined;
    };
    const finish = (next: MouseEvent) => {
      const position = localX(next);
      const bounds = chart.getBoundingClientRect();
      cancel();
      if (position === undefined || (Math.abs(position - origin) * bounds.width) / width < 4)
        return;
      const index = (value: number) =>
        Math.round(((value - chartBox.left) / innerWidth) * (count - 1));
      const first = index(Math.min(origin, position));
      const last = index(Math.max(origin, position));
      const nextCount = last - first + 1;
      if (nextCount < 5 || nextCount >= count) return;
      chartWindowStart = start + first;
      chartWindowCount = nextCount;
      renderChart();
    };
    cancelChartDrag = cancel;
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', finish);
  });
  if (chartWindowCount !== undefined) {
    const status = node('div', undefined, 'chart-status');
    status.append(node('span', `当前视图：第 ${start + 1}–${end + 1} 条`));
    const reset = node('button', '回到原始');
    reset.type = 'button';
    reset.addEventListener('click', () => {
      chartWindowCount = undefined;
      chartWindowStart = 0;
      renderChart();
    });
    status.append(reset);
    section.append(status);
  }
  section.append(chart, tooltip);
  // 缺少数据或圆点密集隐藏属于状态提示，保持直显；常规读图说明收入折叠区。
  const statusNotices: string[] = [];
  if (metric === 'context' && !visiblePoints.length)
    statusNotices.push('当前范围没有输入 token 数据。');
  if (dotsHidden)
    statusNotices.push(
      metric === 'cache'
        ? '数据密集，部分圆点和掉点标记已隐藏；继续放大可查看。'
        : '数据密集，部分圆点已隐藏；继续放大可查看。',
    );
  const footer = node('div', undefined, 'chart-footer');
  if (statusNotices.length) footer.append(node('p', statusNotices.join(''), 'muted chart-notice'));
  const help = node('details', undefined, 'inline-help');
  help.append(
    node('summary', '图表与操作说明'),
    node(
      'p',
      metric === 'cache'
        ? `按住鼠标拖动图表可放大选中范围。${
            hasHistory
              ? '显示 pi 历史和代理请求的缓存命中率；无法确定是否重复的记录可能重复显示。紫色实线与紫色圆点表示缓存数据未知，不代表实际数值；双击代理请求圆点查看对应快照，历史圆点定位 pi 历史。'
              : '折线连接缓存命中率；紫色实线与紫色圆点表示缓存数据未知，不代表实际数值。命中率比上一次低 5 个百分点以上记为掉点（暖色实心点 + 同色虚线指向 0%）。点击圆点查看请求，双击定位该请求的上下文；残缺记录的圆点用虚线边框。'
          }`
        : '每点为该次请求的输入 token（含缓存，不含输出）；浅绿色填充为其中缓存命中的部分，按同一纵轴比例绘制；浅紫色填充表示该段缓存数据未知；紫色实线与紫色圆点表示缺少输入数据，不代表缺失处的实际数值。两张图的拖选范围同步；代理圆点可点击查看请求、双击定位上下文，历史圆点可双击定位。',
      'muted chart-hint',
    ),
  );
  footer.append(help);
  section.append(footer);
  return measured;
}
// Keep the plot as wide as its column when the window is resized; one frame of drag = one redraw.
if (typeof window !== 'undefined') {
  let resizeFrame: number | undefined;
  const redrawOnResize = () => {
    if (sessionId === null) renderHomeOverview();
    else renderChart();
  };
  window.addEventListener('resize', () => {
    if (typeof requestAnimationFrame !== 'function') {
      redrawOnResize();
      return;
    }
    if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = undefined;
      redrawOnResize();
    });
  });
}
async function readDetail(
  id: string,
  signal: AbortSignal,
  receive: (value: Detail, metrics: boolean) => void,
  metricsFailed: () => void,
) {
  const response = await fetch(`/api/requests/${id}`, {
    headers: { accept: 'application/x-ndjson' },
    signal,
  });
  if (!response.ok) throw new Error(`读取失败（${response.status}）`);
  if (!response.headers.get('content-type')?.includes('application/x-ndjson') || !response.body) {
    receive((await response.json()) as Detail, false);
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let fragments: string[] = [];
  let current: Detail | undefined;
  let metricsUnavailable = false;
  const line = (text: string) => {
    if (!text.trim()) return;
    let event: ({ type: string; record?: Detail } & Partial<Detail>) | null;
    try {
      event = JSON.parse(text);
    } catch {
      metricsUnavailable = true;
      return;
    }
    if (event?.type === 'record' && event.record) {
      current = event.record;
      receive(current, false);
    } else if (event?.type === 'metrics' && current) {
      const { type: _type, record: _record, ...metrics } = event;
      current = { ...current, ...metrics };
      metricsUnavailable = false;
      receive(current, true);
    } else if (event?.type === 'metrics-error') {
      metricsUnavailable = true;
    }
  };
  try {
    for (;;) {
      let part: ReadableStreamReadResult<Uint8Array>;
      try {
        part = await reader.read();
      } catch (error) {
        if (!current) throw error;
        metricsUnavailable = true;
        break;
      }
      const chunk = decoder.decode(part.value, { stream: !part.done });
      let start = 0;
      let end = chunk.indexOf('\n');
      while (end >= 0) {
        fragments.push(chunk.slice(start, end));
        line(fragments.join(''));
        fragments = [];
        start = end + 1;
        end = chunk.indexOf('\n', start);
      }
      if (start < chunk.length) fragments.push(chunk.slice(start));
      if (part.done) break;
    }
    line(fragments.join(''));
    if (!current) throw new Error('请求正文未完整返回');
    if (metricsUnavailable) metricsFailed();
  } finally {
    reader.releaseLock();
  }
}
async function select(id: string, updateChart = true, preserveOpen = false) {
  if (mode === 'pi-current') return;
  waitingForLatest = false;
  const fromHistory = historyViewLeaf !== undefined;
  historyViewLeaf = undefined;
  historyJumpLeaf = undefined;
  piDetailSequence++;
  selected = id;
  const version = ++sequence;
  cancelDetailRequest();
  const controller = newAbortController();
  detailAbort = controller;
  deleteButton.disabled = true;
  if (fromHistory || detail === null || (!preserveOpen && detail.id !== id)) {
    // 点击后用列表里已有的摘要先画一屏：详情还在路上时页面已经可读，不是一片空白。
    renderPending(id);
  }
  if (updateChart) renderChart();
  const signal = readDeadline(controller?.signal);
  try {
    await readDetail(
      id,
      signal,
      (next, metrics) => {
        if (version !== sequence) return;
        clearOperationError('detail');
        clearOperationError('detail-metrics');
        const preserve = (preserveOpen || metrics) && detail !== null;
        // 服务端在转发体与收到的请求逐字节相同时只发一份，这里补回同一引用供尾部逻辑使用。
        detail = next.forwardedSame ? { ...next, forwardedRequest: next.request } : next;
        applySessionTitle(records);
        if (preserve) preserveContentViews(render);
        else render();
        deleteButton.disabled = detail.id !== selected;
      },
      () => {
        if (version === sequence && !controller?.signal.aborted)
          showError('正文已加载；token 统计可能不完整，可稍后重试。', 'detail-metrics');
      },
    );
  } catch (error) {
    // 用户已经切走（abort）时不报错，也不用旧失败覆写新选择。
    if (version === sequence && !controller?.signal.aborted) {
      showError(signal.aborted ? signal.reason : error, 'detail');
      if (detail?.id !== id) {
        setMetaText('');
        el('token-map').replaceChildren();
        el('content').replaceChildren(node('p', '请求读取失败，请重试。', 'empty'));
      }
    }
  } finally {
    if (detailAbort === controller) detailAbort = undefined;
  }
}
// 摘要里已有时间、模型和用量：先显示这些，完整上下文到达后再替换。
function renderPending(id: string) {
  if (requestComparison?.id !== id) requestComparison = undefined;
  appendGeneration++;
  el('token-map').replaceChildren(node('p', '正在加载所选请求的 Token 分布…', 'empty is-loading'));
  const summary = records.find((item) => item.id === id);
  if (summary) {
    setMetaPills([
      { text: new Date(summary.createdAt).toLocaleString(), tone: 'muted' },
      { text: summary.model ?? summary.responseModel ?? '未知模型', tone: 'mono' },
    ]);
  } else {
    setMetaText('');
  }
  const content = el('content');
  const parts: HTMLElement[] = [];
  if (summary?.firstUser) parts.push(node('p', summary.firstUser, 'pending-preview'));
  const stats = cacheStats(summary?.usage);
  if (stats.input !== undefined || stats.output !== undefined || stats.cached !== undefined)
    parts.push(
      node(
        'p',
        `输入 token：${tokenOrUnknown(stats.input)} · 输出 token：${tokenOrUnknown(stats.output)} · 缓存命中 token：${tokenOrUnknown(stats.cached)}`,
        'muted pending-usage',
      ),
    );
  parts.push(
    node(
      'p',
      summary ? '正在加载完整请求上下文…' : '正在加载所选请求…',
      'empty pending-note is-loading',
    ),
  );
  content.replaceChildren(...parts);
  renderPiBar();
}
async function jumpToChartPoint(item: Summary) {
  const left = window.scrollX;
  const top = window.scrollY;
  cancelPiCurrent();
  mode = 'conversation';
  renderTabs();
  let requestMessageIndex: number | undefined;
  let version: number;
  if (item.history) {
    waitingForLatest = false;
    historyViewLeaf = item.id;
    historyJumpLeaf = undefined;
    version = ++sequence;
    selected = null;
    cancelDetailRequest();
    detail = null;
    deleteButton.disabled = true;
    piDetailKey = '';
    renderPiBar();
    await renderPiHistory();
    if (historyViewLeaf !== item.id) return;
  } else {
    const loading = select(item.id);
    version = sequence;
    await loading;
    if (version !== sequence || selected !== item.id || detail?.id !== item.id) return;
    const request = object(detail.forwardedRequest ?? detail.request);
    if (Array.isArray(request?.messages) && request.messages.length)
      requestMessageIndex = request.messages.length - 1;
  }
  const currentJump = () =>
    version === sequence &&
    mode === 'conversation' &&
    (item.history ? historyViewLeaf === item.id : selected === item.id && detail?.id === item.id);
  if (!currentJump()) return;
  const findTarget = () => {
    const content = el('content');
    // 折叠的轮次只有标题；先展开目标所在的那一组，再找它的消息节点。
    revealGroups(
      item.history
        ? item.id
        : requestMessageIndex === undefined
          ? undefined
          : String(requestMessageIndex),
    );
    const target = Array.from(content.querySelectorAll<HTMLElement>('.message')).find((message) =>
      item.history
        ? message.dataset.historyEntry === item.id
        : requestMessageIndex !== undefined &&
          message.dataset.messageIndex === String(requestMessageIndex),
    );
    const containers: HTMLDetailsElement[] = [];
    if (target) {
      if (target.parentElement) {
        let ancestor: HTMLElement | null = target.parentElement;
        while (ancestor && ancestor !== content) {
          if (ancestor.tagName.toLowerCase() === 'details')
            containers.push(ancestor as HTMLDetailsElement);
          ancestor = ancestor.parentElement;
        }
      } else {
        for (const candidate of Array.from(content.querySelectorAll<HTMLDetailsElement>('details')))
          if (Array.from(candidate.querySelectorAll<HTMLElement>('.message')).includes(target))
            containers.push(candidate);
      }
    }
    return { containers, target };
  };
  // 目标可能还在等待分帧插入；每帧查一次，找到就滚动，不必等后面的轮次全部加载。
  const findWhenReady = async () => {
    let found = findTarget();
    while (!found.target && appendingGeneration === appendGeneration) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (!currentJump()) return undefined;
      found = findTarget();
    }
    return found;
  };
  let found = await findWhenReady();
  if (!found || !currentJump()) return;
  if (item.history && !found.target) {
    historyJumpLeaf = item.id;
    piDetailKey = '';
    await renderPiHistory();
    if (!currentJump() || historyJumpLeaf !== item.id) return;
    found = await findWhenReady();
    if (!found || !currentJump() || historyJumpLeaf !== item.id) return;
  }
  const { containers, target } = found;
  if (!target) {
    if (item.history && historyJumpLeaf) {
      historyJumpLeaf = undefined;
      piDetailKey = '';
      await renderPiHistory();
      if (!currentJump()) return;
    }
    setMetaText('无法在当前上下文中定位该记录，可能已被压缩、移除或修改。');
    return;
  }
  if (item.history) setMetaText('');
  containers.forEach((container) => {
    container.open = true;
  });
  const targets = item.history
    ? [target]
    : Array.from(el('content').querySelectorAll<HTMLElement>('.message')).filter(
        (message) => Number(message.dataset.messageIndex) >= Number(target.dataset.messageIndex),
      );
  for (const message of targets) {
    message.classList.remove('chart-jump-highlight');
    void message.offsetWidth;
    message.classList.add('chart-jump-highlight');
  }
  scrollToContextTarget(target, left, top);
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
// 来源归属与操作贴在上下文区顶部：隐藏会话、清理已消失来源在历史视图和请求视图里都可达，
// 但历史内容本身只在没有选中请求时显示。
function piSourceBar(source: PiSource, extra: HTMLElement[] = []): HTMLElement {
  const bar = node('div', undefined, 'pi-source-bar');
  bar.append(
    node(
      'span',
      `pi 来源：${source.path ?? source.id}。历史来自 pi，不代表实际发送的完整请求。`,
      'pi-source',
    ),
  );
  if (source.conflict || piSources.filter((item) => item.sessionId === source.sessionId).length > 1)
    bar.append(node('span', '会话 ID 冲突：来源已隔离，实际请求归属不确定。', 'pi-warning'));
  if (source.status && source.status !== 'available' && source.status !== 'active')
    bar.append(node('span', `来源状态：${source.status}；历史可能不完整。`, 'pi-warning'));
  if (source.status === 'missing')
    bar.append(
      node(
        'span',
        '来源文件可能已删除或移出受管目录。确认清理将删除导入历史和可确定归属的实际请求，保留 pi 源文件。',
        'pi-warning',
      ),
    );
  const controls = node('div', undefined, 'pi-controls');
  controls.append(piActionButton('隐藏会话', source, 'hide'), ...extra);
  if (source.status === 'missing')
    controls.append(piActionButton('确认清理已消失来源', source, 'delete-missing'));
  bar.append(controls);
  return bar;
}
// 请求视图顶部的一行来源信息；状态没变就不重建，避免每 2 秒闪一次。
let piBarKey = '';
function renderPiBar() {
  const bar = el('pi-context-bar');
  const source = currentPiSource();
  const visible =
    mode !== 'pi-current' && source !== undefined && !source.hidden && detail !== null;
  const key = visible ? JSON.stringify(source) : '';
  const hidden = !visible;
  if (key === piBarKey && bar.hidden === hidden) return;
  piBarKey = key;
  bar.hidden = hidden;
  bar.replaceChildren();
  if (visible && source) {
    const history = node('button', '查看 pi 历史');
    history.type = 'button';
    history.addEventListener('click', () => {
      mode = 'conversation';
      renderTabs();
      waitingForLatest = false;
      historyViewLeaf = 'current';
      historyJumpLeaf = undefined;
      sequence++;
      selected = null;
      cancelDetailRequest();
      detail = null;
      deleteButton.disabled = true;
      setMetaText('');
      piDetailKey = '';
      renderPiBar();
      void renderPiHistory();
    });
    bar.append(piSourceBar(source, [history]));
  }
}
function piActionButton(label: string, source: PiSource, action: string): HTMLButtonElement {
  const button = node('button', label);
  const errorScope = `action:pi:${source.id}:${action}`;
  button.type = 'button';
  button.addEventListener('click', async () => {
    if (pendingPiActions.has(source.id)) return;
    if (
      action === 'delete-missing' &&
      !(await confirmDialog({
        title: '清理已消失来源',
        message: '确认清理此已消失来源？',
        details: [
          '将删除此来源的导入历史及可确定归属的 Loom 实际请求。',
          '磁盘上的 pi 源文件不会被删除，此操作不可撤销。',
        ],
        confirmLabel: '确认清理',
        tone: 'danger',
      }))
    )
      return;
    pendingPiActions.add(source.id);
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
      clearOperationError(errorScope);
      if (action === 'delete-missing' || action === 'hide') {
        homeSnapshotRevision++;
        homeCostTotals = null;
        homeCostStale = false;
        // 清理后该会话已不存在；隐藏后它也不再出现在列表里。留在原地址只会看到空页。
        if (source.sessionId === sessionId) {
          location.href = '/';
          return;
        }
        if (action === 'delete-missing') await refresh();
      }
      await refreshPi();
      if (sessionId === null) await refresh();
    } catch (error) {
      showError(error, errorScope, label);
    } finally {
      pendingPiActions.delete(source.id);
    }
  });
  return button;
}
let latestPiSyncStatus: PiSyncStatus | null = null;
let syncStarting = false;
let syncFailuresExpanded = false;
function renderPiSync(status: PiSyncStatus | null) {
  latestPiSyncStatus = status;
  const panel = el('pi-hidden-sessions');
  panel.replaceChildren();
  const hiddenSources =
    sessionId === null ? homeHiddenSources : piSources.filter((item) => item.hidden);
  panel.hidden = hiddenSources.length === 0;
  const busy = status?.phase === 'scanning' || status?.phase === 'importing';
  const synchronize = async (
    button: HTMLButtonElement,
    body: { mode: 'all' | 'failed'; root?: string; path?: string },
  ) => {
    if (syncStarting || button.disabled) return;
    syncStarting = true;
    button.disabled = true;
    try {
      await api('/api/pi/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      syncActionError = '';
      showToast('已触发历史同步');
      await refreshPi();
    } catch (error) {
      syncActionError = `历史同步失败：${error instanceof Error ? error.message : String(error)}`;
      updatePiSyncError(null);
    } finally {
      syncStarting = false;
      const running =
        latestPiSyncStatus?.phase === 'scanning' || latestPiSyncStatus?.phase === 'importing';
      button.disabled = running;
      for (const root of [el('pi-sync'), el('pi-sync-failures')])
        for (const current of root.querySelectorAll<HTMLButtonElement>('button'))
          current.disabled = running;
    }
  };
  const button = node('button', busy ? '同步中…' : '立即同步');
  button.type = 'button';
  button.disabled = syncStarting || busy;
  button.addEventListener('click', () => {
    void synchronize(button, { mode: 'all' });
  });
  el('pi-sync').replaceChildren(button);
  const failurePanel = el('pi-sync-failures');
  failurePanel.replaceChildren();
  const failures = status?.failures ?? [];
  failurePanel.hidden = failures.length === 0;
  if (failures.length) {
    const details = node('details');
    details.open = syncFailuresExpanded;
    details.addEventListener('toggle', () => {
      syncFailuresExpanded = details.open;
    });
    details.append(node('summary', `${failures.length} 个历史来源待处理（展开查看原因）`));
    const retryAll = node('button', '重试失败来源');
    retryAll.type = 'button';
    retryAll.disabled = syncStarting || busy;
    retryAll.addEventListener('click', () => {
      void synchronize(retryAll, { mode: 'failed' });
    });
    details.append(retryAll);
    for (const failure of failures) {
      const row = node('div', undefined, 'pi-sync-failure');
      row.append(node('strong', failure.path ?? failure.root));
      row.append(node('div', `同步根目录：${failure.root}`));
      row.append(node('div', failure.error || '旧版未保存具体原因，请重试以获取诊断。'));
      const label =
        failure.status === 'retrying'
          ? '重试中'
          : failure.status === 'pending'
            ? '待重试（本轮尚未成功）'
            : '上次同步失败';
      row.append(node('div', label, 'meta'));
      if (failure.failedAt) row.append(node('div', `上次失败：${failure.failedAt}`, 'meta'));
      if (failure.lastAttemptAt)
        row.append(node('div', `上次尝试：${failure.lastAttemptAt}`, 'meta'));
      const retry = node('button', '重试此来源');
      retry.type = 'button';
      retry.disabled = syncStarting || busy;
      retry.addEventListener('click', () => {
        void synchronize(retry, {
          mode: 'failed',
          root: failure.root,
          ...(failure.path ? { path: failure.path } : {}),
        });
      });
      row.append(retry);
      details.append(row);
    }
    failurePanel.append(details);
  }
  for (const source of hiddenSources) {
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
// pi saves system instructions as independent sections; keep their original boundaries.
function piSystemContent(message: Record<string, unknown>): string | string[] {
  const sections = object(message.sections);
  if (!sections) return typeof message.content === 'string' ? message.content : '';
  return Object.values(sections).filter((value): value is string => typeof value === 'string');
}
function piContent(value: unknown, calls: Map<string, string>): unknown {
  if (Array.isArray(value)) {
    for (const part of value) {
      const item = object(part);
      if (item?.type === 'toolCall' && typeof item.id === 'string' && typeof item.name === 'string')
        calls.set(item.id, item.name);
    }
  }
  return value;
}
// 把一条 pi 历史消息转成请求视图认识的形状；其余字段（模型、用量、耗时）另做一行元信息，
// 否则 renderMessage 会把它们当成未知内容块铺满页面。
function piDisplay(message: Record<string, unknown>, calls: Map<string, string>) {
  const role = String(message.role ?? 'unknown');
  if (role === 'system') return { role: 'system', content: piSystemContent(message) };
  if (role === 'toolResult')
    return {
      role: 'tool',
      tool_call_id: message.toolCallId,
      name: message.toolName,
      content: piContent(message.content, calls),
    };
  if (role === 'branchSummary' || role === 'compactionSummary')
    return { role, content: message.summary };
  return { role, content: piContent(message.content, calls) };
}
const piUsageLabels = [
  ['input', '输入'],
  ['output', '输出'],
  ['cacheRead', '缓存读'],
  ['cacheWrite', '缓存写'],
  ['totalTokens', '合计'],
] as const;
function piUsageText(usage: Record<string, unknown>): string {
  return piUsageLabels
    .map(([key, label]) => {
      const value = usage[key];
      return `${label} ${typeof value === 'number' ? formatTokens(value) : '—'}`;
    })
    .join(' · ');
}
function piModelLabel(message: Record<string, unknown>): string | undefined {
  const requested = typeof message.model === 'string' && message.model ? message.model : undefined;
  const actual =
    typeof message.responseModel === 'string' && message.responseModel
      ? message.responseModel
      : undefined;
  return requested && actual && requested !== actual
    ? `${requested} → ${actual}`
    : (actual ?? requested);
}
// 模型、供应商、结束原因和用量都在 JSON 里，只是一直没显示；历史消息按条带出来。
function piMetaLines(message: Record<string, unknown>): string[] {
  const role = message.role;
  const lines: string[] = [];
  if (role === 'assistant') {
    const model = piModelLabel(message);
    const parts = [
      model && `模型 ${model}`,
      typeof message.provider === 'string' && `供应商 ${message.provider}`,
      typeof message.api === 'string' && message.api,
      typeof message.thinkingLevel === 'string' && `思考 ${message.thinkingLevel}`,
      typeof message.stopReason === 'string' && `结束 ${message.stopReason}`,
      typeof message.durationMs === 'number' && `${(message.durationMs / 1000).toFixed(1)}s`,
    ].filter(Boolean);
    if (parts.length) lines.push(parts.join(' · '));
    const usage = object(message.usage);
    if (usage) lines.push(`用量（pi 上报）：${piUsageText(usage)}`);
    if (typeof message.errorMessage === 'string' && message.errorMessage)
      lines.push(`错误：${message.errorMessage}`);
  }
  if (role === 'toolResult') {
    const parts = [
      typeof message.durationMs === 'number' && `${message.durationMs} ms`,
      message.isError === true && '失败',
    ].filter(Boolean);
    if (parts.length) lines.push(parts.join(' · '));
  }
  return lines;
}
let piInferredUserTokens: Record<string, number> = {};
function piMessageView(
  message: Record<string, unknown>,
  index: number,
  calls: Map<string, string>,
  expanded: boolean,
) {
  const excluded =
    message.role === 'assistant' &&
    (message.stopReason === 'error' || message.stopReason === 'aborted');
  const item = renderMessage(piDisplay(message, calls), index, calls, expanded, excluded);
  if (message.role === 'user' && piInferredUserTokens[index] !== undefined) {
    item.append(
      node(
        'p',
        `按 pi 历史用量差值反推 ≈${formatTokens(piInferredUserTokens[index] ?? 0)} token（请求内容未完全验证）`,
        'muted',
      ),
    );
  }
  if (excluded) {
    item.className += ' pi-excluded';
    item.append(
      node(
        'p',
        `${message.stopReason === 'aborted' ? '已取消' : '请求失败'} · 未进入后续请求 · 上下文占比 0%`,
        'pi-excluded-label',
      ),
    );
  }
  for (const line of piMetaLines(message)) item.append(node('p', line, 'pi-message-meta'));
  return item;
}
function piGroup(
  boxClass: string,
  badgeClass: string,
  label: string,
  description: string,
  opened: boolean,
  messages: Record<string, unknown>[],
  indexes: number[],
  calls: Map<string, string>,
  lastUser: number,
  sourceIds?: (string | undefined)[],
) {
  // 轮次标题也带估算值，与请求视图的轮次块一致；没有估算时传 undefined，不会印出 0。
  const group = groupBlock(
    boxClass,
    badgeClass,
    label,
    description,
    opened,
    (body) => {
      indexes.forEach((index) => {
        const view = piMessageView(messages[index] ?? {}, index, calls, index === lastUser);
        const sourceId = sourceIds?.[index];
        // 图表跳转按来源条目定位：消息和条目 id 一起建，折叠组晚一点构造也不影响。
        if (sourceId !== undefined) view.dataset.historyEntry = sourceId;
        body.append(view);
      });
    },
    messageTokens(indexes),
    (key) => indexes.some((index) => String(index) === key || sourceIds?.[index] === key),
  );
  const first = indexes[0];
  if (first !== undefined)
    groupStateKeys.set(
      group,
      `${boxClass}|${sourceIds?.[first] ?? JSON.stringify(messages[first])}`,
    );
  return group;
}
// 已渲染输入的指纹。轮询每 2 秒调用一次 renderPiHistory，输入没变就直接返回：既不再下载
// 整份历史，也不推进版本号（推进版本号会打断正在进行的图表跳转）。
let piDetailKey = '';
let piChartKey = '';
const piDetailCache = new Map<string, { revision: string; detail: PiDetail }>();
const pendingPiDetails = new Map<
  string,
  { revision: string; promise: Promise<PiDetail>; controller?: AbortController }
>();
// 汇总行的字段都随新条目变化；用它判断「历史有没有变」，不必比对展开后的整棵投影。
function piSourceRevision(source: PiSource): string {
  return [
    source.id,
    source.status,
    source.hidden,
    source.activeGeneration,
    source.activeOffset,
    source.requestOnly,
    source.updatedAt,
    source.replies,
    source.totalTokens,
    source.sessionName,
    source.lastModel,
  ].join('|');
}
// 同一份来源内容只取一次：轮询、切回历史、从请求视图返回都复用已完成的详情。
function getPiDetail(path: string, revision: string): Promise<PiDetail> {
  const cached = piDetailCache.get(path);
  if (cached && cached.revision === revision) return Promise.resolve(cached.detail);
  // 同一个路径上的在途请求只在输入版本一致时复用：文件刚变过就重新取，别拿旧结果。
  const pending = pendingPiDetails.get(path);
  if (pending?.revision === revision) return pending.promise;
  // 同一路径换了版本：旧请求的结果已经没人要，直接取消，别再占着后端一次只跑一个的队列。
  pending?.controller?.abort();
  const controller = newAbortController();
  const request = api<PiDetail>(path, { ...(controller ? { signal: controller.signal } : {}) })
    .then((result) => {
      const expanded = expandPiDetail(result);
      if (pendingPiDetails.get(path)?.promise === request && !controller?.signal.aborted) {
        piDetailCache.set(path, { revision, detail: expanded });
        // 只留最近几个分支：翻历史时不会无限堆积。
        const oldest = piDetailCache.keys().next().value;
        if (piDetailCache.size > 6 && oldest !== undefined) piDetailCache.delete(oldest);
      }
      return expanded;
    })
    .finally(() => {
      if (pendingPiDetails.get(path)?.promise === request) pendingPiDetails.delete(path);
    });
  pendingPiDetails.set(path, { revision, promise: request, ...(controller ? { controller } : {}) });
  return request;
}
// 换分支或不再需要这份历史时，把还在排队的详情请求取消掉：后端并发只有 1，旧的重任务会
// 挡住新的一次点击。同一版本的在途请求不受影响，正在进行的跳转也不会被轮询打断。
function cancelPiDetails(keepPath?: string): void {
  for (const [path, entry] of pendingPiDetails) {
    if (path === keepPath) continue;
    entry.controller?.abort();
  }
}
// 历史只在没有选中请求时占据上下文区；选中请求时同一块区域显示请求上下文，两者不并排。
async function renderPiHistory() {
  if (mode === 'pi-current') return;
  const content = el('content');
  const source = currentPiSource();
  if (sessionId === null || !source || source.hidden) {
    if (piDetailKey) {
      piDetailKey = '';
      piDetailSequence++;
      cancelPiDetails();
    }
    clearOperationError('pi-detail-read');
    if (historyViewLeaf || !detail) el('token-map').replaceChildren();
    return;
  }
  const revision = piSourceRevision(source);
  // 冲突状态来自同 sessionId 的来源数量，不在 source 自身字段里，也要进入指纹。
  const peers = piSources.filter((item) => item.sessionId === source.sessionId).length;
  const key = [
    revision,
    peers,
    piLeaf ?? '',
    historyViewLeaf ?? '',
    historyJumpLeaf ?? '',
    source.requestOnly ? currentRecords().length : '',
  ].join('|');
  if (key === piDetailKey) return;
  if (source.requestOnly) {
    piDetailKey = key;
    piDetailSequence++;
    cancelPiDetails();
    clearOperationError('pi-detail-read');
    piChart = undefined;
    renderChart();
    if (mode === 'raw' || (!historyViewLeaf && (detail !== null || currentRecords().length)))
      return;
    renderTabs();
    setMetaText('');
    const items = currentRecords();
    const note = node(
      'p',
      items.length
        ? '本会话优先保存请求，已移除重复的 Pi 历史副本。请求快照与响应仍可查看，Pi 原会话文件保持原样。'
        : '本会话曾优先保存请求；请求已清空，原 Pi 会话文件仍可读取时，下一次同步会重新导入历史。',
      'note',
    );
    const parts = [piSourceBar(source, []), note];
    if (items[0]) {
      const id = items[0].id;
      const back = node('button', '查看已保存请求');
      back.type = 'button';
      back.addEventListener('click', () => {
        historyViewLeaf = undefined;
        historyJumpLeaf = undefined;
        void select(id);
      });
      parts.push(back);
    }
    appendGeneration++;
    el('token-map').replaceChildren();
    content.replaceChildren(...parts);
    return;
  }
  // 被后来的渲染取代时把指纹还回去，否则同一份输入再也不会重试（历史点会永远空着）。
  const abandon = () => {
    if (piDetailKey === key) piDetailKey = '';
  };
  const firstRender = piDetailKey === '';
  const version = ++piDetailSequence;
  piDetailKey = key;
  if (firstRender && (historyViewLeaf || detail === null))
    el('token-map').replaceChildren(
      node('p', '正在加载历史上下文的 Token 分布…', 'empty is-loading'),
    );
  if (detail === null && currentRecords().length === 0 && firstRender) {
    content.replaceChildren(node('p', '正在加载历史上下文…', 'empty is-loading'));
    void api<{
      entries: { id: string; type: string; timestamp: string | null; text: string | null }[];
    }>(`/api/pi/sessions/${encodeURIComponent(source.id)}/preview`)
      .then((preview) => {
        if (
          version !== piDetailSequence ||
          detail !== null ||
          currentRecords().length ||
          piDetailKey !== key ||
          !Array.isArray(preview.entries) ||
          !preview.entries.length
        )
          return;
        const items = preview.entries.map((entry) =>
          node('p', `${entry.timestamp ?? ''} ${entry.type}: ${entry.text ?? entry.id}`),
        );
        content.replaceChildren(
          node('p', '最近历史条目预览（未按分支投影）；完整上下文仍在加载。', 'pi-warning'),
          ...items,
        );
      })
      .catch(() => {});
  }
  const query =
    piLeaf === undefined ? '?compact=1' : `?compact=1&leaf=${encodeURIComponent(piLeaf)}`;
  const detailPath = `/api/pi/sessions/${encodeURIComponent(source.id)}${query}`;
  // 前一次渲染遗留的在途请求已经没用了，先取消，免得占住后端的单并发队列。
  cancelPiDetails(detailPath);
  const result = await getPiDetail(detailPath, revision).catch((error): null => {
    if (version !== piDetailSequence) return null;
    // 被我们自己取消：把指纹还回去，下一次轮询重新拉取，页面不会停在空白。
    if (isAbort(error)) {
      abandon();
      return null;
    }
    showError(error, 'pi-detail-read');
    piDetailKey = '';
    piChart = undefined;
    renderChart();
    if (historyViewLeaf || detail === null) el('token-map').replaceChildren();
    if (detail !== null || currentRecords().length) return null;
    content.replaceChildren(
      node(
        'p',
        `历史读取失败：${error instanceof Error ? error.message : String(error)}`,
        'pi-warning',
      ),
    );
    return null;
  });
  if (result === null) return;
  if (version !== piDetailSequence) {
    abandon();
    return;
  }
  const jumpLeaf = historyJumpLeaf;
  const historical = jumpLeaf
    ? await getPiDetail(
        `/api/pi/sessions/${encodeURIComponent(source.id)}?compact=1&leaf=${encodeURIComponent(jumpLeaf)}`,
        revision,
      ).catch((error: unknown) => {
        if (version === piDetailSequence && jumpLeaf === historyJumpLeaf) {
          abandon();
          if (!isAbort(error)) showError(error, 'pi-detail-read');
        }
        return null;
      })
    : null;
  if (version !== piDetailSequence || jumpLeaf !== historyJumpLeaf) {
    abandon();
    return;
  }
  if (!jumpLeaf || historical) clearOperationError('pi-detail-read');
  const replies: Summary[] = (result.projection?.path ?? []).flatMap((value) => {
    const entry = object(value);
    const data = object(entry?.data);
    const message = object(data?.message);
    if (entry?.type !== 'message' || message?.role !== 'assistant') return [];
    const usage = object(message.usage);
    const input = tokenCount(usage?.input);
    const cached = tokenCount(usage?.cacheRead);
    const write = tokenCount(usage?.cacheWrite);
    const prompt =
      input !== undefined && cached !== undefined && write !== undefined
        ? input + cached + write
        : undefined;
    const model = piModelLabel(message);
    return [
      {
        id: String(entry.id ?? ''),
        history: true,
        historyParentId: typeof entry.parentId === 'string' ? entry.parentId : null,
        sessionId: source.sessionId,
        createdAt: typeof data?.timestamp === 'string' ? data.timestamp : '',
        ...(model ? { model } : {}),
        ...(typeof message.responseId === 'string' ? { responseId: message.responseId } : {}),
        ...(object(entry.cost) ? { cost: object(entry.cost) as { amount?: number } } : {}),
        complete: true,
        usage: {
          prompt_tokens: prompt,
          cached_tokens: cached,
          completion_tokens: tokenCount(usage?.output),
        },
      },
    ];
  });
  // 图表指纹只需每条回复的少量标量：文件原地改写（同一 id、同一条数）也要让图表跟着更新。
  const chartKey = [
    revision,
    source.id,
    replies.length,
    ...replies.map((reply) => {
      const usage = object(reply.usage);
      return `${reply.id}:${reply.model ?? ''}:${reply.cost?.amount ?? ''}:${usage?.prompt_tokens ?? ''}:${usage?.cached_tokens ?? ''}:${usage?.completion_tokens ?? ''}`;
    }),
  ].join('|');
  if (chartKey !== piChartKey) {
    piChartKey = chartKey;
    piChart = { sourceId: source.id, items: replies };
    renderChart();
  }
  if (mode === 'raw' || (!historyViewLeaf && (detail !== null || currentRecords().length))) return;
  renderTabs();
  // 页面每 2 秒轮询一次；指纹没变就不动 DOM。否则折叠状态、展开的块和滚动位置每轮都会被
  // 重置，看起来就是页面在跳动。
  // 先在游离节点里搭好再一次性替换：中间没有「内容已清空、新内容还没到」的高度塌陷。
  const build = node('div', undefined, 'pi-build');
  const leaves = Array.isArray(result.leaves) ? result.leaves : [];
  let selector: HTMLElement[] = [];
  if (leaves.length) {
    const select = node('select');
    select.setAttribute('aria-label', '历史分支');
    for (const leaf of leaves) {
      const option = node('option', leaf);
      option.value = leaf;
      select.append(option);
    }
    select.value = piLeaf ?? result.selectedLeaf ?? leaves[leaves.length - 1] ?? '';
    select.addEventListener('change', () => {
      waitingForLatest = false;
      historyViewLeaf = 'current';
      historyJumpLeaf = undefined;
      piLeaf = select.value;
      piChart = undefined;
      renderChart();
      void renderPiHistory();
    });
    selector = [node('label', '历史分支 '), select];
  }
  build.append(piSourceBar(source, selector));
  if (historyViewLeaf && historyViewLeaf !== 'current') {
    const back = node('button', '返回当前历史');
    back.type = 'button';
    back.addEventListener('click', () => {
      historyViewLeaf = 'current';
      historyJumpLeaf = undefined;
      piDetailKey = '';
      void renderPiHistory();
    });
    build.append(node('p', '正在查看当前历史上下文。', 'muted'), back);
  }
  // 汇总行直接用服务端算好的数字；没有导入任何用量时整行省略。
  const summaryParts: string[] = [];
  const addTotal = (label: string, value: number | null | undefined) => {
    if (typeof value === 'number' && value > 0)
      summaryParts.push(`${label} ${formatTokens(value)}`);
  };
  addTotal('输入', source.inputTokens);
  addTotal('输出', source.outputTokens);
  addTotal('缓存读', source.cacheReadTokens);
  addTotal('缓存写', source.cacheWriteTokens);
  addTotal('合计', source.totalTokens);
  if (summaryParts.length)
    build.append(
      node(
        'p',
        `历史用量（pi 上报，${source.replies ?? 0} 条回复）：${summaryParts.join(' · ')}。历史上下文重复计入，不是实际请求的计费数据。`,
        'pi-usage',
      ),
    );
  const currentProjection = result.projection;
  const currentEntries = currentProjection?.projectedEntries ?? [];
  const currentIds = new Set(currentEntries.map((entry) => object(object(entry)?.sourceEntry)?.id));
  const earlierEntries = (historical?.projection?.projectedEntries ?? []).filter((entry) => {
    const id = object(object(entry)?.sourceEntry)?.id;
    return typeof id === 'string' && !currentIds.has(id);
  });
  const projection = earlierEntries.length
    ? {
        ...currentProjection,
        projectedEntries: [...earlierEntries, ...currentEntries],
        messages: [
          ...earlierEntries.flatMap((entry) => {
            const messages = object(entry)?.messages;
            return Array.isArray(messages) ? messages : [];
          }),
          ...(currentProjection?.messages ?? []),
        ],
      }
    : currentProjection;
  // 历史会话按真实请求的排版显示：连续的 system 消息折成「系统指令」，之后每条 user 开启一轮，
  // 该轮里的 assistant / toolResult 按原始顺序挂在轮内。最新一轮默认展开。
  const messages = (projection?.messages ?? [])
    .map((message) => object(message))
    .filter((message): message is Record<string, unknown> => message !== undefined);
  // 和请求视图用同一套分块估算：服务端按同样的 JSON 路径算出 units，这里只负责取数和换算。
  const estimate = earlierEntries.length ? undefined : result.tokens;
  tokenUnits = estimate?.units ?? {};
  tokenImageUnits = estimate?.imageUnits ?? {};
  tokenUnknownImages = estimate?.unknownImages ?? [];
  tokenUnknownReasoning = estimate?.unknownReasoning ?? [];
  tokenLegacy = typeof estimate?.scale === 'number';
  tokenProfile = profileOf(estimate?.scale);
  tokenReady = Object.keys(tokenUnits).length > 0 || Object.keys(tokenImageUnits).length > 0;
  // 历史投影不对应某一次完整请求，不能用某次请求的输入量计算各块占比。
  tokenBase = undefined;
  tokenBaseMeasured = false;
  droppedThinking = {};
  backfilledTokens = {};
  lastDiffJumpFocus = undefined;
  if (estimate) {
    const tools = tokenUnits.tools ?? 0;
    const estimated = estimate.estimated ?? 0;
    const images = Object.values(tokenImageUnits).reduce((sum, count) => sum + count, 0);
    const scaled =
      Math.round(tools * tokenProfile.tools) +
      Math.round((estimated - tools - images) * tokenProfile.messages) +
      images;
    const notes = [
      `分块估算合计 ≈${formatTokens(scaled)} token${tokenUnknownImages.length || tokenUnknownReasoning.length ? '（仅含已知部分，不含未知图片或推理状态）' : ''}`,
    ];
    if (images) notes.push('图片按 GPT-5.4 规则参考估算');
    if (tokenProfile.hidden !== null)
      notes.push(`基线估算值 ≈${formatTokens(tokenProfile.hidden)} token`);
    else notes.push('该后端未标定，按 1:1 计数');
    build.append(
      node('p', `${notes.join(' · ')}；历史投影不对应单次请求，不显示输入占比。`, 'pi-usage'),
    );
  }
  piInferredUserTokens = earlierEntries.length ? {} : (result.inferredUserTokens ?? {});
  const calls = new Map<string, string>();
  const rounds: number[][] = [];
  let systemCount = 0;
  let lastUser = -1;
  for (const [index, message] of messages.entries()) {
    const role = message.role;
    if (role === 'system' && rounds.length === 0) {
      systemCount++;
      continue;
    }
    let current = rounds.at(-1);
    if (role === 'user' || current === undefined) {
      current = [];
      rounds.push(current);
      if (role === 'user') lastUser = index;
    }
    current.push(index);
  }
  const context = node('section', undefined, 'message-section');
  const roundCount = rounds.length;
  context.append(
    node('h2', `上下文 · ${messages.length} 条消息 · ${roundCount} 轮`),
    node('p', '按 pi 会话文件的父链投影；系统指令、模型与工具信息都取自 pi 写入的字段。', 'muted'),
  );
  if (result.tools?.length) context.append(toolsBlock(result.tools));
  if (systemCount)
    context.append(
      piGroup(
        'block-instructions',
        'badge-system',
        '系统指令',
        `${systemCount} 条消息 · ${messages.slice(0, systemCount).reduce((total, message) => {
          const content = piSystemContent(message);
          return (
            total +
            (Array.isArray(content)
              ? content.reduce((sum, part) => sum + part.length, 0)
              : content.length)
          );
        }, 0)} 字符`,
        false,
        messages,
        Array.from({ length: systemCount }, (_, index) => index),
        calls,
        lastUser,
      ),
    );
  const sourceIds: (string | undefined)[] = [];
  for (const value of projection?.projectedEntries ?? []) {
    const entry = object(value);
    const source = object(entry?.sourceEntry);
    if (!Array.isArray(entry?.messages)) continue;
    for (const message of entry.messages) {
      if (object(message)) sourceIds.push(typeof source?.id === 'string' ? source.id : undefined);
    }
  }
  rounds.forEach((indexes, position) => {
    const first = messages[indexes[0] ?? 0] ?? {};
    const chars = indexes.reduce((total, index) => total + messageChars(messages[index] ?? {}), 0);
    context.append(
      piGroup(
        'block-round',
        'badge-round',
        `第 ${position + 1} 轮`,
        `${userPreview(first)} · ${indexes.length} 条消息 · ${chars} 字符`,
        position === rounds.length - 1,
        messages,
        indexes,
        calls,
        lastUser,
        sourceIds,
      ),
    );
  });
  if (!messages.length) context.append(node('p', '这个分支没有可显示的消息。', 'muted'));
  const historyOrigins: Record<number, { role: string; customType?: string }> = {};
  let originCursor = 0;
  for (const entry of projection?.projectedEntries ?? []) {
    const item = object(entry);
    const sourceEntry = object(item?.sourceEntry);
    const partMessages = Array.isArray(item?.messages) ? item.messages : [];
    for (const msg of partMessages) {
      const msgObj = object(msg);
      if (!msgObj) continue;
      const role =
        sourceEntry?.type === 'custom_message'
          ? 'custom'
          : typeof msgObj.role === 'string'
            ? msgObj.role
            : undefined;
      const customType =
        typeof msgObj.customType === 'string'
          ? msgObj.customType
          : typeof sourceEntry?.customType === 'string'
            ? sourceEntry.customType
            : undefined;
      if (role || customType) {
        historyOrigins[originCursor] = {
          role: role ?? 'unknown',
          ...(customType ? { customType } : {}),
        };
      }
      originCursor++;
    }
  }
  const mapMessages = messages.map((message) =>
    message.role === 'system'
      ? { ...message, content: piSystemContent(message) }
      : message.role === 'compactionSummary' || message.role === 'branchSummary'
        ? { ...message, content: message.summary }
        : message,
  );
  el('token-map').replaceChildren(
    renderTokenMap(
      { messages: mapMessages, tools: result.tools },
      undefined,
      Object.keys(historyOrigins).length ? historyOrigins : undefined,
    ),
  );
  build.append(context);
  if (projection?.diagnostics?.length) build.append(dump('历史投影提示', projection.diagnostics));
  if (projection?.path?.length)
    build.append(dump('原始历史条目（含未知类型）', projection.path, true));
  // Match each round by its first source entry (or first message for older projections),
  // then restore nested blocks within that round instead of indexing the whole page.
  const previous = Array.from(content.querySelectorAll<HTMLDetailsElement>('details'));
  const previousGroups = new Map<string, HTMLDetailsElement>();
  for (const item of previous) {
    if (!groupPopulate.has(item)) continue;
    const key = groupKeyOf(item);
    if (key !== undefined) previousGroups.set(key, item);
  }
  const fresh = Array.from(build.querySelectorAll<HTMLDetailsElement>('details'));
  for (const item of fresh) {
    if (!groupPopulate.has(item)) continue;
    const key = groupKeyOf(item);
    const before = key === undefined ? undefined : previousGroups.get(key);
    if (!before) continue;
    item.open = before.open;
    if (!before.open) continue;
    groupPopulate.get(item)?.();
    const oldBlocks = Array.from(before.querySelectorAll<HTMLDetailsElement>('details'));
    const newBlocks = Array.from(item.querySelectorAll<HTMLDetailsElement>('details'));
    newBlocks.forEach((block, index) => {
      const old = oldBlocks[index];
      if (old?.className === block.className) block.open = old.open;
    });
  }
  const generation = ++appendGeneration;
  const roundsToAppend = Array.from(context.children, (item) => item as HTMLElement);
  context.replaceChildren();
  content.replaceChildren(...Array.from(build.children));
  appendBatched(context, roundsToAppend, generation);
}

interface ModelUsage {
  day: string;
  provider?: string;
  model: string;
  tokens: number;
  tokenCount: number;
  amount: number;
  costCount: number;
  count: number;
}
interface HomeCostTotal {
  amount: number;
  covered: number;
  count: number;
  modelUsage?: ModelUsage[];
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  pairedInputTokens?: number;
  inputCount?: number;
  outputCount?: number;
  totalCount?: number;
  cachedCount?: number;
}
let homeOverviewAvailable: boolean | undefined;
let homeOverviewRetryAt = 0;
let homeOverviewGeneratedAt: string | null = null;
let homeOverviewPending = false;
let homeCostTotals: HomeCostTotal[] | null = null;
let homeCostError = false;
let homeCostPending = false;
let homeCostStale = false;
let homeCostKey = '';
let homeCostFetchedAt = 0;
let homeSnapshotRequested = false;
let homeSnapshotRevision = 0;
let piSyncKey = '';
let syncActionError = '';
let syncStatusError = '';
let piSourcesError = '';
function updatePiSyncError(status: PiSyncStatus | null) {
  if (status) {
    syncStatusError =
      status.phase === 'failed' || (status.failed ?? 0) > 0 || status.error
        ? `历史同步失败：${status.error || `${status.failed ?? 0} 个来源未同步`}`
        : '';
  }
  const messages = [syncActionError, syncStatusError, piSourcesError].filter(Boolean);
  const warning = el('pi-sync-error');
  const nextText = messages.join('\n');
  const nextHidden = messages.length === 0;
  if (warning.textContent !== nextText) warning.textContent = nextText;
  if (warning.hidden !== nextHidden) warning.hidden = nextHidden;
}
function renderHomeOverview() {
  if (homeRows !== undefined || !homePageReady) renderOverview([], [], true);
  else renderList();
}
function refreshHomeCostSnapshot() {
  if (homeSnapshotRequested || homeCostTotals !== null) return;
  homeSnapshotRequested = true;
  const revision = homeSnapshotRevision;
  void api<HomeCostTotal[] | null>('/api/cost-totals/snapshot')
    .then((snapshot) => {
      if (
        revision === homeSnapshotRevision &&
        homeOverviewAvailable !== true &&
        homeCostTotals === null &&
        Array.isArray(snapshot)
      ) {
        homeCostTotals = snapshot;
        homeCostStale = true;
        renderHomeOverview();
      }
    })
    .catch(() => {});
}
function refreshLegacyHomeCosts() {
  refreshHomeCostSnapshot();
  if (homeCostPending) return;
  // 旧接口的全量计算只在数据变化时触发，另加 30 秒的兜底刷新。
  const costKey = JSON.stringify([
    records.map((item) => [item.id, item.cost?.amount ?? null]),
    piSources.map((item) => [item.id, item.hidden, item.replies ?? 0, item.totalTokens ?? 0]),
  ]);
  if (homeCostKey === costKey && Date.now() - homeCostFetchedAt < 30_000) return;
  homeCostKey = costKey;
  homeCostFetchedAt = Date.now();
  homeCostPending = true;
  const revision = homeSnapshotRevision;
  void api<HomeCostTotal[] | null>('/api/cost-totals')
    .then(
      (totals) => {
        if (revision !== homeSnapshotRevision) return;
        const next = Array.isArray(totals) ? totals : homeCostTotals;
        const stale = !Array.isArray(totals) && next !== null;
        const changed =
          homeCostError ||
          homeCostStale !== stale ||
          JSON.stringify(homeCostTotals) !== JSON.stringify(next);
        homeCostTotals = next;
        homeCostError = false;
        homeCostStale = stale;
        if (changed) renderHomeOverview();
      },
      () => {
        if (revision !== homeSnapshotRevision) return;
        homeCostKey = '';
        homeCostError = true;
        homeCostStale = homeCostTotals !== null;
        renderHomeOverview();
      },
    )
    .finally(() => {
      homeCostPending = false;
    });
}
function refreshHomeCosts() {
  if (homeOverviewAvailable === false) {
    refreshLegacyHomeCosts();
    return;
  }
  if (homeOverviewPending || Date.now() < homeOverviewRetryAt) return;
  homeOverviewPending = true;
  const revision = homeSnapshotRevision;
  void api<{
    totals: HomeCostTotal[] | null;
    generatedAt: string | null;
    stale: boolean;
    error: string | null;
  }>('/api/home/overview')
    .then((snapshot) => {
      if (revision !== homeSnapshotRevision) return;
      homeOverviewAvailable = true;
      homeOverviewRetryAt = 0;
      const changed =
        JSON.stringify([homeCostTotals, homeCostStale, homeCostError, homeOverviewGeneratedAt]) !==
        JSON.stringify([
          snapshot.totals,
          snapshot.stale,
          Boolean(snapshot.error),
          snapshot.generatedAt,
        ]);
      homeCostTotals = snapshot.totals;
      homeCostStale = snapshot.stale;
      homeCostError = Boolean(snapshot.error);
      homeOverviewGeneratedAt = snapshot.generatedAt;
      if (changed) renderHomeOverview();
    })
    .catch((error) => {
      if (revision !== homeSnapshotRevision) return;
      if (error instanceof ApiResponseError && error.status === 404) {
        homeOverviewAvailable = false;
        refreshLegacyHomeCosts();
        return;
      }
      homeOverviewAvailable = undefined;
      homeOverviewRetryAt = Date.now() + 5_000;
      homeCostError = true;
      homeCostStale = homeCostTotals !== null;
      refreshHomeCostSnapshot();
      renderHomeOverview();
    })
    .finally(() => {
      homeOverviewPending = false;
    });
}
let piRefreshSequence = 0;
async function refreshPi() {
  const seq = ++piRefreshSequence;
  if (!el('pi-sync').children.length) renderPiSync(null);
  let historyStarted = false;
  // 已加载的来源继续显示；后台轮询不再插入初次加载提示，避免页面每两秒跳动。
  if (sessionId !== null && !piSourcesAvailable && !piSourcesError)
    piSourcesError = '正在加载历史来源，列表尚未完整。';
  updatePiSyncError(null);
  const sourcesRequest = (async () => {
    if (sessionId === null) return piSources;
    const selected = await api<{ sources: PiSource[] }>(
      `/api/pi/sessions?session=${encodeURIComponent(sessionId)}`,
    );
    if (!Array.isArray(selected.sources)) throw new Error('Invalid session sources');
    if (seq !== piRefreshSequence) return selected.sources;
    piSources = [...selected.sources];
    piSourcesAvailable = true;
    renderPiBar();
    if (currentPiSource()) {
      historyStarted = true;
      void renderPiHistory();
    }
    return selected.sources;
  })();
  void sourcesRequest.then(
    () => {
      if (seq !== piRefreshSequence) return;
      if (sessionId === null || piSourcesAvailable) piSourcesError = '';
      clearOperationError('pi-sources-read');
      updatePiSyncError(null);
    },
    (error: unknown) => {
      if (seq !== piRefreshSequence) return;
      piSourcesError = 'pi 历史来源读取失败；现有请求仍可查看。';
      showError(error, 'pi-sources-read');
      updatePiSyncError(null);
    },
  );
  const syncRequest = api<PiSyncStatus>('/api/pi/sync');
  if (sessionId === null) refreshHomeCosts();
  void syncRequest.then(
    (status) => {
      if (seq !== piRefreshSequence) return;
      clearOperationError('pi-sync-read');
      updatePiSyncError(status);
    },
    (error: unknown) => {
      if (seq !== piRefreshSequence) return;
      syncStatusError = '历史同步状态读取失败。';
      showError(error, 'pi-sync-read');
      updatePiSyncError(null);
    },
  );
  const [sourcesResult, syncResult] = await Promise.allSettled([sourcesRequest, syncRequest]);
  if (seq !== piRefreshSequence) return;
  const previousCosts = JSON.stringify([homeCostTotals, homeCostError]);
  const previous = `${piSourcesAvailable}:${piListKey}`;
  if (
    sessionId !== null &&
    sourcesResult.status === 'fulfilled' &&
    Array.isArray(sourcesResult.value)
  ) {
    piSources = sourcesResult.value;
    piSourcesAvailable = true;
    piListKey = JSON.stringify(piSources);
  }
  // 同步状态没变就不重建面板：按钮和已隐藏行每 2 秒重来一次会让页面闪动。
  const status = syncResult.status === 'fulfilled' ? syncResult.value : null;
  const syncKey = JSON.stringify([
    status,
    piSources
      .filter((item) => item.hidden)
      .map((item) => [item.id, item.hiddenBaselineEstablished]),
  ]);
  if (syncKey !== piSyncKey) {
    piSyncKey = syncKey;
    renderPiSync(status);
  }
  if (
    previous !== `${piSourcesAvailable}:${piListKey}` ||
    previousCosts !== JSON.stringify([homeCostTotals, homeCostError])
  ) {
    if (sessionId === null) renderHomeOverview();
    else renderList();
  }
  if (sessionId === null) refreshSessionTimes();
  renderPiBar();
  if (sessionId !== null && !historyStarted) await renderPiHistory();
}
function refreshSessionTimes() {
  for (const row of Array.from(el('sessions').children)) {
    const cell = Array.from(row.children).at(-1) as HTMLElement | undefined;
    const value = cell?.dataset.updatedAt;
    if (!cell || !value) continue;
    const date = new Date(value);
    const elapsed = Date.now() - date.getTime();
    const seconds = Math.max(0, Math.floor(elapsed / 1000));
    cell.textContent = !Number.isFinite(seconds)
      ? '—'
      : elapsed > 7 * 86400000
        ? date.toLocaleString()
        : seconds >= 86400
          ? `${Math.floor(seconds / 86400)}d`
          : seconds >= 3600
            ? `${Math.floor(seconds / 3600)}h`
            : seconds >= 60
              ? `${Math.floor(seconds / 60)}m`
              : `${seconds}s`;
  }
}
function renderSessionPagination() {
  const pages = Math.max(1, Math.ceil(homeSessionTotal / sessionsPerPage));
  const pagination = el('session-pagination');
  pagination.replaceChildren();
  if (homeSessionTotal > sessionsPerPage) {
    const first = node('button', '首页');
    first.type = 'button';
    first.disabled = sessionPage === 0;
    first.addEventListener('click', () => {
      sessionPage = 0;
      void refresh();
    });
    const previous = node('button', '上一页');
    previous.type = 'button';
    previous.disabled = sessionPage === 0;
    previous.addEventListener('click', () => {
      sessionPage--;
      void refresh();
    });
    const next = node('button', '下一页');
    next.type = 'button';
    next.disabled = sessionPage === pages - 1;
    next.addEventListener('click', () => {
      sessionPage++;
      void refresh();
    });
    const last = node('button', '尾页');
    last.type = 'button';
    last.disabled = sessionPage === pages - 1;
    last.addEventListener('click', () => {
      sessionPage = pages - 1;
      void refresh();
    });
    const label = node('label', '跳至 ');
    const input = node('input');
    input.type = 'number';
    input.min = '1';
    input.max = String(pages);
    input.step = '1';
    input.setAttribute('aria-label', '跳转页码');
    label.append(input);
    const jump = node('button', '跳转');
    jump.type = 'button';
    const error = node('span', '', 'pagination-error');
    error.setAttribute('role', 'status');
    const go = () => {
      const page = Number(input.value);
      if (!input.value.trim() || !Number.isInteger(page) || page < 1 || page > pages) {
        error.textContent = `请输入 1 到 ${pages} 的整数页码`;
        return;
      }
      sessionPage = page - 1;
      void refresh();
    };
    jump.addEventListener('click', go);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') go();
    });
    pagination.append(
      first,
      previous,
      node('span', `第 ${sessionPage + 1} / ${pages} 页`),
      next,
      last,
      label,
      jump,
      error,
    );
  }
}
function renderHomeSummary() {
  const scrollState =
    typeof window !== 'undefined' && typeof window.scrollTo === 'function'
      ? { left: window.scrollX, top: window.scrollY }
      : null;
  renderOverview([], [], true);
  syncHomeViewControls();
  renderWorkspaceOptions();
  renderSessionModelFilterChip();
  const staleSuffix = homeRowsStale ? '（更新中）' : '';
  const hasSearchOrModelFilter = Boolean(sessionQuery || sessionModelFilter);
  el('session-count').textContent =
    homeView === 'trash'
      ? hasSearchOrModelFilter
        ? `回收站找到 ${homeSessionTotal} 个匹配会话${staleSuffix}`
        : `回收站 ${homeSessionTotal} 个会话${staleSuffix}`
      : hasSearchOrModelFilter
        ? `找到 ${homeSessionTotal} 个匹配会话${staleSuffix}`
        : `${homeSessionTotal} 个会话${staleSuffix}`;
  const list = el('sessions');
  list.replaceChildren();
  homeSelectableEntries = [];
  homeRowCheckboxes = new Map();
  homeRowElements = new Map();
  for (const data of homeRows ?? []) {
    const isDeleted = data.loomDeleted === true || homeView === 'trash';
    const row = node('tr', undefined, 'session-row');
    const summary: Summary = {
      id: data.key,
      sessionId: data.sessionId,
      createdAt: data.updated ?? '',
      complete: true,
      sessionName: data.sessionName,
      firstUser: data.firstUser,
      question: data.question ?? null,
    };
    const displayTitle = sessionTitle([summary], data.sessionId, data.source);
    const selectCell = node('td', undefined, 'session-select-col');
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    const canSelect = homeView === 'trash' ? isDeleted : !isDeleted;
    if (!canSelect) {
      checkbox.disabled = true;
      checkbox.setAttribute('aria-label', `${displayTitle}（回收站）`);
    } else {
      addClass(selectCell, 'is-clickable');
      const entry: HomeSelectionEntry = {
        key: data.key,
        sessionId: data.sessionId,
        sourceId: data.sourceId,
        hasPiHistory:
          homeView === 'trash' ? data.trashKind === 'pi' : data.source?.status === 'available',
      };
      homeSelectableEntries.push(entry);
      homeRowCheckboxes.set(data.key, checkbox);
      homeRowElements.set(data.key, row);
      const checked = selectAllMatching || selectedHomeSessions.has(data.key);
      checkbox.checked = checked;
      if (checked) addClass(row, 'is-selected');
      checkbox.disabled = homeSessionActionPending;
      checkbox.setAttribute(
        'aria-label',
        homeView === 'trash' ? `选择回收站会话 ${displayTitle}` : `选择会话 ${displayTitle}`,
      );
      const applySelection = (nextChecked: boolean) => {
        if (nextChecked) selectedHomeSessions.set(data.key, entry);
        else {
          selectAllMatching = false;
          selectedHomeSessions.delete(data.key);
        }
        syncHomeSelectionControls();
      };
      checkbox.addEventListener('change', () => {
        applySelection(checkbox.checked);
      });
      checkbox.addEventListener('dblclick', (event) => {
        event.stopPropagation();
      });
      selectCell.addEventListener('click', (event) => {
        if (event?.target === checkbox || checkbox.disabled) return;
        checkbox.checked = !checkbox.checked;
        applySelection(checkbox.checked);
      });
      selectCell.addEventListener('dblclick', (event) => {
        event.stopPropagation();
      });
    }
    selectCell.append(checkbox);
    const title = node('td', undefined, 'session-title-col');
    if (isDeleted) {
      const isPiTrash = data.trashKind === 'pi';
      row.title = isPiTrash
        ? '该会话在回收站中（已清除 Loom 存储），双击可从 Pi 历史恢复'
        : '该会话在回收站中（7 天后自动清理），双击可恢复';
      const deletedTitle = node('span', displayTitle, 'session-link is-deleted');
      deletedTitle.title = data.sessionId;
      title.append(deletedTitle);
      row.addEventListener('dblclick', async (event) => {
        if (homeSessionActionPending || event?.target === checkbox) return;
        const confirmed = await confirmDialog(
          isPiTrash
            ? {
                title: '从 Pi 历史恢复会话',
                message: `确定从本地 Pi 历史文件重新恢复「${displayTitle}」？`,
                details: ['恢复后将重新同步该会话的历史记录，并移出回收站。'],
                confirmLabel: '从 Pi 历史恢复',
                tone: 'primary',
              }
            : {
                title: '恢复会话',
                message: `确定将「${displayTitle}」从回收站恢复？`,
                details: ['恢复后会话将回到正常列表，不会在 7 天到期时被清理。'],
                confirmLabel: '立即恢复',
                tone: 'primary',
              },
        );
        if (!confirmed) return;
        void restoreTrashedSession({
          key: data.key,
          sessionId: data.sessionId,
          sourceId: data.sourceId,
        });
      });
    } else {
      const link = node('a', displayTitle, 'session-link');
      link.href = `/?session=${encodeURIComponent(data.sessionId)}${data.sourceId ? `&source=${encodeURIComponent(data.sourceId)}` : ''}`;
      link.title = data.sessionId;
      title.append(link);
    }
    const workspaceCwd =
      typeof data.cwd === 'string' && data.cwd.trim()
        ? data.cwd.trim()
        : typeof data.source?.cwd === 'string' && data.source.cwd.trim()
          ? data.source.cwd.trim()
          : null;
    if (workspaceCwd) {
      const badge = node('small', compactWorkspacePath(workspaceCwd), 'session-workspace-badge');
      badge.title = `工作目录：${workspaceCwd}`;
      title.append(badge);
    }
    if (isDeleted) title.append(node('small', formatTrashBadge(data), 'session-coverage'));
    markNoHistorySession(title, data);
    if (data.source && data.conflict)
      title.append(node('small', ' · 来源冲突（归属不确定）', 'session-coverage'));
    markPiCapture(title, data.piCapture);
    const count = node('td', String(data.requests), 'session-num-col');
    if (data.interrupted)
      count.append(node('small', `${data.interrupted} 条残缺`, 'session-coverage session-subline'));
    if (data.source?.replies)
      count.append(
        node('small', `pi ${data.source.replies} 条回复`, 'session-coverage session-subline'),
      );
    const tokens = node(
      'td',
      data.tokens === null ? '未知' : formatTokens(data.tokens),
      'session-num-col',
    );
    tokens.title =
      data.requests === 0 && data.tokens !== null
        ? '来自 Pi 历史记录的回复累计用量；历史上下文重复计入。'
        : `${data.tokenCount}/${data.requests} 次请求有完整用量；历史上下文重复计入。`;
    if (data.tokenCount > 0 && data.tokenCount < data.requests)
      tokens.append(
        node(
          'small',
          `（${data.tokenCount}/${data.requests}）`,
          'session-coverage session-subline',
        ),
      );
    const cost = node(
      'td',
      data.cost.covered
        ? data.cost.amount > 0 && data.cost.amount < 0.0001
          ? '<$0.0001'
          : `$${data.cost.amount.toFixed(4)}`
        : '未知',
      'session-num-col',
    );
    cost.title = `${data.cost.covered}/${data.cost.count} 条记录有费用；按官方价格估算。`;
    if (data.cost.covered > 0 && data.cost.covered < data.cost.count)
      cost.append(
        node(
          'small',
          `（${data.cost.covered}/${data.cost.count}）`,
          'session-coverage session-subline',
        ),
      );
    const modelCell = node('td', data.model ?? '—', 'session-model-col');
    if (data.model) modelCell.title = data.model;
    const time = node('td', '—', 'session-time-col');
    if (data.updated) {
      time.dataset.updatedAt = data.updated;
      time.title = new Date(data.updated).toLocaleString();
    }
    row.append(selectCell, title, count, tokens, cost, modelCell, time);
    list.append(row);
  }
  syncHomeSelectionControls();
  if (!homeRows?.length) {
    const row = node('tr');
    const modelLabelText = sessionModelFilter
      ? formatSessionModelLabel(sessionModelFilter, sessionProviderFilter)
      : '';
    const cell = node(
      'td',
      homeView === 'trash'
        ? sessionQuery
          ? '回收站中未找到匹配该标题的会话。'
          : modelLabelText
            ? `回收站中未找到使用过模型「${modelLabelText}」的会话。`
            : sessionWorkspace
              ? '回收站该路径下暂无会话。'
              : '回收站为空。'
        : sessionQuery
          ? homeRowsPending
            ? '未找到匹配会话（会话列表仍在更新，稍后会自动刷新）。'
            : '未找到匹配该标题的会话。'
          : modelLabelText
            ? homeRowsPending
              ? `未找到使用过模型「${modelLabelText}」的会话（会话列表仍在更新，稍后会自动刷新）。`
              : `未找到使用过模型「${modelLabelText}」的会话。`
            : homeRowsPending
              ? '正在准备会话列表，稍后会自动更新。'
              : sessionWorkspace
                ? '该路径下暂无会话。'
                : '暂无会话。',
      'empty',
    );
    cell.setAttribute('colspan', '7');
    row.append(cell);
    list.append(row);
  }
  refreshSessionTimes();
  renderSessionPagination();
  if (scrollState && (window.scrollX !== scrollState.left || window.scrollY !== scrollState.top)) {
    window.scrollTo({ left: scrollState.left, top: scrollState.top, behavior: 'instant' });
  }
}
let remainingMetadataPending: number | undefined;
async function loadRemainingSessionMetadata(revision: string, seq: number) {
  if (remainingMetadataPending === seq || sessionId === null) return;
  remainingMetadataPending = seq;
  try {
    const result = await api<{ records: Summary[]; revision: string; limited: boolean }>(
      `/api/requests?session=${encodeURIComponent(sessionId)}&view=page&limit=0`,
    );
    if (seq !== listSequence || sessionRevision !== revision) return;
    clearOperationError('list');
    sessionRevision = result.revision;
    sessionMetadataComplete = !result.limited;
    replaceSessionRecords(result.records);
    listKey = JSON.stringify(records);
    renderList();
  } catch (error) {
    if (seq === listSequence) showError(error, 'list');
  } finally {
    if (remainingMetadataPending === seq) remainingMetadataPending = undefined;
  }
}
function renderList() {
  if (sessionId === null && !homePageReady) {
    renderOverview([], [], true);
    el('session-count').textContent = '正在加载会话列表…';
    return;
  }
  if (sessionId === null && homeRows !== undefined) {
    renderHomeSummary();
    return;
  }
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
    const updatedAt = (row: (typeof rows)[number]) => {
      const times = [row.items[0]?.createdAt, row.source?.updatedAt]
        .filter((value): value is string => Boolean(value))
        .map((value) => ({ value, time: Date.parse(value) }))
        .filter(({ time }) => Number.isFinite(time));
      return times.reduce<(typeof times)[number] | undefined>(
        (latest, item) => (!latest || item.time > latest.time ? item : latest),
        undefined,
      );
    };
    const order = new Map(
      homeSessionOrder.map((item, index) => [
        `${item.sessionId}\u0000${item.sourceId ?? ''}`,
        index,
      ]),
    );
    rows.sort((a, b) => {
      const aOrder = order.get(`${a.id}\u0000${a.source?.id ?? ''}`);
      const bOrder = order.get(`${b.id}\u0000${b.source?.id ?? ''}`);
      if (aOrder !== undefined || bOrder !== undefined)
        return (aOrder ?? Number.MAX_SAFE_INTEGER) - (bOrder ?? Number.MAX_SAFE_INTEGER);
      const aTime = updatedAt(a)?.time ?? -Infinity;
      const bTime = updatedAt(b)?.time ?? -Infinity;
      return aTime === bTime ? 0 : aTime > bTime ? -1 : 1;
    });
    renderOverview(
      records,
      records.map((item) => cacheStats(item.usage)),
      true,
      records,
      records.length,
      homeCostError,
    );
    el('session-count').textContent = `${homeSessionTotal} 个会话`;
    const list = el('sessions');
    list.replaceChildren();
    homeSelectableEntries = [];
    homeRowCheckboxes = new Map();
    homeRowElements = new Map();
    const visible = rows;
    for (const rowData of visible) {
      const { id, items, source } = rowData;
      const rowKey = source && isolated.includes(source) ? `source:${source.id}` : `session:${id}`;
      const row = node('tr', undefined, 'session-row');
      const displayTitle = sessionTitle(items, id, source);
      const selectCell = node('td', undefined, 'session-select-col is-clickable');
      const checkbox = node('input');
      checkbox.type = 'checkbox';
      const entry: HomeSelectionEntry = {
        key: rowKey,
        sessionId: id,
        sourceId: source?.id ?? null,
        hasPiHistory: source?.status === 'available',
      };
      homeSelectableEntries.push(entry);
      homeRowCheckboxes.set(rowKey, checkbox);
      homeRowElements.set(rowKey, row);
      const checked = selectedHomeSessions.has(rowKey);
      checkbox.checked = checked;
      if (checked) addClass(row, 'is-selected');
      checkbox.disabled = homeSessionActionPending;
      checkbox.setAttribute('aria-label', `选择会话 ${displayTitle}`);
      const applySelection = (nextChecked: boolean) => {
        if (nextChecked) selectedHomeSessions.set(rowKey, entry);
        else selectedHomeSessions.delete(rowKey);
        syncHomeSelectionControls();
      };
      checkbox.addEventListener('change', () => {
        applySelection(checkbox.checked);
      });
      selectCell.addEventListener('click', (event) => {
        if (event?.target === checkbox || checkbox.disabled) return;
        checkbox.checked = !checkbox.checked;
        applySelection(checkbox.checked);
      });
      selectCell.append(checkbox);
      const link = node('a', displayTitle, 'session-link');
      link.href = `/?session=${encodeURIComponent(id)}${source ? `&source=${encodeURIComponent(source.id)}` : ''}`;
      link.title = id;
      const title = node('td', undefined, 'session-title-col');
      title.append(link);
      const fallbackCwd =
        typeof source?.cwd === 'string' && source.cwd.trim() ? source.cwd.trim() : null;
      if (fallbackCwd) {
        const badge = node('small', compactWorkspacePath(fallbackCwd), 'session-workspace-badge');
        badge.title = `工作目录：${fallbackCwd}`;
        title.append(badge);
      }
      markNoHistorySession(title, {
        source,
        piCapture: items[0]?.piCapture,
        requests: items.length,
      });
      if (source && isolated.includes(source))
        title.append(node('small', ' · 来源冲突（归属不确定）', 'session-coverage'));
      else if (!source && isolated.some((item) => item.sessionId === id))
        title.append(node('small', ' · 实际请求归属不确定', 'session-coverage'));
      markPiCapture(title, items[0]?.piCapture);
      const totals = items.flatMap((item) => {
        const { input, output } = cacheStats(item.usage);
        return input === undefined || output === undefined ? [] : [input + output];
      });
      const sum = totals.reduce((total, value) => total + value, 0);
      const historyTotal =
        typeof source?.totalTokens === 'number' && source.totalTokens > 0
          ? source.totalTokens
          : undefined;
      const tokenCell = node(
        'td',
        totals.length
          ? formatTokens(sum)
          : historyTotal !== undefined
            ? formatTokens(historyTotal)
            : '未知',
        'session-num-col',
      );
      tokenCell.title = totals.length
        ? `输入与输出之和；${totals.length}/${items.length} 次请求有完整用量，历史上下文重复计入。`
        : historyTotal === undefined
          ? '没有可用的用量数据。'
          : 'pi 历史消息自报的用量之和：输入、输出、缓存读取与缓存写入，历史上下文重复计入。';
      if (!totals.length && historyTotal !== undefined)
        tokenCell.append(node('small', 'pi 历史', 'session-coverage session-subline'));
      else if (totals.length && totals.length < items.length)
        tokenCell.append(
          node('small', `（${totals.length}/${items.length}）`, 'session-coverage session-subline'),
        );
      const requestCell = node('td', String(items.length), 'session-num-col');
      const interrupted = items.filter(
        (item) =>
          item.state === 'interrupted' ||
          item.state === 'error' ||
          (item.state === undefined && !item.complete),
      ).length;
      if (interrupted)
        requestCell.append(
          node('small', `${interrupted} 条残缺`, 'session-coverage session-subline'),
        );
      if (typeof source?.replies === 'number' && source.replies > 0)
        requestCell.append(
          node('small', `pi ${source.replies} 条回复`, 'session-coverage session-subline'),
        );
      const amounts = items.flatMap((item) => {
        const amount = item.cost?.amount;
        return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 ? [amount] : [];
      });
      const cost = source
        ? source.sessionCosts
        : piSourcesAvailable
          ? {
              amount: amounts.reduce((sum, value) => sum + value, 0),
              covered: amounts.length,
              count: items.length,
            }
          : undefined;
      const costCell = node(
        'td',
        cost?.covered
          ? cost.amount > 0 && cost.amount < 0.0001
            ? '<$0.0001'
            : `$${cost.amount.toFixed(4)}`
          : '未知',
        'session-num-col',
      );
      if (cost?.covered && cost.covered < cost.count)
        costCell.append(
          node('small', `（${cost.covered}/${cost.count}）`, 'session-coverage session-subline'),
        );
      costCell.title = cost
        ? `${cost.covered}/${cost.count} 条记录有费用；按官方价格估算。`
        : '费用数据暂不可用。';
      const fallbackModel = recentModel(items, source);
      const modelCell = node('td', fallbackModel ?? '—', 'session-model-col');
      if (fallbackModel) modelCell.title = fallbackModel;
      const time = updatedAt(rowData);
      const timeCell = node('td', '—', 'session-time-col');
      if (time) {
        timeCell.dataset.updatedAt = time.value;
        const date = new Date(time.time);
        if (Number.isFinite(date.getTime())) timeCell.title = date.toLocaleString();
      }
      row.append(selectCell, title, requestCell, tokenCell, costCell, modelCell, timeCell);
      list.append(row);
    }
    syncHomeSelectionControls();
    refreshSessionTimes();
    if (!rows.length) {
      const row = node('tr');
      const cell = node(
        'td',
        '暂无会话。使用 Context Loom 扩展运行 pi，响应结束后会自动显示。',
        'empty',
      );
      cell.setAttribute('colspan', '7');
      row.append(cell);
      list.append(row);
    }
    renderSessionPagination();
    return;
  }
  const items = currentRecords();
  applySessionTitle(items);
  if (mode === 'pi-current') {
    renderChart();
    return;
  }
  if (waitingForLatest && items[0]) void select(items[0].id, false, false);
  renderChart();
  if (!historyViewLeaf && !items.some((record) => record.id === selected)) {
    if (items[0]) void select(items[0].id, true, true);
    else {
      sequence++;
      selected = null;
      cancelDetailRequest();
      detail = null;
      deleteButton.disabled = true;
      setMetaText('');
      // 没有代理请求时，上下文区显示 pi 历史（如果这个会话有导入来源）；两者不并排，也不伪造请求。
      const source = currentPiSource();
      if (source && !source.hidden) {
        void renderPiHistory();
      } else {
        el('token-map').replaceChildren();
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
}
const operationErrors = new Map<string, string>();
const pendingPiActions = new Set<string>();
const pendingRequestDeletes = new Set<string>();
let statusWarnings: string[] = [];
let statusConnected = false;
function renderWarnings() {
  const messages = [...operationErrors.values(), ...statusWarnings];
  const warning = el('warning');
  const nextHidden = messages.length === 0;
  const nextText = messages.join('\n');
  if (warning.hidden !== nextHidden) warning.hidden = nextHidden;
  if (warning.textContent !== nextText) warning.textContent = nextText;
  const connection = el('connection');
  // data-state 只驱动状态标签的颜色圆点，文字仍是唯一的信息来源。
  if ([...operationErrors.keys()].some((scope) => !scope.startsWith('action:'))) {
    if (connection.textContent !== '连接或读取失败') connection.textContent = '连接或读取失败';
    if (connection.dataset.state !== 'error') connection.dataset.state = 'error';
  } else if (statusConnected) {
    if (connection.textContent !== '本地已连接 · 每 2 秒更新')
      connection.textContent = '本地已连接 · 每 2 秒更新';
    if (connection.dataset.state !== 'ok') connection.dataset.state = 'ok';
  }
}
function clearOperationError(scope: string) {
  if (operationErrors.delete(scope)) renderWarnings();
}
function showError(error: unknown, scope: string, action?: string) {
  const message =
    action && error instanceof ApiResponseError
      ? `${action}失败（${error.status}）`
      : isTimeout(error)
        ? '读取超时，可稍后重试。'
        : error instanceof Error
          ? error.message
          : String(error);
  operationErrors.delete(scope);
  operationErrors.set(
    scope,
    action && !(error instanceof ApiResponseError) ? `${action}失败：${message}` : message,
  );
  while (operationErrors.size > 32) {
    const oldest = operationErrors.keys().next().value;
    if (oldest === undefined) break;
    operationErrors.delete(oldest);
  }
  renderWarnings();
}
async function refresh() {
  const seq = ++listSequence;
  try {
    if (sessionId === null) {
      if (!homePageReady) renderList();
      const requestQuery = sessionQuery;
      const requestView = homeView;
      const requestWorkspace = sessionWorkspace;
      const requestModel = sessionModelFilter;
      const requestProvider = sessionProviderFilter;
      const queryParam = requestQuery ? `&q=${encodeURIComponent(requestQuery)}` : '';
      const viewParam = requestView === 'trash' ? '&view=trash' : '';
      const cwdParam = requestWorkspace ? `&cwd=${encodeURIComponent(requestWorkspace)}` : '';
      const modelParam = requestModel ? `&model=${encodeURIComponent(requestModel)}` : '';
      const providerParam = requestProvider
        ? `&provider=${encodeURIComponent(requestProvider)}`
        : '';
      const page = await api<{
        total: number;
        trashTotal?: number;
        selectableTotal?: number;
        selectablePiTotal?: number;
        selectableLoomTotal?: number;
        workspaces?: HomeWorkspaceSummary[];
        sources: PiSource[];
        records: Summary[];
        hidden: PiSource[];
        order?: { sessionId: string; sourceId: string | null }[];
        format?: string;
        rows?: HomeSessionRow[];
        stale?: boolean;
        pending?: number;
      }>(
        `/api/home/sessions?page=${sessionPage}&limit=${sessionsPerPage}&sort=${sessionSort}&dir=${sessionDir}&format=summary${queryParam}${viewParam}${cwdParam}${modelParam}${providerParam}`,
      );
      if (seq !== listSequence) return;
      if (page.format === 'summary' && Array.isArray(page.rows)) {
        clearOperationError('list');
        homePageReady = true;
        const rawTrashTotal =
          typeof page.trashTotal === 'number'
            ? page.trashTotal
            : requestView === 'trash'
              ? page.total
              : 0;
        const rawSelectable =
          typeof page.selectableTotal === 'number'
            ? page.selectableTotal
            : requestView === 'trash'
              ? page.total
              : Math.max(0, page.total - page.rows.filter((row) => row.loomDeleted).length);
        const rawSelectablePi =
          typeof page.selectablePiTotal === 'number' ? page.selectablePiTotal : null;
        const rawSelectableLoom =
          typeof page.selectableLoomTotal === 'number'
            ? page.selectableLoomTotal
            : rawSelectablePi !== null
              ? Math.max(0, rawSelectable - rawSelectablePi)
              : null;
        const nextWorkspaces = Array.isArray(page.workspaces) ? page.workspaces : [];
        const effective = applyPendingHomeDeletes(
          page.rows,
          page.total,
          rawTrashTotal,
          rawSelectable,
          rawSelectablePi,
          rawSelectableLoom,
          requestQuery,
          requestWorkspace,
          requestView,
          requestModel,
          requestProvider,
        );
        const changed =
          JSON.stringify([
            homeRows,
            homeSessionTotal,
            homeTrashTotal,
            homeSelectableTotal,
            homeSelectablePiTotal,
            homeSelectableLoomTotal,
            homeWorkspaces,
            homeRowsStale,
            homeRowsPending,
            homeHiddenSources,
            homeRenderedQuery,
            homeRenderedView,
            homeRenderedWorkspace,
            homeRenderedModel,
            homeRenderedProvider,
          ]) !==
          JSON.stringify([
            effective.rows,
            effective.total,
            effective.trashTotal,
            effective.selectableTotal,
            effective.selectablePiTotal,
            effective.selectableLoomTotal,
            nextWorkspaces,
            page.stale,
            page.pending,
            page.hidden ?? [],
            requestQuery,
            requestView,
            requestWorkspace,
            requestModel,
            requestProvider,
          ]);
        homeRows = effective.rows;
        homeSessionTotal = effective.total;
        homeTrashTotal = effective.trashTotal;
        homeSelectableTotal = effective.selectableTotal;
        homeSelectablePiTotal = effective.selectablePiTotal;
        homeSelectableLoomTotal = effective.selectableLoomTotal;
        homeWorkspaces = nextWorkspaces;
        homeRowsStale = page.stale ?? false;
        homeRowsPending = page.pending ?? 0;
        homeHiddenSources = page.hidden ?? [];
        homeRenderedQuery = requestQuery;
        homeRenderedView = requestView;
        homeRenderedWorkspace = requestWorkspace;
        homeRenderedModel = requestModel;
        homeRenderedProvider = requestProvider;
        piSources = effective.rows.flatMap((row) => (row.source ? [row.source] : []));
        piSourcesAvailable = true;
        if (sessionPage > Math.max(0, Math.ceil(effective.total / sessionsPerPage) - 1)) {
          sessionPage = Math.max(0, Math.ceil(effective.total / sessionsPerPage) - 1);
          void refresh();
          return;
        }
        if (changed) {
          renderList();
          renderPiSync(latestPiSyncStatus);
        }
        refreshSessionTimes();
        return;
      }
      if (
        !Array.isArray(page.sources) ||
        !Array.isArray(page.records) ||
        !Number.isSafeInteger(page.total) ||
        page.total < 0
      )
        throw new Error('Invalid session page');
      clearOperationError('list');
      homePageReady = true;
      const nextOrder = Array.isArray(page.order)
        ? page.order.flatMap((item) =>
            item && typeof item.sessionId === 'string'
              ? [
                  {
                    sessionId: item.sessionId,
                    sourceId: typeof item.sourceId === 'string' ? item.sourceId : null,
                  },
                ]
              : [],
          )
        : [];
      const totalChanged = homeSessionTotal !== page.total || !piSourcesAvailable;
      homeSessionTotal = page.total;
      const lastPage = Math.max(0, Math.ceil(homeSessionTotal / sessionsPerPage) - 1);
      if (sessionPage > lastPage) {
        sessionPage = lastPage;
        void refresh();
        return;
      }
      const contentChanged =
        totalChanged ||
        JSON.stringify([piSources, records, homeHiddenSources]) !==
          JSON.stringify([page.sources, page.records, page.hidden ?? []]);
      const orderChanged = JSON.stringify(homeSessionOrder) !== JSON.stringify(nextOrder);
      homeSessionOrder = nextOrder;
      piSources = page.sources;
      homeHiddenSources = page.hidden ?? [];
      if (contentChanged) renderPiSync(latestPiSyncStatus);
      piSourcesAvailable = true;
      piListKey = JSON.stringify(piSources);
      records = page.records;
      if (contentChanged || orderChanged) renderList();
      refreshSessionTimes();
      return;
    }
    const response = await api<
      | Summary[]
      | {
          records: Summary[];
          revision: string;
          limited: boolean;
          unchanged: boolean;
          firstUser?: string | null;
        }
    >(
      `/api/requests?session=${encodeURIComponent(sessionId)}&view=page&limit=${sessionMetadataComplete ? 0 : 100}${sessionMetadataComplete && sessionRevision ? `&since=${encodeURIComponent(sessionRevision)}` : ''}`,
    );
    if (seq !== listSequence) return;
    clearOperationError('list');
    if (!Array.isArray(response) && response.firstUser !== undefined) {
      const titleHint = titleUserText(response.firstUser) || null;
      if (sessionTitleHint !== titleHint) {
        sessionTitleHint = titleHint;
        applySessionTitle(records);
      }
    }
    if (!Array.isArray(response) && response.unchanged) return;
    const next = Array.isArray(response) ? response : response.records;
    if (!Array.isArray(response)) {
      sessionRevision = response.revision;
      sessionMetadataComplete = !response.limited;
    } else sessionMetadataComplete = true;
    const key = JSON.stringify(next);
    if (key === listKey) {
      if (!Array.isArray(response) && response.limited)
        void loadRemainingSessionMetadata(response.revision, seq);
      return;
    }
    const previousSelected = records.find((record) => record.id === selected);
    const followingLatest =
      !selected || selected === records.find((record) => record.sessionId === sessionId)?.id;
    replaceSessionRecords(next);
    listKey = key;
    const latestId = next.find((record) => record.sessionId === sessionId)?.id;
    if (followingLatest && selected && latestId !== selected && !historyViewLeaf) selected = null;
    renderList();
    if (!Array.isArray(response) && response.limited)
      void loadRemainingSessionMetadata(response.revision, seq);
    if (
      !historyViewLeaf &&
      selected &&
      selected === previousSelected?.id &&
      JSON.stringify(previousSelected) !== JSON.stringify(next.find((item) => item.id === selected))
    )
      void select(selected, true, true);
  } catch (error) {
    if (seq === listSequence) showError(error, 'list');
  }
}
el('conversation').addEventListener('click', () => {
  const fromCurrent = mode === 'pi-current';
  cancelPiCurrent();
  mode = 'conversation';
  renderTabs();
  const latest = currentRecords()[0];
  if (latest) {
    waitingForLatest = false;
    if (!fromCurrent && !historyViewLeaf && selected === latest.id && detail?.id === selected)
      render();
    else void select(latest.id);
    return;
  }
  waitingForLatest = true;
  historyViewLeaf = 'current';
  historyJumpLeaf = undefined;
  piLeaf = undefined;
  sequence++;
  selected = null;
  detail = null;
  deleteButton.disabled = true;
  setMetaText('');
  piDetailKey = '';
  if (currentPiSource()) void renderPiHistory();
  else el('content').replaceChildren(node('p', '此会话暂无请求记录。', 'empty'));
});
el('raw').addEventListener('click', () => {
  const fromCurrent = mode === 'pi-current';
  cancelPiCurrent();
  mode = 'raw';
  waitingForLatest = false;
  renderTabs();
  if (!historyViewLeaf && selected) {
    if (!fromCurrent && detail?.id === selected) render();
    else void select(selected);
    return;
  }
  const latest = currentRecords()[0];
  if (latest) {
    void select(latest.id);
    return;
  }
  piDetailSequence++;
  setMetaText('');
  el('token-map').replaceChildren();
  el('content').replaceChildren(node('p', '此会话没有可查看的代理请求记录。', 'empty'));
});
el('pi-current').addEventListener('click', () => {
  cancelPiCurrent();
  clearOperationError('pi-detail-read');
  mode = 'pi-current';
  waitingForLatest = false;
  sequence++;
  cancelDetailRequest();
  piDetailSequence++;
  cancelPiDetails();
  piDetailKey = '';
  piCurrentKey = '';
  appendGeneration++;
  deleteButton.disabled = true;
  renderTabs();
  setMetaText('');
  el('pi-context-bar').hidden = true;
  if (piCurrentView) showPiCurrent(piCurrentView);
  else {
    el('token-map').replaceChildren(
      node('p', '正在加载 Pi 当前上下文的 Token 分布…', 'empty is-loading'),
    );
    el('content').replaceChildren(node('p', '正在读取 Pi 当前上下文…', 'empty is-loading'));
  }
  void renderPiCurrent();
});
deleteButton.addEventListener('click', async () => {
  if (!detail || detail.id !== selected || deleteButton.disabled) return;
  const id = detail.id;
  if (pendingRequestDeletes.has(id)) return;
  const errorScope = `action:delete-request:${id}`;
  if (
    !(await confirmDialog({
      title: '删除请求记录',
      message: '确定删除此请求记录？',
      details: ['其他请求快照中仍可能包含相同的历史上下文内容。'],
      confirmLabel: '删除',
      tone: 'danger',
    }))
  )
    return;
  pendingRequestDeletes.add(id);
  try {
    await api<null>(`/api/requests/${id}`, { method: 'DELETE' });
    clearOperationError(errorScope);
    showToast('请求记录已删除');
    await refresh();
  } catch (error) {
    showError(error, errorScope, '删除请求');
  } finally {
    pendingRequestDeletes.delete(id);
  }
});
document.getElementById('toolbar-prev')?.addEventListener('click', () => {
  if (toolbarPrevTarget) void select(toolbarPrevTarget);
});
document.getElementById('toolbar-next')?.addEventListener('click', () => {
  if (toolbarNextTarget) void select(toolbarNextTarget);
});
{
  const topButton = document.getElementById('back-to-top');
  if (topButton && typeof window !== 'undefined') {
    const syncTop = () => {
      topButton.hidden = window.scrollY < Math.max(560, window.innerHeight * 1.4);
    };
    window.addEventListener('scroll', syncTop, { passive: true });
    topButton.addEventListener('click', () => {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    syncTop();
  }
}
// 多主题切换：持久化到 localStorage，选「跟随系统」时随操作系统明暗模式实时响应。
{
  type ThemeChoice = 'auto' | 'pine' | 'slate' | 'paper' | 'pine-dark' | 'midnight';
  const themeLabels: Record<ThemeChoice, string> = {
    auto: '跟随系统',
    pine: '松林 · 浅色',
    slate: '雾蓝 · 浅色',
    paper: '暖纸 · 浅色',
    'pine-dark': '松墨 · 深色',
    midnight: '午夜 · 深色',
  };
  const isThemeChoice = (v: unknown): v is ThemeChoice =>
    typeof v === 'string' && Object.hasOwn(themeLabels, v);
  const media =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null;
  const readStoredTheme = (): ThemeChoice => {
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('loom-theme') : null;
      return isThemeChoice(saved) ? saved : 'auto';
    } catch {
      return 'auto';
    }
  };
  let currentChoice: ThemeChoice = readStoredTheme();
  const applyThemeChoice = (choice: ThemeChoice) => {
    currentChoice = choice;
    const root = (document as { documentElement?: HTMLElement }).documentElement;
    if (root) {
      const dark =
        choice === 'pine-dark' ||
        choice === 'midnight' ||
        (choice === 'auto' && Boolean(media?.matches));
      root.dataset.theme = choice === 'auto' ? (dark ? 'pine-dark' : 'pine') : choice;
      root.dataset.colorMode = dark ? 'dark' : 'light';
    }
    const picker = document.getElementById('theme-select') as HTMLSelectElement | null;
    if (picker && picker.value !== choice) picker.value = choice;
  };
  applyThemeChoice(currentChoice);
  const picker = document.getElementById('theme-select') as HTMLSelectElement | null;
  picker?.addEventListener('change', () => {
    const next = isThemeChoice(picker.value) ? picker.value : 'auto';
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('loom-theme', next);
    } catch {
      // 私密模式等环境可能禁止写入 localStorage，仅当前页生效即可。
    }
    applyThemeChoice(next);
    showToast(`已切换主题：${themeLabels[next]}`);
  });
  media?.addEventListener?.('change', () => {
    if (currentChoice === 'auto') applyThemeChoice('auto');
  });
}
let refreshPending = false;
let historyRefreshPending = false;
let statusPending = false;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
// 同一时刻只有一个定时器：后台标签页触发的旧定时器不会和恢复可见后的刷新叠加成两个循环。
function schedulePoll() {
  if (pollTimer !== undefined) return;
  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    poll();
  }, 2000);
}
function poll() {
  // 页面不可见时停止轮询；回到页面由 visibilitychange 立即补一次刷新。
  if (pageSuspended || document.visibilityState === 'hidden') return;
  schedulePoll();
  if (mode === 'pi-current') void renderPiCurrent();
  if (!refreshPending && remainingMetadataPending !== listSequence) {
    refreshPending = true;
    void refresh().finally(() => {
      refreshPending = false;
    });
  }
  if (!statusPending) {
    statusPending = true;
    void api<{
      warnings?: string[];
      warningsOmitted?: number;
      diagnostics?: { path: string };
      storage?: {
        pending: number;
        pendingBytes: number;
        error: string | null;
        missing: number;
        // 旧服务的 /api/status 没有这些分类计数，缺失时按 0 处理而不是假装没有积压。
        failed?: number;
        timedOut?: number;
        rejectedFull?: number;
        retrying?: number;
        maintenance?: { walBytes: number; checkpoint: { busy: boolean }; sampledAt: string } | null;
        maintenanceError?: string | null;
      };
    }>('/api/status')
      .then((status) => {
        statusConnected = true;
        const messages = [...(status.warnings ?? [])];
        const storage = status.storage;
        if (storage?.pending)
          messages.push(`待写入：${storage.pending} 条，${storage.pendingBytes} 字节`);
        if (storage?.retrying) messages.push(`正在重试写入：${storage.retrying} 条`);
        if (storage?.timedOut) messages.push(`写入超时放弃：${storage.timedOut} 条`);
        if (storage?.failed) messages.push(`写入失败：${storage.failed} 条`);
        if (storage?.rejectedFull) messages.push(`队列已满未写入：${storage.rejectedFull} 条`);
        if (storage?.maintenance?.checkpoint.busy)
          messages.push(`历史读取尚未结束，日志暂未回收：${storage.maintenance.walBytes} 字节`);
        if (storage?.maintenanceError) messages.push(`日志维护失败：${storage.maintenanceError}`);
        if (storage?.error) messages.push(`存储失败：${storage.error}`);
        if (storage?.missing) messages.push(`记录可能缺失：${storage.missing} 条`);
        if (status.warningsOmitted)
          messages.push(`当前窗口省略 ${status.warningsOmitted} 次较早的警告。`);
        if (status.diagnostics?.path && (storage?.missing || status.warningsOmitted))
          messages.push(`在终端运行 loom logs 查看诊断。保存日志位于 ${status.diagnostics.path}。`);
        statusWarnings = messages;
        clearOperationError('status');
        renderWarnings();
      })
      .catch((error) => showError(error, 'status'))
      .finally(() => {
        statusPending = false;
      });
  }
  if (!historyRefreshPending) {
    historyRefreshPending = true;
    void refreshPi().finally(() => {
      historyRefreshPending = false;
    });
  }
}
if (typeof document.addEventListener === 'function') {
  document.addEventListener('keydown', (event) => {
    const jump = contextJumpHistory;
    if (
      jump?.generation !== appendGeneration ||
      event.defaultPrevented ||
      event.key !== jump.key ||
      !event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    event.preventDefault();
    contextJumpHistory = {
      left: window.scrollX,
      top: window.scrollY,
      generation: jump.generation,
      key: jump.key === 'ArrowLeft' ? 'ArrowRight' : 'ArrowLeft',
    };
    window.scrollTo({ left: jump.left, top: jump.top, behavior: 'instant' });
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      cancelPiCurrent();
      if (pollTimer !== undefined) clearTimeout(pollTimer);
      pollTimer = undefined;
    } else {
      if (sessionId !== null && (mode === 'pi-current' || !piCurrentView)) void renderPiCurrent();
      poll();
    }
  });
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', () => {
    pageSuspended = true;
    cancelPiCurrent();
    if (pollTimer !== undefined) clearTimeout(pollTimer);
    pollTimer = undefined;
  });
  window.addEventListener('pageshow', () => {
    if (!pageSuspended) return;
    pageSuspended = false;
    void renderPiCurrent();
    poll();
  });
}
void renderPiCurrent();
poll();
