import { activeChartModelFilter, clearChartModelFilter, renderOverview } from './charts.js';
import {
  ApiResponseError,
  addClass,
  api,
  confirmDialog,
  el,
  node,
  removeClass,
  showToast,
} from './dom.js';
import {
  allFilterKey,
  cacheStats,
  compactWorkspacePath,
  formatSessionModelLabel,
  formatTokens,
  formatTrashBadge,
  noWorkspaceFilter,
  recentModel,
  trashRetentionDays,
  workspaceFilterLabel,
} from './format.js';
import {
  markNoHistorySession,
  markPiCapture,
  piState,
  refreshPi,
  renderPiSync,
} from './pi-views.js';
import type {
  ConfirmDialogOption,
  ConfirmDialogStep,
  ConfirmDialogStepInput,
  HomeCostTotal,
  HomeSelectionEntry,
  HomeSessionDeleteKind,
  HomeSessionRow,
  HomeView,
  HomeWorkspaceSummary,
  PiSource,
  SessionSort,
  Summary,
} from './types.js';

export const homeState: {
  rows: HomeSessionRow[] | undefined;
  pageReady: boolean;
  rowsStale: boolean;
  rowsPending: number;
  hiddenSources: PiSource[];
  overviewAvailable: boolean | undefined;
  overviewRetryAt: number;
  overviewGeneratedAt: string | null;
  overviewPending: boolean;
  costTotals: HomeCostTotal[] | null;
  costError: boolean;
  costPending: boolean;
  costStale: boolean;
  costKey: string;
  costFetchedAt: number;
  snapshotRequested: boolean;
  snapshotRevision: number;
} = {
  rows: undefined,
  pageReady: false,
  rowsStale: false,
  rowsPending: 0,
  hiddenSources: [],
  overviewAvailable: undefined,
  overviewRetryAt: 0,
  overviewGeneratedAt: null,
  overviewPending: false,
  costTotals: null,
  costError: false,
  costPending: false,
  costStale: false,
  costKey: '',
  costFetchedAt: 0,
  snapshotRequested: false,
  snapshotRevision: 0,
};

export const homeEnv: {
  getSessionId: () => string | null;
  getRecords: () => Summary[];
  setRecords: (next: Summary[]) => void;
  getSessionTitle: (items: Summary[], id: string, source?: PiSource) => string;
  onRefresh: () => Promise<void>;
  onClearOperationError: (scope: string) => void;
  onShowError: (error: unknown, scope: string, action?: string) => void;
} = {
  getSessionId: () => null,
  getRecords: () => [],
  setRecords: () => {},
  getSessionTitle: (_items, id) => id,
  onRefresh: async () => {},
  onClearOperationError: () => {},
  onShowError: () => {},
};

const sessionsPerPage = 20;
let sessionPage = 0;
let sessionPageRequestPending = false;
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
  count: number | null;
}> = [];
let selectAllMatching = false;
let homeDeleteQueue: Promise<void> = Promise.resolve();
let homeSelectableEntries: HomeSelectionEntry[] = [];
let homeRowCheckboxes = new Map<string, HTMLInputElement>();
let homeRowElements = new Map<string, HTMLTableRowElement>();
let homeSessionActionPending = false;

interface HomeControlElements {
  homeViewActiveButton: HTMLButtonElement;
  homeViewTrashButton: HTMLButtonElement;
  sessionWorkspaceSelect: HTMLSelectElement;
  sessionSearchInput: HTMLInputElement;
  sessionSearchClear: HTMLButtonElement;
  sessionModelFilterChip: HTMLElement;
  selectAllSessions: HTMLInputElement;
  deleteSessionsButton: HTMLButtonElement;
  sessionSelectionHint: HTMLElement;
}

let homeControls: HomeControlElements | null = null;

function controls(): HomeControlElements {
  if (!homeControls) initHomeControls();
  return homeControls as HomeControlElements;
}

export function invalidateHomeSnapshot(): void {
  homeState.snapshotRevision++;
  homeState.costTotals = null;
  homeState.costStale = false;
}

