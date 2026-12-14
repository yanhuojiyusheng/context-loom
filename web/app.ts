import {
  activeChartModelFilter,
  chartEnv,
  clearChartModelFilter,
  initChartListeners,
  migrateLegacyUsage,
  renderChart,
  renderOverview,
} from './charts.js';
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
  addClass,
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
  allFilterKey,
  cacheStats,
  compactWorkspacePath,
  contextTitleCandidates,
  estimatedContextTokens,
  formatBytes,
  formatSessionModelLabel,
  formatTokenChange,
  formatTokens,
  formatTrashBadge,
  noWorkspaceFilter,
  object,
  piCaptureLabel,
  profileOf,
  recentModel,
  titleUnmarkedText,
  titleUserText,
  tokenLabel,
  tokenOrUnknown,
  trashRetentionDays,
  workspaceFilterLabel,
} from './format.js';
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
  markPiCapture,
  pendingPiDetails,
  piDetailCache,
  piEnv,
  piState,
  refreshPi,
  renderPiBar,
  renderPiCurrent,
  renderPiHistory,
  renderPiSync,
  showPiCurrent,
} from './pi-views.js';
import { buildTokenMap } from './token-map.js';
import type {
  ConfirmDialogOption,
  ConfirmDialogStep,
  ConfirmDialogStepInput,
  Detail,
  HomeCostTotal,
  HomeSelectionEntry,
  HomeSessionDeleteKind,
  HomeSessionRow,
  HomeView,
  HomeWorkspaceSummary,
  MetaTone,
  PiSource,
  RequestComparison,
  RequestComparisonState,
  SessionSort,
  Summary,
} from './types.js';

// 保留顶层绑定并重新导出，供测试沙箱直接读取缓存和请求状态。
export { getPiDetail, pendingPiDetails, piDetailCache };

let homeRows: HomeSessionRow[] | undefined;
let homePageReady = false;
let homeRowsStale = false;
let homeRowsPending = 0;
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
piEnv.getHomeHiddenSources = () => homeHiddenSources;
piEnv.getHomeCostSnapshotKey = () => JSON.stringify([homeCostTotals, homeCostError]);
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
piEnv.onInvalidateHomeSnapshot = () => {
  homeSnapshotRevision++;
  homeCostTotals = null;
  homeCostStale = false;
};
piEnv.onRenderTokenMap = (request, input, origins) => renderTokenMap(request, input, origins);
piEnv.onClearOperationError = (scope) => clearOperationError(scope);
piEnv.onShowError = (error, scope, action) => showError(error, scope, action);
piEnv.onStopWaitingForLatest = () => {
  waitingForLatest = false;
};
let sequence = 0;
let detailAbort: AbortController | undefined;

function cancelDetailRequest() {
  detailAbort?.abort();
  detailAbort = undefined;
}
let listKey = '';
const sessionsPerPage = 20;
let sessionPage = 0;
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
    clearChartModelFilter();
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
initConfirmModal();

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
  totals: homeCostTotals,
  error: homeCostError,
  stale: homeCostStale,
  generatedAt: homeOverviewGeneratedAt,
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
    piState.sources.map((item) => [item.id, item.hidden, item.replies ?? 0, item.totalTokens ?? 0]),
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
    for (const source of piState.sources) {
      const peers = piState.sources.filter((item) => item.sessionId === source.sessionId);
      if (source.hidden && peers.length === 1) sessions.delete(source.sessionId);
      else if (
        !source.hidden &&
        peers.length === 1 &&
        !source.conflict &&
        !sessions.has(source.sessionId)
      )
        sessions.set(source.sessionId, []);
    }
    const isolated = piState.sources.filter(
      (source) =>
        !source.hidden &&
        (source.conflict ||
          piState.sources.filter((item) => item.sessionId === source.sessionId).length > 1),
    );
    const rows: { id: string; items: Summary[]; source: PiSource | undefined }[] = [
      ...Array.from(sessions, ([id, items]) => ({
        id,
        items,
        source: piState.sources.find(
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
        : piState.sourcesAvailable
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
        piState.sources = effective.rows.flatMap((row) => (row.source ? [row.source] : []));
        piState.sourcesAvailable = true;
        if (sessionPage > Math.max(0, Math.ceil(effective.total / sessionsPerPage) - 1)) {
          sessionPage = Math.max(0, Math.ceil(effective.total / sessionsPerPage) - 1);
          void refresh();
          return;
        }
        if (changed) {
          renderList();
          renderPiSync(piState.latestSyncStatus);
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
      const totalChanged = homeSessionTotal !== page.total || !piState.sourcesAvailable;
      homeSessionTotal = page.total;
      const lastPage = Math.max(0, Math.ceil(homeSessionTotal / sessionsPerPage) - 1);
      if (sessionPage > lastPage) {
        sessionPage = lastPage;
        void refresh();
        return;
      }
      const contentChanged =
        totalChanged ||
        JSON.stringify([piState.sources, records, homeHiddenSources]) !==
          JSON.stringify([page.sources, page.records, page.hidden ?? []]);
      const orderChanged = JSON.stringify(homeSessionOrder) !== JSON.stringify(nextOrder);
      homeSessionOrder = nextOrder;
      piState.sources = page.sources;
      homeHiddenSources = page.hidden ?? [];
      if (contentChanged) renderPiSync(piState.latestSyncStatus);
      piState.sourcesAvailable = true;
      piState.listKey = JSON.stringify(piState.sources);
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
  if (currentPiSource()) void renderPiHistory();
  else el('content').replaceChildren(node('p', '此会话暂无请求记录。', 'empty'));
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
