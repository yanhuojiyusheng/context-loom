import { agentDisplayLabel } from './agent-icon.js';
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
  activeHomeAgent,
  activeHomeAgentLabel,
  activeHomeWorkspace,
  activeHomeWorkspaceLabel,
  homeEnv,
  homeState,
  homeVisibleHistoryCount,
  initHomeControls,
  invalidateHomeSnapshot,
  refreshHomeCosts,
  refreshHomeSessions,
  refreshSessionTimes,
  renderHomeList,
  renderHomeOverview,
  scopedHomeCostState,
  syncHomeModelFilter,
} from './home.js';
import {
  applyStaticI18n,
  displayModel,
  getLang,
  initLangToggle,
  locale,
  onLangChange,
  t,
} from './i18n.js';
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
  renderPiSync,
  showPiCurrent,
  updatePiSyncError,
} from './pi-views.js';
import {
  downloadTextFile,
  exportFilename,
  formatRequestExport,
  type RequestExportFormat,
} from './request-export.js';
import {
  closeSettingsPage,
  isSettingsOpen,
  openSettingsPage,
  rerenderSettingsPage,
  settingsEnv,
} from './settings.js';
import { buildTokenMap } from './token-map.js';
import type {
  AgentSessionUsageSummary,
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
let sessionAgentUsage: AgentSessionUsageSummary | null = null;
let sessionAgentUsageKey = '';
let sessionCwd: string | null = null;
const sessionId = new URLSearchParams(location.search).get('session');
const sourceId = new URLSearchParams(location.search).get('source');
let waitingForLatest = false;
el('home').hidden = sessionId !== null;
el('session-page').hidden = sessionId === null;
if (sessionId !== null) {
  const initialTitle = sessionId || t('未指定会话', 'Untitled Session');
  el('session-title').textContent = initialTitle;
  document.title = `${initialTitle} · Context Loom`;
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
  const auditTitle = audit
    ? t(`审核：${audit.objective || audit.goalId}`, `Audit: ${audit.objective || audit.goalId}`)
    : '';
  const title =
    (named && !agent ? titleUnmarkedText(named) : '') ||
    auditTitle ||
    (agent ? first?.replace(/^Task:\s*/iu, '').split(/\r?\n/u)[0] : first) ||
    id ||
    t('未指定会话', 'Untitled Session');
  // 首条消息可能很长，标题只留一行；完整内容在会话页里。
  const short =
    Array.from(title).length > 60 ? `${Array.from(title).slice(0, 60).join('')}…` : title;
  return agent ? t(`[子 agent · ${agent}] ${short}`, `[Subagent · ${agent}] ${short}`) : short;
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
    const code = node('span', t(`（${id}）`, ` (${id})`), 'session-code');
    code.title = t('点击复制会话 ID', 'Click to copy Session ID');
    code.tabIndex = 0;
    code.setAttribute('role', 'button');
    code.setAttribute('aria-label', t(`复制会话 ID ${id}`, `Copy Session ID ${id}`));
    let copyEpoch = 0;
    const copy = () => {
      void copyTextToClipboard(id).then((ok) => {
        if (!ok) return;
        const epoch = ++copyEpoch;
        code.dataset.copied = 'true';
        showToast(t('已复制会话 ID', 'Session ID copied'));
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
  syncExportControl();
  setMetaText('');
  piState.detailKey = '';
  renderPiBar();
  renderChart();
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
function closeExportMenu() {
  const menu = document.getElementById('export-menu');
  const trigger = document.getElementById('export-request');
  if (menu) menu.hidden = true;
  trigger?.setAttribute('aria-expanded', 'false');
}

function syncExportControl() {
  const wrap = document.getElementById('export-menu-wrap');
  const trigger = document.getElementById('export-request') as HTMLButtonElement | null;
  const hidden = mode === 'pi-current';
  if (wrap) wrap.hidden = hidden;
  const disabled = hidden || !detail || detail.id !== selected;
  if (trigger) trigger.disabled = disabled;
  if (disabled) closeExportMenu();
}

function renderTabs() {
  el('conversation').setAttribute('aria-pressed', String(mode === 'conversation'));
  el('raw').setAttribute('aria-pressed', String(mode === 'raw'));
  el('pi-current').setAttribute('aria-pressed', String(mode === 'pi-current'));
  deleteButton.hidden = mode === 'pi-current';
  syncExportControl();
  if (mode !== 'pi-current') {
    clearEditSelection();
    const sessionPage = document.getElementById('session-page');
    if (sessionPage) removeClass(sessionPage, 'is-context-editing');
  }
  syncToolbarNav();
}
let requestComparison: RequestComparisonState | undefined;
let requestComparisonSummary: HTMLElement | undefined;

async function loadRequestComparison(entry: RequestComparisonState, force = false): Promise<void> {
  if (entry.state === 'loading') return;
  if (entry.state === 'loaded' && !force) return;
  entry.abort?.abort();
  const controller = newAbortController();
  entry.abort = controller;
  entry.state = 'loading';
  entry.body.replaceChildren(node('p', t('正在读取请求差异…', 'Loading request diff…'), 'muted'));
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
    entry.body.replaceChildren(
      node(
        'p',
        t(
          '请求差异读取失败。收起后重新展开可重试。',
          'Failed to load request diff. Collapse and expand to retry.',
        ),
        'muted',
      ),
    );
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
  const summaryEl = node('summary', t('与上一次发送对比', 'Compare with Previous Request'));
  block.append(summaryEl, body);
  requestComparisonSummary = summaryEl;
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
  const agentReconstructed =
    typeof detail.source === 'string' &&
    detail.source.endsWith('-history') &&
    detail.source !== 'pi-history';
  const reconstructedSourceAgent =
    agentReconstructed && typeof detail.source === 'string'
      ? detail.source.slice(0, -'-history'.length)
      : '';
  const reconstructedAgentLabel = agentReconstructed
    ? agentDisplayLabel(detail.client ?? reconstructedSourceAgent)
    : '';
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
    reconstructed || agentReconstructed || offline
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
    { text: new Date(detail.createdAt).toLocaleString(locale()), tone: 'muted' },
    {
      text: displayModel(String(request.model ?? t('未知模型', 'Unknown Model'))),
      tone: 'mono',
    },
    {
      text: reconstructed
        ? t('Pi 记录还原', 'Reconstructed from Pi')
        : agentReconstructed
          ? t(
              `${reconstructedAgentLabel} 记录还原`,
              `Reconstructed from ${reconstructedAgentLabel}`,
            )
          : offline
            ? t('Pi 临时存档补录', 'Recovered from Pi Cache')
            : `HTTP ${detail.status}`,
      tone: statusTone,
    },
    ...(detail.client && detail.client !== 'pi'
      ? [{ text: agentDisplayLabel(detail.client), tone: 'accent' as const }]
      : []),
    ...(detail.purpose ? [{ text: detail.purpose, tone: 'muted' as const }] : []),
    ...(captureText ? [{ text: captureText, tone: 'accent' as const }] : []),
    {
      text: t(`分支 ${detail.branchId ?? '未提供'}`, `Branch ${detail.branchId ?? 'N/A'}`),
      tone: 'mono',
    },
  ]);
  markNoHistorySession(el('meta'), {
    client: detail.client,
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
        t(
          '这条请求由 Pi 记录按模型响应边界还原，已转换为 Loom 的统一存储格式；未记录真实的上游请求参数、实际转发内容或原始响应流。',
          'Reconstructed from Pi records along model response boundaries in Loom unified format; actual upstream parameters, forwarded payload, and raw response stream were not recorded.',
        ),
        'note',
      ),
    );
  if (offline)
    content.append(
      node(
        'p',
        t(
          '这条请求来自 Pi 插件的临时存档，服务恢复后已补录；输入和最终回复来自插件，未捕获实际转发字节和原始响应流。',
          'Recovered from the Pi extension temporary cache after service recovery; input and final reply come from the extension without captured forwarded bytes or raw response stream.',
        ),
        'note',
      ),
    );
  if (missingForwarded)
    content.append(
      node(
        'p',
        t(
          '未保存实际转发请求；以下显示收到的请求，无法确认与实际转发内容一致。',
          'Forwarded request was not saved; showing the received request instead, which may differ from what was forwarded.',
        ),
        'note note-warn',
      ),
    );
  else if (!object(detail.forwardedRequest))
    content.append(
      node(
        'p',
        t(
          '实际转发请求的格式不是对象，无法按分块显示；请查看原始请求视图。',
          'Forwarded request is not a JSON object and cannot be shown in blocks; switch to the Raw view.',
        ),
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
        t(
          '请求进行中，响应尚未完成；用量暂按已知内容估算，收到响应 usage 后自动更新本次请求。',
          'Request in progress; usage is estimated from known content and will update automatically when response usage arrives.',
        ),
        'note note-info',
      ),
    );
  else if (state === 'interrupted' || !detail.response.complete || detail.error)
    content.append(
      node(
        'p',
        t(
          `记录不完整：${detail.error ?? '响应未正常结束或无法完整解析'}。原始响应仍可查看。`,
          `Incomplete record: ${detail.error ?? 'Response did not finish normally or could not be parsed'}. Raw response is still viewable.`,
        ),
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
  const rate = cache.rate === undefined ? t('未知', 'Unknown') : `${cache.rate.toFixed(1)}%`;
  const stats = node('section', undefined, 'request-metadata');
  const usageStrip = node('div', undefined, 'usage-strip');
  const usageCell = (label: string, value: string, extraClass = '') => {
    const cell = node('div', undefined, extraClass ? `usage-cell ${extraClass}` : 'usage-cell');
    // 冒号保留在文本中供复制与读屏，卡片里仅在视觉上隐藏。
    cell.append(
      node('span', label, 'usage-label'),
      node('span', t('：', ': '), 'usage-colon'),
      node('strong', value, 'usage-value'),
    );
    return cell;
  };
  const sep = () => {
    const s = node('span', ' · ', 'usage-sep');
    s.setAttribute('aria-hidden', 'true');
    return s;
  };
  const sizeCell = usageCell(
    t('本次请求体大小', 'Request Size'),
    `${formatBytes(detail.requestBodyBytes)}${reconstructed ? t('（还原体）', ' (reconstructed)') : offline ? t('（插件存档）', ' (extension cache)') : ''}`,
    'usage-size',
  );
  sizeCell.title = t(
    `${detail.requestBodyBytes === undefined ? '字节数未知' : `${detail.requestBodyBytes.toLocaleString('en-US')} 字节`}；按保存的${reconstructed ? '还原请求' : offline ? '插件存档请求' : '转发请求'} JSON 重新序列化后的 UTF-8 字节数计算，不含 HTTP 头及原始空白；不是 token 数。`,
    `${detail.requestBodyBytes === undefined ? 'Unknown byte size' : `${detail.requestBodyBytes.toLocaleString('en-US')} bytes`}; UTF-8 byte length of the re-serialized ${reconstructed ? 'reconstructed' : offline ? 'cached' : 'forwarded'} JSON payload, excluding HTTP headers and original whitespace (not tokens).`,
  );
  usageStrip.append(
    usageCell(t('输入 token', 'Input Tokens'), tokenOrUnknown(input)),
    sep(),
    usageCell(t('输出 token', 'Output Tokens'), tokenOrUnknown(output)),
    sep(),
    usageCell(t('缓存命中 token', 'Cached Tokens'), tokenOrUnknown(cached)),
    sep(),
    usageCell(
      t('缓存命中率', 'Cache Hit Rate'),
      rate,
      cache.rate !== undefined ? 'usage-rate' : '',
    ),
    sep(),
    sizeCell,
  );
  stats.append(node('h2', t('本次请求用量', 'Request Usage')), usageStrip);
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
      t(
        `分块估算合计 ${tokenLabel(total)}${tokenState.unknownImages.length || tokenState.unknownReasoning.length ? '（仅含已知部分，不含未知图片或推理状态）' : ''}`,
        `Estimated block total ${tokenLabel(total)}${tokenState.unknownImages.length || tokenState.unknownReasoning.length ? ' (known parts only; excludes unknown images or reasoning)' : ''}`,
      ),
    ];
    if (images)
      parts.push(t('图片按 GPT-5.4 规则参考估算', 'Images estimated with GPT-5.4 heuristic'));
    if (hidden > 0)
      parts.push(
        t(
          `基线估算值 ≈${formatTokens(hidden)} token`,
          `Baseline estimate ≈${formatTokens(hidden)} tokens`,
        ),
      );
    if (input !== undefined) {
      const diff = input - total - hidden;
      parts.push(
        t(`实测输入 ${formatTokens(input)} token`, `Measured input ${formatTokens(input)} tokens`),
        t(
          `${tokenState.unknownReasoning.length ? '未归因差额' : '残差'} ${formatTokenChange(diff)} token`,
          `${tokenState.unknownReasoning.length ? 'Unattributed delta' : 'Residual'} ${formatTokenChange(diff)} tokens`,
        ),
      );
    }
    stats.append(node('p', parts.join(' · '), 'usage-summary'));
    helpNotes.push(
      node(
        'p',
        t(
          `上游实际后端：${estimate.backend ?? '未知（响应里没有模型名）'}${estimate.backend && request.model ? `（请求里写的是 ${request.model}）` : ''} · 换算 = 本地分词器计数 × 该后端口径（消息 × ${tokenState.profile.messages}、工具定义 × ${tokenState.profile.tools}）${hidden > 0 ? ` + 基线估算值 ${formatTokens(hidden)}` : ''}；系数与基线估算值都是本机实测标定，换上游或换版本要重新量，所以分块值只是估算，总量以 usage 为准。`,
          `Actual upstream backend: ${estimate.backend ?? 'Unknown (no model name in response)'}${estimate.backend && request.model ? ` (requested ${request.model})` : ''} · formula = local tokenizer × backend scale (messages × ${tokenState.profile.messages}, tools × ${tokenState.profile.tools})${hidden > 0 ? ` + baseline ${formatTokens(hidden)}` : ''}; scales and baseline are locally calibrated and may shift across upstreams or versions, so per-block counts are estimates and reported usage is authoritative.`,
        ),
        'muted',
      ),
    );
    const calibrationNote = node(
      'p',
      tokenState.legacy
        ? t(
            'Loom 服务还在用旧的估算口径（只返回一个系数，没有基线估算值与工具口径），重启服务后才会显示按后端实测标定的数值。',
            'The Loom server is still using the legacy estimation format (single scale without baseline or tool calibration). Restart the server to show calibrated per-backend values.',
          )
        : tokenState.profile.hidden === null
          ? t(
              '该模型后端尚未单独标定，当前按 1:1 本地分词估算，差额包含服务端模板与分词差异。',
              'This model backend is not individually calibrated yet; using a 1:1 local tokenizer estimate, so residuals include server template and tokenizer differences.',
            )
          : tokenState.profile.hidden > 0
            ? t(
                `基线估算来自极小请求：只含一句「hi」时 ${estimate.backend} 报告 ${formatTokens(tokenState.profile.hidden + 1)} 个输入 token。差额的具体来源、位置及缓存作用尚未确定。`,
                `Baseline estimated from a minimal request: sending just "hi" reports ${formatTokens(tokenState.profile.hidden + 1)} input tokens on ${estimate.backend}. The exact source, placement, and caching behavior of this overhead are unknown.`,
              )
            : t(
                '这个后端的基线估算值为零；具体分词和模板开销仍取决于上游。',
                'This backend has a zero baseline estimate; exact tokenization and template overhead still depend on the upstream.',
              ),
      tokenState.legacy ? 'usage-warning' : 'muted',
    );
    // 旧口径服务提醒属于异常提示，始终可见；其余口径说明收入折叠区。
    if (tokenState.legacy) stats.append(calibrationNote);
    else helpNotes.push(calibrationNote);
  }
  helpNotes.push(
    node(
      'p',
      t(
        '以接口返回的 usage 为准；命中率 = 缓存命中 token / 输入 token。接口未提供具体命中内容的位置，不能据此标记某个内容块是否命中。',
        'Reported API usage is authoritative; Cache Hit Rate = Cached Tokens / Input Tokens. The API does not disclose which exact blocks hit cache.',
      ),
      'muted',
    ),
  );
  const helpToggle = node(
    'button',
    t('估算与口径说明', 'Estimation & Methodology'),
    'inline-help-toggle',
  );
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
        dump(t('还原的请求（统一格式）', 'Reconstructed Request (Unified Format)'), detail.request),
        dump(
          t('记录中的模型输出（统一格式）', 'Recorded Assistant Output (Unified Format)'),
          detail.response.messages,
        ),
        dump(t('记录中的用量', 'Recorded Usage'), detail.response.usage),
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
      const native = node(
        'a',
        t(
          `查看收到和转发的 ${protocol} 原生 JSON`,
          `View received & forwarded native ${protocol} JSON`,
        ),
      );
      native.setAttribute('href', `/api/requests/${encodeURIComponent(detail.id)}?native=1`);
      native.setAttribute('target', '_blank');
      native.setAttribute('rel', 'noopener');
      content.append(native);
    }
    content.append(
      dump(
        detail.requestProtocol
          ? t('收到的请求（显示转换）', 'Received Request (Normalized)')
          : t('收到的原始请求', 'Received Request'),
        detail.request,
      ),
      dump(
        detail.requestProtocol
          ? t('实际转发的请求（显示转换）', 'Forwarded Request (Normalized)')
          : t('实际转发的请求', 'Forwarded Request'),
        detail.forwardedRequest,
      ),
      dump(t('模型输出（解析后）', 'Assistant Output (Parsed)'), detail.response.messages),
      dump(t('原始响应', 'Raw Response'), detail.response.raw),
      dump(t('用量', 'Usage'), detail.response.usage),
    );
    return;
  }
  content.append(
    node(
      'p',
      t(
        '按页面整理顺序显示所选请求携带的上下文：工具定义 → 系统指令 → 对话，并追加本次模型回复。上游如何组织模型输入取决于服务端。切换请求可查看此前快照；分支和裁剪后的历史不会混合拼接。',
        'Displays the selected request context in page order: Tool Definitions → System Prompt → Conversation, followed by this reply. Actual prompt assembly depends on the upstream server. Switch requests to inspect earlier snapshots; branched or trimmed history is never merged.',
      ),
      'note',
    ),
  );
  const appliedBanner = buildAppliedEditBanner(
    detail.id,
    detail.forwardedSame,
    detail.contextEdit,
    !missingForwarded,
  );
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
chartEnv.getHomeCostState = () => {
  const scoped = scopedHomeCostState();
  return {
    totals: scoped.totals,
    error: homeState.costError,
    stale: scoped.stale,
    generatedAt: scoped.generatedAt,
    visibleHistoryCount: homeVisibleHistoryCount(),
    workspace: activeHomeWorkspace(),
    workspaceLabel: activeHomeWorkspaceLabel(),
    agent: activeHomeAgent(),
    agentLabel: activeHomeAgentLabel(),
  };
};
chartEnv.onSyncHomeModelFilter = syncHomeModelFilter;
chartEnv.onRenderHomeOverview = renderHomeOverview;
chartEnv.getSessionContext = () => ({
  sessionId,
  selected,
  records: currentRecords(),
  piSource: currentPiSource(),
  piChart: piState.chart,
  agentUsage: sessionAgentUsage,
  cwd: sessionCwd,
  editing: mode === 'pi-current',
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
  if (!response.ok)
    throw new Error(t(`读取失败（${response.status}）`, `Read failed (${response.status})`));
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
    if (!current) throw new Error(t('请求正文未完整返回', 'Request payload was incomplete'));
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
  syncExportControl();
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
        syncExportControl();
      },
      () => {
        if (version === sequence && !controller?.signal.aborted)
          showError(
            t(
              '正文已加载；token 统计可能不完整，可稍后重试。',
              'Payload loaded; token stats may be incomplete—retry later.',
            ),
            'detail-metrics',
          );
      },
    );
  } catch (error) {
    // 用户已经切走（abort）时不报错，也不用旧失败覆写新选择。
    if (version === sequence && !controller?.signal.aborted) {
      showError(signal.aborted ? signal.reason : error, 'detail');
      if (detail?.id !== id) {
        setMetaText('');
        el('token-map').replaceChildren();
        el('content').replaceChildren(
          node('p', t('请求读取失败，请重试。', 'Failed to load request. Please retry.'), 'empty'),
        );
      }
    }
  } finally {
    if (detailAbort === controller) detailAbort = undefined;
  }
}
// 摘要里已有时间、模型和用量：先显示这些，完整上下文到达后再替换。
function renderPending(id: string) {
  if (requestComparison?.id !== id) {
    requestComparison = undefined;
    requestComparisonSummary = undefined;
  }
  appendState.generation++;
  el('token-map').replaceChildren(
    node(
      'p',
      t('正在加载所选请求的 Token 分布…', 'Loading token breakdown for selected request…'),
      'empty is-loading',
    ),
  );
  const summary = records.find((item) => item.id === id);
  if (summary) {
    setMetaPills([
      { text: new Date(summary.createdAt).toLocaleString(locale()), tone: 'muted' },
      {
        text: displayModel(
          summary.model ?? summary.responseModel ?? t('未知模型', 'Unknown Model'),
        ),
        tone: 'mono',
      },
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
        t(
          `输入 token：${tokenOrUnknown(stats.input)} · 输出 token：${tokenOrUnknown(stats.output)} · 缓存命中 token：${tokenOrUnknown(stats.cached)}`,
          `Input Tokens: ${tokenOrUnknown(stats.input)} · Output Tokens: ${tokenOrUnknown(stats.output)} · Cached Tokens: ${tokenOrUnknown(stats.cached)}`,
        ),
        'muted pending-usage',
      ),
    );
  parts.push(
    node(
      'p',
      summary
        ? t('正在加载完整请求上下文…', 'Loading full request context…')
        : t('正在加载所选请求…', 'Loading selected request…'),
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
    const hadSelected = selected !== null;
    selected = null;
    cancelDetailRequest();
    detail = null;
    deleteButton.disabled = true;
    piState.detailKey = '';
    renderPiBar();
    if (hadSelected) renderChart();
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
    setMetaText(
      t(
        '无法在当前上下文中定位该记录，可能已被压缩、移除或修改。',
        'Could not locate this entry in the current context; it may have been compacted, removed, or modified.',
      ),
    );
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

function preferredSessionRecord(list: Summary[]): Summary | undefined {
  return list.find((record) => !record.purpose) ?? list[0];
}

let remainingMetadataPending: number | undefined;
function applySessionListUpdate(next: Summary[], afterRender?: () => void): void {
  const key = JSON.stringify(next);
  if (key === listKey) return;
  const previousSelected = records.find((record) => record.id === selected);
  const previousLatest = preferredSessionRecord(
    records.filter((record) => record.sessionId === sessionId),
  );
  const followingLatest = !selected || selected === previousLatest?.id;
  replaceSessionRecords(next);
  listKey = key;
  const latestId = preferredSessionRecord(
    next.filter((record) => record.sessionId === sessionId),
  )?.id;
  if (followingLatest && selected && latestId !== selected && !piState.historyViewLeaf)
    selected = null;
  renderList();
  afterRender?.();
  if (
    !piState.historyViewLeaf &&
    selected &&
    selected === previousSelected?.id &&
    JSON.stringify(previousSelected) !== JSON.stringify(next.find((item) => item.id === selected))
  )
    void select(selected, true, true);
}
async function loadRemainingSessionMetadata(revision: string, seq: number) {
  if (remainingMetadataPending === seq || sessionId === null) return;
  remainingMetadataPending = seq;
  try {
    const result = await api<{
      records: Summary[];
      revision: string;
      limited: boolean;
      cwd?: string | null;
      agentUsage?: AgentSessionUsageSummary | null;
    }>(`/api/requests?session=${encodeURIComponent(sessionId)}&view=page&limit=0`);
    if (seq !== listSequence || sessionRevision !== revision) return;
    clearOperationError('list');
    sessionRevision = result.revision;
    sessionMetadataComplete = !result.limited;
    if (result.cwd !== undefined) {
      sessionCwd = typeof result.cwd === 'string' && result.cwd.trim() ? result.cwd.trim() : null;
    }
    if (result.agentUsage !== undefined) {
      sessionAgentUsage = result.agentUsage;
      sessionAgentUsageKey = JSON.stringify(result.agentUsage);
    }
    applySessionListUpdate(result.records);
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
  const latest = preferredSessionRecord(items);
  if (waitingForLatest && latest) void select(latest.id, false, false);
  renderChart();
  if (!piState.historyViewLeaf && !items.some((record) => record.id === selected)) {
    if (latest) void select(latest.id, true, true);
    else {
      sequence++;
      selected = null;
      cancelDetailRequest();
      detail = null;
      deleteButton.disabled = true;
      syncExportControl();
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
            t(
              '此会话暂无请求记录，可能尚未记录或已被删除。可返回首页查看其他会话。',
              'No request records in this session yet—they may not have been captured or may have been deleted. Return to Sessions to view others.',
            ),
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
    showError(error, 'action:clear-warnings', t('清空警告', 'Clear warnings'));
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
  const renderKey = `${getLang()}:${nextHidden ? '1' : '0'}:${canClear ? '1' : '0'}:${clearingWarnings ? '1' : '0'}:${nextText}`;
  if (warning.hidden !== nextHidden) warning.hidden = nextHidden;
  if (renderKey !== lastWarningRenderKey) {
    lastWarningRenderKey = renderKey;
    if (nextHidden) {
      warning.replaceChildren();
    } else {
      const body = node('div', nextText, 'warning-body');
      if (canClear) {
        const dismiss = node(
          'button',
          clearingWarnings ? t('清空中…', 'Clearing…') : t('清空提示', 'Clear Warnings'),
          'warning-clear',
        );
        dismiss.type = 'button';
        dismiss.disabled = clearingWarnings;
        dismiss.setAttribute('aria-label', t('清空当前警告提示', 'Clear current warnings'));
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
    const errorText = t('连接或读取失败', 'Connection or read failed');
    if (connection.textContent !== errorText) connection.textContent = errorText;
    if (connection.dataset.state !== 'error') connection.dataset.state = 'error';
  } else if (statusConnected) {
    const okText = t('本地已连接 · 每 2 秒更新', 'Connected locally · updates every 2s');
    if (connection.textContent !== okText) connection.textContent = okText;
    if (connection.dataset.state !== 'ok') connection.dataset.state = 'ok';
  } else {
    const connectingText = t('正在连接…', 'Connecting…');
    if (connection.textContent !== connectingText) connection.textContent = connectingText;
  }
}
function clearOperationError(scope: string) {
  if (operationErrors.delete(scope)) renderWarnings();
}
function showError(error: unknown, scope: string, action?: string) {
  const message =
    action && error instanceof ApiResponseError
      ? t(`${action}失败（${error.status}）`, `${action} failed (${error.status})`)
      : isTimeout(error)
        ? t('读取超时，可稍后重试。', 'Request timed out; please retry later.')
        : error instanceof Error
          ? error.message
          : String(error);
  operationErrors.delete(scope);
  operationErrors.set(
    scope,
    action && !(error instanceof ApiResponseError)
      ? t(`${action}失败：${message}`, `${action} failed: ${message}`)
      : message,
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
          cwd?: string | null;
          agentUsage?: AgentSessionUsageSummary | null;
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
    let cwdChanged = false;
    if (!Array.isArray(response) && response.cwd !== undefined) {
      const nextCwd =
        typeof response.cwd === 'string' && response.cwd.trim() ? response.cwd.trim() : null;
      if (nextCwd !== sessionCwd) {
        sessionCwd = nextCwd;
        cwdChanged = true;
      }
    }
    if (!Array.isArray(response) && response.unchanged) {
      if (cwdChanged) renderChart();
      return;
    }
    let agentUsageChanged = false;
    if (!Array.isArray(response) && response.agentUsage !== undefined) {
      const nextAgentUsageKey = JSON.stringify(response.agentUsage);
      if (nextAgentUsageKey !== sessionAgentUsageKey) {
        sessionAgentUsage = response.agentUsage;
        sessionAgentUsageKey = nextAgentUsageKey;
        agentUsageChanged = true;
      }
    }
    const next = Array.isArray(response) ? response : response.records;
    if (!Array.isArray(response)) {
      sessionRevision = response.revision;
      sessionMetadataComplete = !response.limited;
    } else sessionMetadataComplete = true;
    if (JSON.stringify(next) === listKey) {
      if (agentUsageChanged || cwdChanged) renderChart();
      if (!Array.isArray(response) && response.limited)
        void loadRemainingSessionMetadata(response.revision, seq);
      return;
    }
    applySessionListUpdate(next, () => {
      if (!Array.isArray(response) && response.limited)
        void loadRemainingSessionMetadata(response.revision, seq);
    });
  } catch (error) {
    if (seq === listSequence) showError(error, 'list');
  }
}
el('conversation').addEventListener('click', () => {
  const fromCurrent = mode === 'pi-current';
  cancelPiCurrent();
  mode = 'conversation';
  renderTabs();
  if (fromCurrent) renderChart();
  const latest = preferredSessionRecord(currentRecords());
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
    el('content').replaceChildren(
      node('p', t('此会话暂无请求记录。', 'No request records in this session.'), 'empty'),
    );
  }
});
el('raw').addEventListener('click', () => {
  const fromCurrent = mode === 'pi-current';
  cancelPiCurrent();
  mode = 'raw';
  waitingForLatest = false;
  renderTabs();
  if (fromCurrent) renderChart();
  if (!piState.historyViewLeaf && selected) {
    if (!fromCurrent && detail?.id === selected) render();
    else void select(selected);
    return;
  }
  const latest = preferredSessionRecord(currentRecords());
  if (latest) {
    void select(latest.id);
    return;
  }
  piState.detailSequence++;
  setMetaText('');
  el('token-map').replaceChildren();
  el('content').replaceChildren(
    node(
      'p',
      t('此会话没有可查看的代理请求记录。', 'No captured proxy requests in this session.'),
      'empty',
    ),
  );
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
      node(
        'p',
        t('正在加载当前上下文的 Token 分布…', 'Loading token breakdown for current context…'),
        'empty is-loading',
      ),
    );
    el('content').replaceChildren(
      node('p', t('正在读取当前上下文…', 'Reading current context…'), 'empty is-loading'),
    );
  }
  renderChart();
  void renderPiCurrent();
  if (sessionId) void loadSessionEditState(sessionId, { silent: true });
});
settingsEnv.onClose = () => {
  el('home').hidden = sessionId !== null;
  el('session-page').hidden = sessionId === null;
  if (sessionId === null) renderHomeOverview();
  else renderChart();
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
let lastEditorBadge: { enabled: boolean; activeOps: number; draftDirty: boolean } = {
  enabled: false,
  activeOps: 0,
  draftDirty: false,
};
function renderEditorBadge(): void {
  const tab = document.getElementById('pi-current');
  if (!tab) return;
  const { enabled, activeOps, draftDirty } = lastEditorBadge;
  if (enabled && activeOps > 0) {
    tab.textContent = draftDirty
      ? t('编辑模式 · 已启用*', 'Edit Mode · Active*')
      : t('编辑模式 · 已启用', 'Edit Mode · Active');
  } else if (draftDirty) {
    tab.textContent = t('编辑模式 · 草稿', 'Edit Mode · Draft');
  } else {
    tab.textContent = t('编辑模式', 'Edit Mode');
  }
}
editorEnv.onBadgeUpdate = (info) => {
  lastEditorBadge = info;
  renderEditorBadge();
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
      title: t('删除请求记录', 'Delete Request'),
      message: t('确定删除此请求记录？', 'Delete this request record?'),
      details: [
        t(
          '其他请求快照中仍可能包含相同的历史上下文内容。',
          'Other request snapshots may still contain the same historical context.',
        ),
      ],
      confirmLabel: t('删除', 'Delete'),
      tone: 'danger',
    }))
  )
    return;
  pendingRequestDeletes.add(id);
  try {
    await api<null>(`/api/requests/${id}`, { method: 'DELETE' });
    clearOperationError(errorScope);
    showToast(t('请求记录已删除', 'Request deleted'));
    await refresh();
  } catch (error) {
    showError(error, errorScope, t('删除请求', 'Delete request'));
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
const exportRequestButton = document.getElementById('export-request') as HTMLButtonElement | null;
const exportMenu = document.getElementById('export-menu');
const exportMenuWrap = document.getElementById('export-menu-wrap');
const runRequestExport = async (action: 'download' | 'copy', format: RequestExportFormat) => {
  closeExportMenu();
  if (!detail || detail.id !== selected) return;
  const currentTitle = sessionId
    ? sessionTitle(currentRecords(), sessionId, currentPiSource())
    : undefined;
  const content = formatRequestExport(detail, format, currentTitle);
  if (action === 'download') {
    const filename = exportFilename(detail, format);
    const mime = format === 'markdown' ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8';
    const ok = downloadTextFile(filename, content, mime);
    if (ok) {
      showToast(t(`已导出 ${filename}`, `Exported ${filename}`));
    } else {
      showToast(t('当前环境不支持文件下载', 'File download is unavailable in this environment'));
    }
    return;
  }
  const ok = await copyTextToClipboard(content);
  if (ok) {
    showToast(
      format === 'markdown'
        ? t('已复制 Markdown 到剪贴板', 'Copied Markdown to clipboard')
        : t('已复制纯文本到剪贴板', 'Copied plain text to clipboard'),
    );
  } else {
    showToast(t('复制失败，请检查剪贴板权限', 'Copy failed; check clipboard permissions'));
  }
};
exportRequestButton?.addEventListener('click', (event) => {
  event?.stopPropagation?.();
  if (!exportMenu || exportRequestButton.disabled) return;
  const opening = exportMenu.hidden;
  exportMenu.hidden = !opening;
  exportRequestButton.setAttribute('aria-expanded', String(opening));
});
document.getElementById('export-md')?.addEventListener('click', () => {
  void runRequestExport('download', 'markdown');
});
document.getElementById('export-txt')?.addEventListener('click', () => {
  void runRequestExport('download', 'text');
});
document.getElementById('export-copy-md')?.addEventListener('click', () => {
  void runRequestExport('copy', 'markdown');
});
document.getElementById('export-copy-txt')?.addEventListener('click', () => {
  void runRequestExport('copy', 'text');
});
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('click', (event) => {
    if (!exportMenu || exportMenu.hidden) return;
    const target = event.target as Node | null;
    if (
      target &&
      exportMenuWrap &&
      typeof exportMenuWrap.contains === 'function' &&
      exportMenuWrap.contains(target)
    ) {
      return;
    }
    closeExportMenu();
  });
  document.addEventListener('keydown', (event) => {
    if ((event as KeyboardEvent).key === 'Escape' && exportMenu && !exportMenu.hidden) {
      closeExportMenu();
      exportRequestButton?.focus?.();
    }
  });
}
initBackToTop();
initThemePicker();
initLangToggle((next) => {
  showToast(next === 'en' ? 'Switched to English' : '已切换为中文');
});
renderEditorBadge();
renderWarnings();
if (sessionId !== null && getLang() === 'en') {
  const initialContent = el('content');
  if (initialContent.textContent === '正在读取上下文…') {
    initialContent.replaceChildren(
      node('div', t('正在读取上下文…', 'Loading context…'), 'empty is-loading'),
    );
  }
}
type StatusPayload = {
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
};
let lastStatusPayload: StatusPayload | null = null;
function applyStatusPayload(status: StatusPayload): void {
  const serverMessages = [...(status.warnings ?? [])];
  const liveMessages: string[] = [];
  const storage = status.storage;
  if (storage?.pending)
    liveMessages.push(
      t(
        `待写入：${storage.pending} 条，${storage.pendingBytes} 字节`,
        `Pending writes: ${storage.pending} (${storage.pendingBytes} bytes)`,
      ),
    );
  if (storage?.retrying)
    liveMessages.push(
      t(`正在重试写入：${storage.retrying} 条`, `Retrying writes: ${storage.retrying}`),
    );
  if (storage?.timedOut)
    liveMessages.push(
      t(`写入超时放弃：${storage.timedOut} 条`, `Dropped timed-out writes: ${storage.timedOut}`),
    );
  if (storage?.failed)
    liveMessages.push(t(`写入失败：${storage.failed} 条`, `Failed writes: ${storage.failed}`));
  if (storage?.rejectedFull)
    liveMessages.push(
      t(
        `队列已满未写入：${storage.rejectedFull} 条`,
        `Rejected (queue full): ${storage.rejectedFull}`,
      ),
    );
  if (storage?.maintenance?.checkpoint.busy)
    liveMessages.push(
      t(
        `历史读取尚未结束，日志暂未回收：${storage.maintenance.walBytes} 字节`,
        `History read still in progress; WAL not reclaimed yet (${storage.maintenance.walBytes} bytes)`,
      ),
    );
  if (storage?.maintenanceError)
    liveMessages.push(
      t(
        `日志维护失败：${storage.maintenanceError}`,
        `WAL maintenance failed: ${storage.maintenanceError}`,
      ),
    );
  if (storage?.error)
    liveMessages.push(t(`存储失败：${storage.error}`, `Storage error: ${storage.error}`));
  if (storage?.missing)
    liveMessages.push(
      t(`记录可能缺失：${storage.missing} 条`, `Potentially missing records: ${storage.missing}`),
    );
  if (status.warningsOmitted)
    serverMessages.push(
      t(
        `当前窗口省略 ${status.warningsOmitted} 次较早的警告。`,
        `Omitted ${status.warningsOmitted} earlier warning(s) in this window.`,
      ),
    );
  if (status.diagnostics?.path && (storage?.missing || status.warningsOmitted)) {
    const hint = t(
      `在终端运行 loom logs 查看诊断。保存日志位于 ${status.diagnostics.path}。`,
      `Run 'loom logs' in your terminal for diagnostics. Log file: ${status.diagnostics.path}.`,
    );
    if (storage?.missing) liveMessages.push(hint);
    else serverMessages.push(hint);
  }
  hasServerWarnings = Boolean(status.warnings?.length || status.warningsOmitted);
  statusServerWarnings = serverMessages;
  statusLiveWarnings = liveMessages;
}
onLangChange(() => {
  applyStaticI18n();
  if (lastStatusPayload) applyStatusPayload(lastStatusPayload);
  renderWarnings();
  piState.syncKey = '';
  renderPiSync(piState.latestSyncStatus);
  updatePiSyncError(piState.latestSyncStatus);
  renderEditorBadge();
  if (isSettingsOpen()) rerenderSettingsPage();
  if (sessionId === null) {
    renderHomeOverview();
    renderHomeList();
    syncHomeModelFilter();
    return;
  }
  applySessionTitle(records);
  renderChart();
  piState.barKey = '';
  renderPiBar();
  if (mode === 'pi-current') {
    piState.currentKey = '';
    if (piState.currentView) {
      redrawPiCurrentForEdit({ force: true });
    } else {
      el('token-map').replaceChildren(
        node(
          'p',
          t(
            '正在加载 Pi 当前上下文的 Token 分布…',
            'Loading token breakdown for Pi current context…',
          ),
          'empty is-loading',
        ),
      );
      el('content').replaceChildren(
        node('p', t('正在读取 Pi 当前上下文…', 'Reading Pi current context…'), 'empty is-loading'),
      );
    }
    return;
  }
  if (detail) {
    if (requestComparison) {
      if (requestComparisonSummary) {
        requestComparisonSummary.textContent = t(
          '与上一次发送对比',
          'Compare with Previous Request',
        );
      }
      if (requestComparison.state === 'loaded' && requestComparison.result) {
        renderComparison(requestComparison.body, requestComparison.result);
      } else if (requestComparison.state === 'loading') {
        requestComparison.body.replaceChildren(
          node('p', t('正在读取请求差异…', 'Loading request diff…'), 'muted'),
        );
      } else if (requestComparison.state === 'error') {
        requestComparison.body.replaceChildren(
          node(
            'p',
            t(
              '请求差异读取失败。收起后重新展开可重试。',
              'Failed to load request diff. Collapse and expand to retry.',
            ),
            'muted',
          ),
        );
      }
    }
    preserveContentViews(render);
    return;
  }
  if (mode === 'raw') {
    el('content').replaceChildren(
      node(
        'p',
        t('此会话没有可查看的代理请求记录。', 'No captured proxy requests in this session.'),
        'empty',
      ),
    );
    return;
  }
  const source = currentPiSource();
  if (source && !source.hidden) {
    piState.detailKey = '';
    void renderPiHistory();
  } else if (selected !== null) {
    renderPending(selected);
  } else {
    el('content').replaceChildren(
      node(
        'div',
        t(
          '此会话暂无请求记录，可能尚未记录或已被删除。可返回首页查看其他会话。',
          'No request records in this session yet—they may not have been captured or may have been deleted. Return to Sessions to view others.',
        ),
        'empty',
      ),
    );
  }
});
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
    void api<StatusPayload>('/api/status')
      .then((status) => {
        if (epoch !== statusEpoch) return;
        statusConnected = true;
        lastStatusPayload = status;
        applyStatusPayload(status);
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