function renderSessionModelFilterChip(): void {
  const { sessionModelFilterChip } = controls();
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

export function syncHomeModelFilter(): void {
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
  if (homeEnv.getSessionId() === null) void homeEnv.onRefresh();
}

function renderWorkspaceOptions(): void {
  const { sessionWorkspaceSelect } = controls();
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

function syncHomeViewControls(): void {
  const { homeViewActiveButton, homeViewTrashButton } = controls();
  homeViewActiveButton.setAttribute('aria-pressed', String(homeView === 'active'));
  homeViewTrashButton.setAttribute('aria-pressed', String(homeView === 'trash'));
  homeViewTrashButton.textContent = homeTrashTotal > 0 ? `回收站 (${homeTrashTotal})` : '回收站';
}

function setHomeView(next: HomeView): void {
  if (homeView === next) return;
  homeView = next;
  selectAllMatching = false;
  selectedHomeSessions.clear();
  sessionPage = 0;
  syncHomeViewControls();
  syncHomeSelectionControls();
  void homeEnv.onRefresh();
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
  const purgedAllCount = pendingPurgeAllOps
    .filter((op) => op.filterKey === filterKey)
    .reduce((sum, op) => sum + (op.count ?? 0), 0);
  const adjustedTrashTotal = Math.max(
    0,
    trashTotal -
      (purgingTrash.loom && purgingTrash.pi && purgedAllCount === 0 ? trashTotal : purgedAllCount) -
      pendingTrashPurges.size,
  );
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

function syncHomeSelectionControls(): void {
  const { selectAllSessions, deleteSessionsButton, sessionSelectionHint } = controls();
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
  const scopeLabel =
    sessionQuery || sessionWorkspace || sessionModelFilter || sessionProviderFilter
      ? '全部匹配'
      : '全部';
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

async function deleteSelectedHomeSessions(): Promise<void> {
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
  const pendingPurgeOp =
    isTrashPurge && isAllMatching
      ? { filterKey, kind: selectedKind, count: finalState.selectedCount }
      : null;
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
  if (homeState.rows !== undefined) {
    const effective = applyPendingHomeDeletes(
      homeState.rows,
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
    homeState.rows = effective.rows;
    homeSessionTotal = effective.total;
    homeTrashTotal = effective.trashTotal;
    homeSelectableTotal = effective.selectableTotal;
    homeSelectablePiTotal = effective.selectablePiTotal;
    homeSelectableLoomTotal = effective.selectableLoomTotal;
    renderHomeList();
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
        homeEnv.onShowError(
          new Error(
            isTrashPurge
              ? `${result.blocked.length} 个会话存在正在进行的请求，暂未永久清空。`
              : `${result.blocked.length} 个会话存在正在进行的请求，暂未移入回收站。`,
          ),
          errorScope,
        );
      } else {
        homeEnv.onClearOperationError(errorScope);
        showToast(isTrashPurge ? '已永久清空所选会话' : '已移入回收站');
      }
    } catch (error) {
      homeEnv.onShowError(error, errorScope, isTrashPurge ? '清空回收站' : '删除会话');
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
      await homeEnv.onRefresh();
      void refreshPi();
    }
  });
}

async function restoreTrashedSession(target: {
  key: string;
  sessionId: string;
  sourceId: string | null;
}): Promise<void> {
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
    homeEnv.onClearOperationError(errorScope);
    showToast('会话已恢复');
    await homeEnv.onRefresh();
    void refreshPi();
  } catch (error) {
    homeEnv.onShowError(error, errorScope, '恢复会话');
  } finally {
    homeSessionActionPending = false;
    syncHomeSelectionControls();
  }
}

function syncSessionSearchClear(): void {
  const { sessionSearchClear, sessionSearchInput } = controls();
  sessionSearchClear.hidden = !sessionSearchInput.value;
}

function applySessionSearch(raw: string): void {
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
  void homeEnv.onRefresh();
}

function scheduleSessionSearch(): void {
  const { sessionSearchInput } = controls();
  syncSessionSearchClear();
  if (sessionSearchTimer !== undefined) clearTimeout(sessionSearchTimer);
  sessionSearchTimer = setTimeout(() => {
    sessionSearchTimer = undefined;
    applySessionSearch(sessionSearchInput.value);
  }, 200);
}

function renderSessionSort(): void {
  for (const { key, id } of sessionSortColumns) {
    const active = sessionSort === key;
    el(id).setAttribute(
      'aria-sort',
      active ? (sessionDir === 'asc' ? 'ascending' : 'descending') : 'none',
    );
  }
}

function changeSessionSort(key: SessionSort): void {
  if (sessionSort === key) sessionDir = sessionDir === 'desc' ? 'asc' : 'desc';
  else {
    sessionSort = key;
    sessionDir = 'desc';
  }
  sessionPage = 0;
  renderSessionSort();
  void homeEnv.onRefresh();
}

export function initHomeControls(): void {
  if (homeControls) return;
  const elements: HomeControlElements = {
    homeViewActiveButton: el('home-view-active') as HTMLButtonElement,
    homeViewTrashButton: el('home-view-trash') as HTMLButtonElement,
    sessionWorkspaceSelect: el('session-workspace') as HTMLSelectElement,
    sessionSearchInput: el('session-search') as HTMLInputElement,
    sessionSearchClear: el('session-search-clear') as HTMLButtonElement,
    sessionModelFilterChip: el('session-model-filter'),
    selectAllSessions: el('select-all-sessions') as HTMLInputElement,
    deleteSessionsButton: el('delete-sessions') as HTMLButtonElement,
    sessionSelectionHint: el('session-selection-hint'),
  };
  homeControls = elements;

  elements.sessionWorkspaceSelect.addEventListener('change', () => {
    const next = elements.sessionWorkspaceSelect.value.trim();
    if (next === sessionWorkspace) return;
    sessionWorkspace = next;
    selectAllMatching = false;
    selectedHomeSessions.clear();
    sessionPage = 0;
    elements.sessionWorkspaceSelect.title = sessionWorkspace
      ? workspaceFilterLabel(sessionWorkspace)
      : '全部路径';
    syncHomeSelectionControls();
    void homeEnv.onRefresh();
  });

  elements.homeViewActiveButton.addEventListener('click', () => {
    setHomeView('active');
  });
  elements.homeViewTrashButton.addEventListener('click', () => {
    setHomeView('trash');
  });

  elements.selectAllSessions.addEventListener('change', () => {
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

  elements.deleteSessionsButton.addEventListener('click', () => {
    void deleteSelectedHomeSessions();
  });

  elements.sessionSearchInput.addEventListener('compositionstart', () => {
    sessionSearchComposing = true;
  });
  elements.sessionSearchInput.addEventListener('compositionend', () => {
    sessionSearchComposing = false;
    scheduleSessionSearch();
  });
  elements.sessionSearchInput.addEventListener('input', () => {
    if (sessionSearchComposing) {
      syncSessionSearchClear();
      return;
    }
    scheduleSessionSearch();
  });
  elements.sessionSearchInput.addEventListener('search', () => {
    applySessionSearch(elements.sessionSearchInput.value);
  });
  elements.sessionSearchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      applySessionSearch(elements.sessionSearchInput.value);
    } else if (event.key === 'Escape' && (elements.sessionSearchInput.value || sessionQuery)) {
      elements.sessionSearchInput.value = '';
      applySessionSearch('');
    }
  });
  elements.sessionSearchClear.addEventListener('click', () => {
    elements.sessionSearchInput.value = '';
    applySessionSearch('');
    elements.sessionSearchInput.focus?.();
  });
  syncSessionSearchClear();

  for (const { key, id } of sessionSortColumns)
    el(id).addEventListener('click', () => changeSessionSort(key));
  renderSessionSort();
}

