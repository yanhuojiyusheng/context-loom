import { chartEnv, initChartListeners, migrateLegacyUsage, renderChart } from './charts.js';
import {
  appendState,
  buildContextDiff,
  dump,
  preserveContentViews,
  renderComparison,
  revealGroups,
} from './content-render.js';
import {
  ApiResponseError,
  api,
  confirmDialog,
  copyTextToClipboard,
  el,
  initBackToTop,
  initConfirmModal,
  initThemePicker,
  isAbort,
  isTimeout,
  newAbortController,
  node,
  readDeadline,
  removeClass,
  scheduleUiReset,
  setMetaPills,
  setMetaText,
  showToast,
} from './dom.js';
import {
  buildAppliedEditBanner,
  clearEditSelection,
  editorEnv,
  loadSessionEditState,
} from './editor.js';
import {
  cacheStats,
  contextTitleCandidates,
  estimatedContextTokens,
  formatBytes,
  formatTokenChange,
  formatTokens,
  object,
  piCaptureLabel,
  profileOf,
  titleUnmarkedText,
  titleUserText,
  tokenLabel,
  tokenOrUnknown,
} from './format.js';
import {
  homeEnv,
  homeState,
  initHomeControls,
  invalidateHomeSnapshot,
  refreshHomeCosts,
  refreshHomeSessions,
  refreshSessionTimes,
  renderHomeList,
  renderHomeOverview,
  syncHomeModelFilter,
} from './home.js';
import {
  clearDiffJumpFocus,
  contextEnv,
  contextJumpState,
  jumpToTokenPath,
  piOriginalRequestBlock,
  renderContext,
  requestMeta,
  scrollToContextTarget,
  tokenState,
} from './messages.js';
import {
  cancelPiCurrent,
  cancelPiDetails,
  currentPiSource,
  getPiDetail,
  markNoHistorySession,
  pendingPiDetails,
  piDetailCache,
  piEnv,
  piState,
  redrawPiCurrentForEdit,
  refreshPi,
  renderPiBar,
  renderPiCurrent,
  renderPiHistory,
  showPiCurrent,
} from './pi-views.js';
import { closeSettingsPage, isSettingsOpen, openSettingsPage, settingsEnv } from './settings.js';
import { buildTokenMap } from './token-map.js';
import type {
  Detail,
  MetaTone,
  PiSource,
  RequestComparison,
  RequestComparisonState,
  Summary,
} from './types.js';

// 保留顶层绑定并重新导出，供测试沙箱直接读取缓存和请求状态。
export { getPiDetail, pendingPiDetails, piDetailCache };

let sessionRevision: string | undefined;
let sessionMetadataComplete = false;
const sessionId = new URLSearchParams(location.search).get('session');
const sourceId = new URLSearchParams(location.search).get('source');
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
    const currentTitles = contextTitleCandidates(piState.currentSnapshot?.messages);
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
let mode = 'conversation';
let pageSuspended = false;
contextEnv.getMode = () => mode;
contextEnv.ensureConversationMode = () => {
  if (mode === 'raw') {
    mode = 'conversation';
    render();
  }
};
contextEnv.getCompactImageContext = () => ({
  sessionId,
  snapshotId: piState.currentSnapshotId,
  version: piState.currentVersion,
  instance: piState.currentInstance,
});
piEnv.getSessionId = () => sessionId;
piEnv.getSourceId = () => sourceId;
piEnv.getMode = () => mode;
piEnv.isPageSuspended = () => pageSuspended;
piEnv.getRecords = () => records;
piEnv.getCurrentRecords = () => currentRecords();
piEnv.getDetail = () => detail;
piEnv.getHomeHiddenSources = () => homeState.hiddenSources;
piEnv.getHomeCostSnapshotKey = () => JSON.stringify([homeState.costTotals, homeState.costError]);
piEnv.onApplySessionTitle = () => applySessionTitle(records);
piEnv.onRenderTabs = () => renderTabs();
piEnv.onRenderChart = () => renderChart();
piEnv.onRenderList = () => renderList();
piEnv.onRenderHomeOverview = () => renderHomeOverview();
piEnv.onRefreshHomeCosts = () => refreshHomeCosts();
piEnv.onRefreshSessionTimes = () => refreshSessionTimes();
piEnv.onRefresh = () => refresh();
piEnv.onSelectRequest = (id) => {
  void select(id);
};
piEnv.onSwitchToHistory = () => {
  mode = 'conversation';
  renderTabs();
  waitingForLatest = false;
  piState.historyViewLeaf = 'current';
  piState.historyJumpLeaf = undefined;
  sequence++;
  selected = null;
  cancelDetailRequest();
  detail = null;
  deleteButton.disabled = true;
  setMetaText('');
  piState.detailKey = '';
  renderPiBar();
  void renderPiHistory();
};
piEnv.onInvalidateHomeSnapshot = () => invalidateHomeSnapshot();
piEnv.onRenderTokenMap = (request, input, origins) => renderTokenMap(request, input, origins);
piEnv.onClearOperationError = (scope) => clearOperationError(scope);
piEnv.onShowError = (error, scope, action) => showError(error, scope, action);
piEnv.onStopWaitingForLatest = () => {
  waitingForLatest = false;
};
homeEnv.getSessionId = () => sessionId;
homeEnv.getRecords = () => records;
homeEnv.setRecords = (next) => {
  records = next;
};
homeEnv.getSessionTitle = (items, id, source) => sessionTitle(items, id, source);
homeEnv.onRefresh = () => refresh();
homeEnv.onClearOperationError = (scope) => clearOperationError(scope);
homeEnv.onShowError = (error, scope, action) => showError(error, scope, action);
let sequence = 0;
let detailAbort: AbortController | undefined;