export function renderHomeOverview(): void {
  if (homeState.rows !== undefined || !homeState.pageReady) renderOverview([], [], true);
  else renderHomeList();
}

function refreshHomeCostSnapshot(): void {
  if (homeState.snapshotRequested || homeState.costTotals !== null) return;
  homeState.snapshotRequested = true;
  const revision = homeState.snapshotRevision;
  void api<HomeCostTotal[] | null>('/api/cost-totals/snapshot')
    .then((snapshot) => {
      if (
        revision === homeState.snapshotRevision &&
        homeState.overviewAvailable !== true &&
        homeState.costTotals === null &&
        Array.isArray(snapshot)
      ) {
        homeState.costTotals = snapshot;
        homeState.costStale = true;
        renderHomeOverview();
      }
    })
    .catch(() => {});
}

function refreshLegacyHomeCosts(): void {
  refreshHomeCostSnapshot();
  if (homeState.costPending) return;
  // 旧接口的全量计算只在数据变化时触发，另加 30 秒的兜底刷新。
  const costKey = JSON.stringify([
    homeEnv.getRecords().map((item) => [item.id, item.cost?.amount ?? null]),
    piState.sources.map((item) => [item.id, item.hidden, item.replies ?? 0, item.totalTokens ?? 0]),
  ]);
  if (homeState.costKey === costKey && Date.now() - homeState.costFetchedAt < 30_000) return;
  homeState.costKey = costKey;
  homeState.costFetchedAt = Date.now();
  homeState.costPending = true;
  const revision = homeState.snapshotRevision;
  void api<HomeCostTotal[] | null>('/api/cost-totals')
    .then(
      (totals) => {
        if (revision !== homeState.snapshotRevision) return;
        const next = Array.isArray(totals) ? totals : homeState.costTotals;
        const stale = !Array.isArray(totals) && next !== null;
        const changed =
          homeState.costError ||
          homeState.costStale !== stale ||
          JSON.stringify(homeState.costTotals) !== JSON.stringify(next);
        homeState.costTotals = next;
        homeState.costError = false;
        homeState.costStale = stale;
        if (changed) renderHomeOverview();
      },
      () => {
        if (revision !== homeState.snapshotRevision) return;
        homeState.costKey = '';
        homeState.costError = true;
        homeState.costStale = homeState.costTotals !== null;
        renderHomeOverview();
      },
    )
    .finally(() => {
      homeState.costPending = false;
    });
}