function cancelDetailRequest() {
  detailAbort?.abort();
  detailAbort = undefined;
}
let listKey = '';
let listSequence = 0;
initHomeControls();
initConfirmModal();

function renderTokenMap(
  request: Record<string, unknown>,
  input?: number,
  origins?: Readonly<Record<number, unknown>>,
): HTMLElement {
  return buildTokenMap(
    request,
    {
      tokenUnits: tokenState.units,
      tokenImageUnits: tokenState.imageUnits,
      tokenUnknownImages: tokenState.unknownImages,
      tokenUnknownReasoning: tokenState.unknownReasoning,
      tokenProfile: tokenState.profile,
      tokenReady: tokenState.ready,
      onJumpToPath: (path) => {
        void jumpToTokenPath(path);
      },
    },
    input,
    origins,
  );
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
  if (mode !== 'pi-current') {
    clearEditSelection();
    const sessionPage = document.getElementById('session-page');
    if (sessionPage) removeClass(sessionPage, 'is-context-editing');
  }
  syncToolbarNav();
}
let requestComparison: RequestComparisonState | undefined;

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

function render() {
  if (mode === 'pi-current' || !detail) return;
  clearDiffJumpFocus();
  // 分块 token 由服务端估算并随响应下发；页面只负责按路径取值和换算。
  const estimate = detail.tokens;
  const reconstructed = detail.source === 'pi-history';
  const offline = detail.source === 'pi-offline';
  const missingForwarded = detail.forwardedRequest == null;
  const request = object(missingForwarded ? detail.request : detail.forwardedRequest) ?? {};
  tokenState.droppedThinking = detail.piThinking ?? {};
  tokenState.backfilledTokens = estimate?.backfilled ?? {};
  tokenState.inferredUserTokens = !piState.historyViewLeaf ? detail.inferredUserTokens : undefined;
  tokenState.units = estimate?.units ?? {};
  tokenState.imageUnits = estimate?.imageUnits ?? {};
  tokenState.unknownImages = estimate?.unknownImages ?? [];
  tokenState.unknownReasoning = estimate?.unknownReasoning ?? [];
  tokenState.legacy = typeof estimate?.scale === 'number';
  tokenState.profile = profileOf(estimate?.scale);
  tokenState.ready =
    Object.keys(tokenState.units).length > 0 ||
    Object.keys(tokenState.imageUnits).length > 0 ||
    Object.keys(tokenState.backfilledTokens).length > 0;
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
  piState.detailKey = '';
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
  tokenState.base = input;
  tokenState.baseMeasured = input !== undefined;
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
    const images = Object.values(tokenState.imageUnits).reduce((sum, count) => sum + count, 0);
    const total = estimatedContextTokens(estimate);
    contextTotal =
      tokenState.unknownImages.length || tokenState.unknownReasoning.length ? undefined : total;
    // 请求还在进行（没有 usage）时占比按分块估算合计算，避免整片空白；
    // 已经结束但缺 usage 的记录仍不显示占比，避免把估算值当成实测口径。
    if (input === undefined && state === 'in_progress') tokenState.base = contextTotal;
    const hidden = tokenState.profile.hidden ?? 0;
    const parts = [
      `分块估算合计 ${tokenLabel(total)}${tokenState.unknownImages.length || tokenState.unknownReasoning.length ? '（仅含已知部分，不含未知图片或推理状态）' : ''}`,
    ];
    if (images) parts.push('图片按 GPT-5.4 规则参考估算');
    if (hidden > 0) parts.push(`基线估算值 ≈${formatTokens(hidden)} token`);
    if (input !== undefined) {
      const diff = input - total - hidden;
      parts.push(
        `实测输入 ${formatTokens(input)} token`,
        `${tokenState.unknownReasoning.length ? '未归因差额' : '残差'} ${formatTokenChange(diff)} token`,
      );
    }
    stats.append(node('p', parts.join(' · '), 'usage-summary'));
    helpNotes.push(
      node(
        'p',
        `上游实际后端：${estimate.backend ?? '未知（响应里没有模型名）'}${estimate.backend && request.model ? `（请求里写的是 ${request.model}）` : ''} · 换算 = 本地分词器计数 × 该后端口径（消息 × ${tokenState.profile.messages}、工具定义 × ${tokenState.profile.tools}）${hidden > 0 ? ` + 基线估算值 ${formatTokens(hidden)}` : ''}；系数与基线估算值都是本机实测标定，换上游或换版本要重新量，所以分块值只是估算，总量以 usage 为准。`,
        'muted',
      ),
    );
    const calibrationNote = node(
      'p',
      tokenState.legacy
        ? 'Loom 服务还在用旧的估算口径（只返回一个系数，没有基线估算值与工具口径），重启服务后才会显示按后端实测标定的数值。'
        : tokenState.profile.hidden === null
          ? '这个后端还没标定：本机只量过 gpt-6.1-terra、deepseek-flash、deepseek-v4.1-flash、glm-5.3-flash。未标定的后端按 1:1 估算，残差里既有它自己的基线估算值，也有不同的分词口径。'
          : tokenState.profile.hidden > 0
            ? `基线估算来自极小请求：只含一句「hi」时 ${estimate.backend} 报告 ${formatTokens(tokenState.profile.hidden + 1)} 个输入 token。差额的具体来源、位置及缓存作用尚未确定。`
            : '这个后端的基线估算值为零；具体分词和模板开销仍取决于上游。',
      tokenState.legacy ? 'usage-warning' : 'muted',
    );
    // 旧口径服务提醒属于异常提示，始终可见；其余口径说明收入折叠区。
    if (tokenState.legacy) stats.append(calibrationNote);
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
  const appliedBanner = buildAppliedEditBanner(detail.id, detail.forwardedSame, detail.contextEdit);
  if (appliedBanner) content.append(appliedBanner);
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
function replaceSessionRecords(next: Summary[]) {
  migrateLegacyUsage(records, next);
  records = next;
}
chartEnv.getHomeCostState = () => ({
  totals: homeState.costTotals,
  error: homeState.costError,
  stale: homeState.costStale,
  generatedAt: homeState.overviewGeneratedAt,
  visibleHistoryCount: piState.sources.filter((source) => !source.hidden).length,
});
chartEnv.onSyncHomeModelFilter = syncHomeModelFilter;
chartEnv.onRenderHomeOverview = renderHomeOverview;
chartEnv.getSessionContext = () => ({
  sessionId,
  selected,
  records: currentRecords(),
  piSource: currentPiSource(),
  piChart: piState.chart,
});
chartEnv.onSelectRequest = (id, updateChart) => {
  void select(id, updateChart);
};
chartEnv.onJumpToChartPoint = (item) => {
  void jumpToChartPoint(item);
};
initChartListeners();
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
  const fromHistory = piState.historyViewLeaf !== undefined;
  piState.historyViewLeaf = undefined;
  piState.historyJumpLeaf = undefined;
  piState.detailSequence++;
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
  appendState.generation++;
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
    piState.historyViewLeaf = item.id;
    piState.historyJumpLeaf = undefined;
    version = ++sequence;
    selected = null;
    cancelDetailRequest();
    detail = null;
    deleteButton.disabled = true;
    piState.detailKey = '';
    renderPiBar();
    await renderPiHistory();
    if (piState.historyViewLeaf !== item.id) return;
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
    (item.history
      ? piState.historyViewLeaf === item.id
      : selected === item.id && detail?.id === item.id);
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
    while (!found.target && appendState.appendingGeneration === appendState.generation) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (!currentJump()) return undefined;
      found = findTarget();
    }
    return found;
  };
  let found = await findWhenReady();
  if (!found || !currentJump()) return;
  if (item.history && !found.target) {
    piState.historyJumpLeaf = item.id;
    piState.detailKey = '';
    await renderPiHistory();
    if (!currentJump() || piState.historyJumpLeaf !== item.id) return;
    found = await findWhenReady();
    if (!found || !currentJump() || piState.historyJumpLeaf !== item.id) return;
  }
  const { containers, target } = found;
  if (!target) {
    if (item.history && piState.historyJumpLeaf) {
      piState.historyJumpLeaf = undefined;
      piState.detailKey = '';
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
function currentRecords(): Summary[] {
  const matches = piState.sources.filter((source) => source.sessionId === sessionId);
  const conflict = matches.length > 1 || matches.some((source) => source.conflict);
  return sourceId &&
    (!piState.sourcesAvailable || matches.length !== 1 || conflict || matches[0]?.id !== sourceId)
    ? []
    : records.filter((record) => record.sessionId === sessionId);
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
  if (sessionId === null) {
    renderHomeList();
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
  if (!piState.historyViewLeaf && !items.some((record) => record.id === selected)) {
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
const pendingRequestDeletes = new Set<string>();
let statusServerWarnings: string[] = [];
let statusLiveWarnings: string[] = [];
let hasServerWarnings = false;
let clearingWarnings = false;
let statusEpoch = 0;
let lastWarningRenderKey = '';
let statusConnected = false;
async function clearWarnings() {
  if (clearingWarnings) return;
  const shouldClearServer = hasServerWarnings;
  if (!shouldClearServer) {
    operationErrors.clear();
    renderWarnings();
    return;
  }
  clearingWarnings = true;
  statusEpoch++;
  renderWarnings();
  try {
    await api('/api/status/warnings/clear', { method: 'POST' });
    operationErrors.clear();
    statusServerWarnings = [];
    hasServerWarnings = false;
  } catch (error) {
    showError(error, 'action:clear-warnings', '清空警告');
  } finally {
    clearingWarnings = false;
    renderWarnings();
  }
}
function renderWarnings() {
  const messages = [...operationErrors.values(), ...statusServerWarnings, ...statusLiveWarnings];
  const warning = el('warning');
  const nextHidden = messages.length === 0;
  const nextText = messages.join('\n');
  const canClear = operationErrors.size > 0 || hasServerWarnings;
  const renderKey = `${nextHidden ? '1' : '0'}:${canClear ? '1' : '0'}:${clearingWarnings ? '1' : '0'}:${nextText}`;
  if (warning.hidden !== nextHidden) warning.hidden = nextHidden;
  if (renderKey !== lastWarningRenderKey) {
    lastWarningRenderKey = renderKey;
    if (nextHidden) {
      warning.replaceChildren();
    } else {
      const body = node('div', nextText, 'warning-body');
      if (canClear) {
        const dismiss = node('button', clearingWarnings ? '清空中…' : '清空提示', 'warning-clear');
        dismiss.type = 'button';
        dismiss.disabled = clearingWarnings;
        dismiss.setAttribute('aria-label', '清空当前警告提示');
        dismiss.addEventListener('click', () => {
          void clearWarnings();
        });
        warning.replaceChildren(body, dismiss);
      } else {
        warning.replaceChildren(body);
      }
    }
  }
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
      await refreshHomeSessions(() => seq === listSequence);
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
    if (followingLatest && selected && latestId !== selected && !piState.historyViewLeaf)
      selected = null;
    renderList();
    if (!Array.isArray(response) && response.limited)
      void loadRemainingSessionMetadata(response.revision, seq);
    if (
      !piState.historyViewLeaf &&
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
    if (
      !fromCurrent &&
      !piState.historyViewLeaf &&
      selected === latest.id &&
      detail?.id === selected
    )
      render();
    else void select(latest.id);
    return;
  }
  waitingForLatest = true;
  piState.historyViewLeaf = 'current';
  piState.historyJumpLeaf = undefined;
  piState.leaf = undefined;
  sequence++;
  selected = null;
  detail = null;
  deleteButton.disabled = true;
  setMetaText('');
  piState.detailKey = '';
  const source = currentPiSource();
  if (source && !source.hidden) void renderPiHistory();
  else {
    el('token-map').replaceChildren();
    el('content').replaceChildren(node('p', '此会话暂无请求记录。', 'empty'));
  }
});
el('raw').addEventListener('click', () => {
  const fromCurrent = mode === 'pi-current';
  cancelPiCurrent();
  mode = 'raw';
  waitingForLatest = false;
  renderTabs();
  if (!piState.historyViewLeaf && selected) {
    if (!fromCurrent && detail?.id === selected) render();
    else void select(selected);
    return;
  }
  const latest = currentRecords()[0];
  if (latest) {
    void select(latest.id);
    return;
  }
  piState.detailSequence++;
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
  piState.detailSequence++;
  cancelPiDetails();
  piState.detailKey = '';
  piState.currentKey = '';
  appendState.generation++;
  deleteButton.disabled = true;
  renderTabs();
  setMetaText('');
  el('pi-context-bar').hidden = true;
  if (piState.currentView) showPiCurrent(piState.currentView);
  else {
    el('token-map').replaceChildren(
      node('p', '正在加载 Pi 当前上下文的 Token 分布…', 'empty is-loading'),
    );
    el('content').replaceChildren(node('p', '正在读取 Pi 当前上下文…', 'empty is-loading'));
  }
  void renderPiCurrent();
  if (sessionId) void loadSessionEditState(sessionId, { silent: true });
});
settingsEnv.onClose = () => {
  el('home').hidden = sessionId !== null;
  el('session-page').hidden = sessionId === null;
};
settingsEnv.onSettingsChanged = () => {
  if (sessionId && mode === 'pi-current') {
    void loadSessionEditState(sessionId, { silent: true });
  }
};
editorEnv.onRedraw = (options) => {
  redrawPiCurrentForEdit(options);
};
editorEnv.onExitToConversation = () => {
  el('conversation').click();
};
editorEnv.onBadgeUpdate = ({ enabled, activeOps, draftDirty }) => {
  const tab = document.getElementById('pi-current');
  if (!tab) return;
  if (enabled && activeOps > 0) {
    tab.textContent = draftDirty ? '编辑模式 · 已启用*' : '编辑模式 · 已启用';
  } else if (draftDirty) {
    tab.textContent = '编辑模式 · 草稿';
  } else {
    tab.textContent = '编辑模式';
  }
};
document.getElementById('settings-btn')?.addEventListener('click', () => {
  if (isSettingsOpen()) closeSettingsPage();
  else void openSettingsPage();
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
initBackToTop();
initThemePicker();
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
    const epoch = statusEpoch;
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
        if (epoch !== statusEpoch) return;
        statusConnected = true;
        const serverMessages = [...(status.warnings ?? [])];
        const liveMessages: string[] = [];
        const storage = status.storage;
        if (storage?.pending)
          liveMessages.push(`待写入：${storage.pending} 条，${storage.pendingBytes} 字节`);
        if (storage?.retrying) liveMessages.push(`正在重试写入：${storage.retrying} 条`);
        if (storage?.timedOut) liveMessages.push(`写入超时放弃：${storage.timedOut} 条`);
        if (storage?.failed) liveMessages.push(`写入失败：${storage.failed} 条`);
        if (storage?.rejectedFull) liveMessages.push(`队列已满未写入：${storage.rejectedFull} 条`);
        if (storage?.maintenance?.checkpoint.busy)
          liveMessages.push(`历史读取尚未结束，日志暂未回收：${storage.maintenance.walBytes} 字节`);
        if (storage?.maintenanceError)
          liveMessages.push(`日志维护失败：${storage.maintenanceError}`);
        if (storage?.error) liveMessages.push(`存储失败：${storage.error}`);
        if (storage?.missing) liveMessages.push(`记录可能缺失：${storage.missing} 条`);
        if (status.warningsOmitted)
          serverMessages.push(`当前窗口省略 ${status.warningsOmitted} 次较早的警告。`);
        if (status.diagnostics?.path && (storage?.missing || status.warningsOmitted)) {
          const hint = `在终端运行 loom logs 查看诊断。保存日志位于 ${status.diagnostics.path}。`;
          if (storage?.missing) liveMessages.push(hint);
          else serverMessages.push(hint);
        }
        hasServerWarnings = Boolean(status.warnings?.length || status.warningsOmitted);
        statusServerWarnings = serverMessages;
        statusLiveWarnings = liveMessages;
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
    const jump = contextJumpState.history;
    if (
      jump?.generation !== appendState.generation ||
      event.defaultPrevented ||
      event.key !== jump.key ||
      !event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    )
      return;
    event.preventDefault();
    contextJumpState.history = {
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
      if (sessionId !== null && (mode === 'pi-current' || !piState.currentView))
        void renderPiCurrent();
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