export function refreshHomeCosts(): void {
  if (homeState.overviewAvailable === false) {
    refreshLegacyHomeCosts();
    return;
  }
  if (homeState.overviewPending || Date.now() < homeState.overviewRetryAt) return;
  homeState.overviewPending = true;
  const revision = homeState.snapshotRevision;
  void api<{
    totals: HomeCostTotal[] | null;
    generatedAt: string | null;
    stale: boolean;
    error: string | null;
  }>('/api/home/overview')
    .then((snapshot) => {
      if (revision !== homeState.snapshotRevision) return;
      homeState.overviewAvailable = true;
      homeState.overviewRetryAt = 0;
      const changed =
        JSON.stringify([
          homeState.costTotals,
          homeState.costStale,
          homeState.costError,
          homeState.overviewGeneratedAt,
        ]) !==
        JSON.stringify([
          snapshot.totals,
          snapshot.stale,
          Boolean(snapshot.error),
          snapshot.generatedAt,
        ]);
      homeState.costTotals = snapshot.totals;
      homeState.costStale = snapshot.stale;
      homeState.costError = Boolean(snapshot.error);
      homeState.overviewGeneratedAt = snapshot.generatedAt;
      if (changed) renderHomeOverview();
    })
    .catch((error) => {
      if (revision !== homeState.snapshotRevision) return;
      if (error instanceof ApiResponseError && error.status === 404) {
        homeState.overviewAvailable = false;
        refreshLegacyHomeCosts();
        return;
      }
      homeState.overviewAvailable = undefined;
      homeState.overviewRetryAt = Date.now() + 5_000;
      homeState.costError = true;
      homeState.costStale = homeState.costTotals !== null;
      refreshHomeCostSnapshot();
      renderHomeOverview();
    })
    .finally(() => {
      homeState.overviewPending = false;
    });
}

export function refreshSessionTimes(): void {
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

function requestSessionPage(next: number): void {
  if (sessionPageRequestPending) return;
  const pages = Math.max(1, Math.ceil(homeSessionTotal / sessionsPerPage));
  sessionPage = Math.max(0, Math.min(pages - 1, next));
  sessionPageRequestPending = true;
  try {
    void Promise.resolve(homeEnv.onRefresh())
      .catch(() => {})
      .finally(() => {
        sessionPageRequestPending = false;
      });
  } catch (error) {
    sessionPageRequestPending = false;
    throw error;
  }
}

function renderSessionPagination(): void {
  const pages = Math.max(1, Math.ceil(homeSessionTotal / sessionsPerPage));
  const pagination = el('session-pagination');
  pagination.replaceChildren();
  if (homeSessionTotal > sessionsPerPage) {
    const first = node('button', '首页');
    first.type = 'button';
    first.disabled = sessionPage === 0;
    first.addEventListener('click', () => {
      requestSessionPage(0);
    });
    const previous = node('button', '上一页');
    previous.type = 'button';
    previous.disabled = sessionPage === 0;
    previous.addEventListener('click', () => {
      requestSessionPage(sessionPage - 1);
    });
    const next = node('button', '下一页');
    next.type = 'button';
    next.disabled = sessionPage === pages - 1;
    next.addEventListener('click', () => {
      requestSessionPage(sessionPage + 1);
    });
    const last = node('button', '尾页');
    last.type = 'button';
    last.disabled = sessionPage === pages - 1;
    last.addEventListener('click', () => {
      requestSessionPage(pages - 1);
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
      requestSessionPage(page - 1);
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

function renderHomeSummary(): void {
  const scrollState =
    typeof window !== 'undefined' && typeof window.scrollTo === 'function'
      ? { left: window.scrollX, top: window.scrollY }
      : null;
  renderOverview([], [], true);
  syncHomeViewControls();
  renderWorkspaceOptions();
  renderSessionModelFilterChip();
  const staleSuffix = homeState.rowsStale ? '（更新中）' : '';
  const hasActiveFilter = Boolean(
    sessionQuery || sessionModelFilter || sessionProviderFilter || sessionWorkspace,
  );
  el('session-count').textContent =
    homeView === 'trash'
      ? hasActiveFilter
        ? `回收站找到 ${homeSessionTotal} 个匹配会话${staleSuffix}`
        : `回收站 ${homeSessionTotal} 个会话${staleSuffix}`
      : hasActiveFilter
        ? `找到 ${homeSessionTotal} 个匹配会话${staleSuffix}`
        : `${homeSessionTotal} 个会话${staleSuffix}`;
  const list = el('sessions');
  list.replaceChildren();
  homeSelectableEntries = [];
  homeRowCheckboxes = new Map();
  homeRowElements = new Map();
  for (const data of homeState.rows ?? []) {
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
    const displayTitle = homeEnv.getSessionTitle([summary], data.sessionId, data.source);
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
  if (!homeState.rows?.length) {
    const row = node('tr');
    const modelLabelText = sessionModelFilter
      ? formatSessionModelLabel(sessionModelFilter, sessionProviderFilter)
      : '';
    const workspaceLabelText = sessionWorkspace ? workspaceFilterLabel(sessionWorkspace) : '';
    const modelWorkspaceScope =
      modelLabelText && workspaceLabelText
        ? `位于路径「${workspaceLabelText}」且使用过模型「${modelLabelText}」`
        : '';
    const pendingSuffix = '（会话列表仍在更新，稍后会自动刷新）';
    const activeEmptyText = sessionQuery
      ? homeState.rowsPending
        ? `未找到匹配会话${pendingSuffix}。`
        : '未找到匹配该标题的会话。'
      : modelWorkspaceScope
        ? homeState.rowsPending
          ? `未找到${modelWorkspaceScope}的会话${pendingSuffix}。`
          : `未找到${modelWorkspaceScope}的会话。`
        : modelLabelText
          ? homeState.rowsPending
            ? `未找到使用过模型「${modelLabelText}」的会话${pendingSuffix}。`
            : `未找到使用过模型「${modelLabelText}」的会话。`
          : workspaceLabelText
            ? homeState.rowsPending
              ? `该路径下暂无会话${pendingSuffix}。`
              : '该路径下暂无会话。'
            : homeState.rowsPending
              ? '正在准备会话列表，稍后会自动更新。'
              : '暂无会话。';
    const cell = node(
      'td',
      homeView === 'trash'
        ? sessionQuery
          ? '回收站中未找到匹配该标题的会话。'
          : modelWorkspaceScope
            ? `回收站中未找到${modelWorkspaceScope}的会话。`
            : modelLabelText
              ? `回收站中未找到使用过模型「${modelLabelText}」的会话。`
              : workspaceLabelText
                ? '回收站该路径下暂无会话。'
                : '回收站为空。'
        : activeEmptyText,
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

export function renderHomeList(): void {
  if (!homeState.pageReady) {
    renderOverview([], [], true);
    el('session-count').textContent = '正在加载会话列表…';
    return;
  }
  if (homeState.rows !== undefined) {
    renderHomeSummary();
    return;
  }
  const records = homeEnv.getRecords();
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
    homeSessionOrder.map((item, index) => [`${item.sessionId}\u0000${item.sourceId ?? ''}`, index]),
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
    homeState.costError,
  );
  el('session-count').textContent = `${homeSessionTotal} 个会话`;
  const list = el('sessions');
  list.replaceChildren();
  homeSelectableEntries = [];
  homeRowCheckboxes = new Map();
  homeRowElements = new Map();
  for (const rowData of rows) {
    const { id, items, source } = rowData;
    const rowKey = source && isolated.includes(source) ? `source:${source.id}` : `session:${id}`;
    const row = node('tr', undefined, 'session-row');
    const displayTitle = homeEnv.getSessionTitle(items, id, source);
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
            amount: amounts.reduce((total, value) => total + value, 0),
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
}

export async function refreshHomeSessions(isCurrentSeq: () => boolean): Promise<void> {
  if (!homeState.pageReady) renderHomeList();
  const requestQuery = sessionQuery;
  const requestView = homeView;
  const requestWorkspace = sessionWorkspace;
  const requestModel = sessionModelFilter;
  const requestProvider = sessionProviderFilter;
  const queryParam = requestQuery ? `&q=${encodeURIComponent(requestQuery)}` : '';
  const viewParam = requestView === 'trash' ? '&view=trash' : '';
  const cwdParam = requestWorkspace ? `&cwd=${encodeURIComponent(requestWorkspace)}` : '';
  const modelParam = requestModel ? `&model=${encodeURIComponent(requestModel)}` : '';
  const providerParam = requestProvider ? `&provider=${encodeURIComponent(requestProvider)}` : '';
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
  if (!isCurrentSeq()) return;
  if (page.format === 'summary' && Array.isArray(page.rows)) {
    homeEnv.onClearOperationError('list');
    homeState.pageReady = true;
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
        homeState.rows,
        homeSessionTotal,
        homeTrashTotal,
        homeSelectableTotal,
        homeSelectablePiTotal,
        homeSelectableLoomTotal,
        homeWorkspaces,
        homeState.rowsStale,
        homeState.rowsPending,
        homeState.hiddenSources,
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
    homeState.rows = effective.rows;
    homeSessionTotal = effective.total;
    homeTrashTotal = effective.trashTotal;
    homeSelectableTotal = effective.selectableTotal;
    homeSelectablePiTotal = effective.selectablePiTotal;
    homeSelectableLoomTotal = effective.selectableLoomTotal;
    homeWorkspaces = nextWorkspaces;
    homeState.rowsStale = page.stale ?? false;
    homeState.rowsPending = page.pending ?? 0;
    homeState.hiddenSources = page.hidden ?? [];
    homeRenderedQuery = requestQuery;
    homeRenderedView = requestView;
    homeRenderedWorkspace = requestWorkspace;
    homeRenderedModel = requestModel;
    homeRenderedProvider = requestProvider;
    piState.sources = effective.rows.flatMap((row) => (row.source ? [row.source] : []));
    piState.sourcesAvailable = true;
    if (sessionPage > Math.max(0, Math.ceil(effective.total / sessionsPerPage) - 1)) {
      sessionPage = Math.max(0, Math.ceil(effective.total / sessionsPerPage) - 1);
      void homeEnv.onRefresh();
      return;
    }
    if (changed) {
      renderHomeList();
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
  homeEnv.onClearOperationError('list');
  homeState.pageReady = true;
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
    void homeEnv.onRefresh();
    return;
  }
  const contentChanged =
    totalChanged ||
    JSON.stringify([piState.sources, homeEnv.getRecords(), homeState.hiddenSources]) !==
      JSON.stringify([page.sources, page.records, page.hidden ?? []]);
  const orderChanged = JSON.stringify(homeSessionOrder) !== JSON.stringify(nextOrder);
  homeSessionOrder = nextOrder;
  piState.sources = page.sources;
  homeState.hiddenSources = page.hidden ?? [];
  if (contentChanged) renderPiSync(piState.latestSyncStatus);
  piState.sourcesAvailable = true;
  piState.listKey = JSON.stringify(piState.sources);
  homeEnv.setRecords(page.records);
  if (contentChanged || orderChanged) renderHomeList();
  refreshSessionTimes();
}
