import {
  agentDisplayLabel,
  createSessionAgentCell,
  isSessionAgentFilter,
  resolveSessionAgent,
  type SessionAgentKind,
} from './agent-icon.js';
import { activeChartModelFilter, clearChartModelFilter, renderOverview } from './charts.js';
import { addClass, api, confirmDialog, el, node, removeClass } from './dom.js';
import {
  allFilterKey,
  cacheStats,
  compactWorkspacePath,
  formatSessionModelLabel,
  formatTokens,
  formatTrashBadge,
  noWorkspaceFilter,
  recentModel,
  workspaceFilterLabel,
} from './format.js';
import {
  deleteSelectedHomeSessions,
  restoreSelectedTrashedSessions,
  restoreTrashedSession,
} from './home-actions.js';
import {
  agentFilterLabel,
  agentFilterOptionLabel,
  applyPendingDuplicateGroups,
  applyPendingHomeDeletes,
  currentAgentSelectValue,
  duplicateCollapseStats,
  duplicateGroupStats,
  duplicatePendingCounts,
  envFullLabel,
  envShortLabel,
  normalizeAvailableAgents,
  parseAgentSelectValue,
  pendingKindsFor,
  shouldShowAgentEnv,
} from './home-filters.js';
import {
  abortScopedOverview,
  homePageCapturedCount,
  refreshScopedOverview,
  renderHomeOverview,
} from './home-overview.js';
import {
  type AgentTotalMap,
  CLI_PURGE_AGENT_SPECS,
  CLI_PURGE_SQLITE_AGENT_SET,
  extractPageAgentTotals,
  getAgentTotal,
  homeEnv,
  homeState,
  homeUi,
  quickFilterSpec,
  quickFilterSpecs,
  sessionSortColumns,
  sessionsPerPage,
} from './home-state.js';
import { displayModel, displayProvider, displaySessionTitle, locale, t } from './i18n.js';
import { markNoHistorySession, markPiCapture, piState, renderPiSync } from './pi-views.js';
import type {
  HomeDuplicateGroup,
  HomeSelectionEntry,
  HomeSessionQuickFilter,
  HomeSessionRow,
  HomeView,
  HomeWorkspaceSummary,
  KnownAgentId,
  PiSource,
  SessionEnvironmentKind,
  SessionSort,
  Summary,
} from './types.js';

export {
  activeHomeAgent,
  activeHomeAgentLabel,
  activeHomeWorkspace,
  activeHomeWorkspaceLabel,
  homeVisibleHistoryCount,
  invalidateHomeSnapshot,
  refreshHomeCosts,
  renderHomeOverview,
  scopedHomeCostState,
  scopedHomeCostTotals,
} from './home-overview.js';
export { homeEnv, homeState } from './home-state.js';

interface HomeControlElements {
  homeViewActiveButton: HTMLButtonElement;
  homeViewTrashButton: HTMLButtonElement;
  sessionWorkspaceSelect: HTMLSelectElement;
  sessionAgentSelect: HTMLSelectElement | null;
  sessionSearchInput: HTMLInputElement;
  sessionSearchClear: HTMLButtonElement;
  sessionQuickFiltersBar: HTMLElement | null;
  quickFilterButtons: Map<Exclude<HomeSessionQuickFilter, ''>, HTMLButtonElement>;
  selectOlderDuplicatesButton: HTMLButtonElement | null;
  restoreSessionsButton: HTMLButtonElement | null;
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

function actionCallbacks() {
  return {
    renderHomeList,
    syncHomeViewControls,
    syncHomeSelectionControls,
  };
}

function renderSessionModelFilterChip(): void {
  const { sessionModelFilterChip } = controls();
  if (!homeUi.sessionModelFilter) {
    sessionModelFilterChip.hidden = true;
    sessionModelFilterChip.replaceChildren();
    return;
  }
  const label = formatSessionModelLabel(
    displayModel(homeUi.sessionModelFilter),
    displayProvider(homeUi.sessionProviderFilter),
  );
  const text = node('span', t(`模型：${label}`, `Model: ${label}`), 'session-model-filter-text');
  text.title = t(
    `当前仅显示至少有一次请求使用过「${label}」的会话`,
    `Showing only sessions with at least one request using "${label}"`,
  );
  const clear = node('button', '×', 'session-model-filter-clear');
  clear.type = 'button';
  clear.setAttribute('aria-label', t(`清除模型筛选 ${label}`, `Clear model filter ${label}`));
  clear.title = t('清除模型筛选', 'Clear model filter');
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
  if (nextModel === homeUi.sessionModelFilter && nextProvider === homeUi.sessionProviderFilter) {
    return;
  }
  homeUi.sessionModelFilter = nextModel;
  homeUi.sessionProviderFilter = nextProvider;
  homeUi.selectAllMatching = false;
  homeUi.selectOlderDuplicatesMatching = false;
  homeUi.selectedHomeSessions.clear();
  homeUi.sessionPage = 0;
  renderSessionModelFilterChip();
  syncHomeSelectionControls();
  if (homeEnv.getSessionId() === null) void homeEnv.onRefresh();
}

function renderAgentFilterControl(): void {
  const { sessionAgentSelect } = controls();
  if (!sessionAgentSelect) return;
  const crossEnvActive = homeUi.homeAvailableEnvs.length > 1 || homeUi.sessionEnvFilter !== '';
  const selectedValue = currentAgentSelectValue();
  const options: HTMLOptionElement[] = [];
  const allOption = node('option', 'Agent');
  allOption.value = '';
  options.push(allOption);
  let selectedFound = selectedValue === '';

  const pushOption = (value: string, label: string) => {
    if (value === selectedValue) selectedFound = true;
    const option = node('option', label);
    option.value = value;
    options.push(option);
  };

  if (crossEnvActive) {
    for (const env of homeUi.homeAvailableEnvs) {
      pushOption(`env:${env}`, envFullLabel(env));
    }
  }

  for (const agent of homeUi.homeAvailableAgents) {
    const baseLabel = agentFilterOptionLabel(agent);
    const agentEnvs = homeUi.homeAvailableAgentEnvs[agent] ?? [];
    if (crossEnvActive && agentEnvs.length > 1) {
      pushOption(agent, baseLabel);
      for (const env of agentEnvs) {
        pushOption(`${agent}@${env}`, `${baseLabel} · ${envShortLabel(env)}`);
      }
    } else if (crossEnvActive && agentEnvs.length === 1 && agentEnvs[0]) {
      pushOption(`${agent}@${agentEnvs[0]}`, `${baseLabel} · ${envShortLabel(agentEnvs[0])}`);
    } else {
      pushOption(agent, baseLabel);
    }
  }

  if (!selectedFound && selectedValue) {
    const fallbackLabel =
      homeUi.sessionAgentFilter && homeUi.sessionEnvFilter
        ? `${agentFilterOptionLabel(homeUi.sessionAgentFilter)} · ${envShortLabel(homeUi.sessionEnvFilter)}`
        : homeUi.sessionAgentFilter
          ? agentFilterOptionLabel(homeUi.sessionAgentFilter)
          : homeUi.sessionEnvFilter
            ? envFullLabel(homeUi.sessionEnvFilter)
            : selectedValue;
    pushOption(selectedValue, fallbackLabel);
  }

  sessionAgentSelect.replaceChildren(...options);
  sessionAgentSelect.value = selectedValue;
  const isFiltered = Boolean(homeUi.sessionAgentFilter || homeUi.sessionEnvFilter);
  const filterDesc =
    homeUi.sessionAgentFilter && homeUi.sessionEnvFilter
      ? `${agentFilterLabel(homeUi.sessionAgentFilter)} (${envFullLabel(homeUi.sessionEnvFilter)})`
      : homeUi.sessionAgentFilter
        ? agentFilterLabel(homeUi.sessionAgentFilter)
        : homeUi.sessionEnvFilter
          ? envFullLabel(homeUi.sessionEnvFilter)
          : '';
  sessionAgentSelect.setAttribute('aria-label', t('按 Agent 筛选', 'Filter by Agent'));
  sessionAgentSelect.title = isFiltered
    ? t(`当前仅显示来自「${filterDesc}」的会话`, `Showing sessions from ${filterDesc}`)
    : t('按 Agent 筛选', 'Filter by Agent');
  if (isFiltered) addClass(sessionAgentSelect, 'is-filtered');
  else removeClass(sessionAgentSelect, 'is-filtered');
  const headerCell = sessionAgentSelect.parentElement;
  if (headerCell) {
    if (isFiltered) addClass(headerCell, 'is-filtered');
    else removeClass(headerCell, 'is-filtered');
  }
  const table =
    typeof sessionAgentSelect.closest === 'function'
      ? (sessionAgentSelect.closest('table') as HTMLElement | null)
      : null;
  if (table) {
    if (crossEnvActive) addClass(table, 'has-cross-env');
    else removeClass(table, 'has-cross-env');
  }
}

function renderWorkspaceOptions(): void {
  const { sessionWorkspaceSelect } = controls();
  const totalCount = homeUi.homeWorkspaces.reduce((sum, item) => sum + item.count, 0);
  const options: HTMLOptionElement[] = [];
  const allOption = node(
    'option',
    totalCount > 0
      ? t(`全部路径 (${totalCount})`, `All Workspaces (${totalCount})`)
      : t('全部路径', 'All Workspaces'),
  );
  allOption.value = '';
  options.push(allOption);
  let selectedFound = homeUi.sessionWorkspace === '';
  for (const item of homeUi.homeWorkspaces) {
    const value = item.cwd ?? noWorkspaceFilter;
    if (value === homeUi.sessionWorkspace) selectedFound = true;
    const label = item.cwd ?? t('未记录路径', 'No Workspace');
    const option = node('option', `${label} (${item.count})`);
    option.value = value;
    options.push(option);
  }
  if (!selectedFound) {
    const fallback = node('option', `${workspaceFilterLabel(homeUi.sessionWorkspace)} (0)`);
    fallback.value = homeUi.sessionWorkspace;
    options.push(fallback);
  }
  sessionWorkspaceSelect.replaceChildren(...options);
  sessionWorkspaceSelect.value = homeUi.sessionWorkspace;
  sessionWorkspaceSelect.title = homeUi.sessionWorkspace
    ? workspaceFilterLabel(homeUi.sessionWorkspace)
    : t('全部路径', 'All Workspaces');
}

function syncHomeViewControls(): void {
  const { homeViewActiveButton, homeViewTrashButton, sessionQuickFiltersBar, quickFilterButtons } =
    controls();
  homeViewActiveButton.setAttribute('aria-pressed', String(homeUi.homeView === 'active'));
  homeViewTrashButton.setAttribute('aria-pressed', String(homeUi.homeView === 'trash'));
  homeViewActiveButton.textContent = t('会话', 'Sessions');
  homeViewTrashButton.textContent =
    homeUi.homeTrashTotal > 0
      ? t(`回收站 (${homeUi.homeTrashTotal})`, `Trash (${homeUi.homeTrashTotal})`)
      : t('回收站', 'Trash');
  if (sessionQuickFiltersBar) {
    sessionQuickFiltersBar.hidden = homeUi.homeView !== 'active';
  }
  for (const spec of quickFilterSpecs) {
    const button = quickFilterButtons.get(spec.key);
    if (!button) continue;
    const active = homeUi.homeView === 'active' && homeUi.sessionQuickFilter === spec.key;
    button.setAttribute('aria-pressed', String(active));
    const baseLabel = spec.label();
    button.textContent =
      active && homeUi.homeSessionTotal > 0
        ? `${baseLabel} (${homeUi.homeSessionTotal})`
        : baseLabel;
  }
}

function setHomeView(next: HomeView): void {
  if (homeUi.homeView === next) return;
  homeUi.homeView = next;
  if (next !== 'active') {
    homeUi.sessionQuickFilter = '';
    homeUi.homeDuplicateGroups = [];
    homeUi.homeDuplicateSessionTotal = 0;
    homeUi.homeOlderDuplicateTotal = 0;
    homeUi.homeOlderDuplicateAgentTotals = {};
    homeUi.homeOlderDuplicateLoomTotal = null;
    homeUi.homeOlderDuplicatePiOnlyGroupTotal = 0;
    homeUi.homeOlderDuplicatePiOnlyNewestPiTotal = 0;
    homeUi.homeOlderDuplicateLoomOnlyGroupTotal = 0;
    homeUi.homeOlderDuplicateLoomOnlyNewestPiTotal = 0;
    homeUi.expandedDuplicateGroups.clear();
  }
  homeUi.selectAllMatching = false;
  homeUi.selectOlderDuplicatesMatching = false;
  homeUi.selectedHomeSessions.clear();
  homeUi.sessionPage = 0;
  syncHomeViewControls();
  syncHomeSelectionControls();
  void homeEnv.onRefresh();
}

function toggleQuickFilter(next: HomeSessionQuickFilter): void {
  const target: HomeSessionQuickFilter = homeUi.sessionQuickFilter === next ? '' : next;
  if (target === homeUi.sessionQuickFilter) return;
  homeUi.sessionQuickFilter = target;
  homeUi.selectAllMatching = false;
  homeUi.selectOlderDuplicatesMatching = false;
  homeUi.selectedHomeSessions.clear();
  homeUi.expandedDuplicateGroups.clear();
  homeUi.sessionPage = 0;
  syncHomeViewControls();
  syncHomeSelectionControls();
  void homeEnv.onRefresh();
}

function pageOlderDuplicateEntries(): HomeSelectionEntry[] {
  const entryByKey = new Map(homeUi.homeSelectableEntries.map((item) => [item.key, item]));
  const older: HomeSelectionEntry[] = [];
  for (const group of homeUi.homeDuplicateGroups) {
    const sorted = [...group.rows].sort(
      (a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.key.localeCompare(b.key),
    );
    for (const row of sorted.slice(1)) {
      const entry = entryByKey.get(row.key);
      if (entry) older.push(entry);
    }
  }
  return older;
}

function isPageOlderDuplicatesSelected(): boolean {
  const older = pageOlderDuplicateEntries();
  if (!older.length) return false;
  if (homeUi.selectedHomeSessions.size !== older.length) return false;
  return older.every((item) => homeUi.selectedHomeSessions.has(item.key));
}

function toggleSelectAllOlderDuplicates(): void {
  if (
    homeUi.homeSessionActionPending ||
    homeUi.homeView !== 'active' ||
    homeUi.sessionQuickFilter !== 'duplicates'
  ) {
    return;
  }
  const olderTotal = homeUi.homeOlderDuplicateTotal;
  if (olderTotal <= 0) return;
  const spansMultiplePages = homeUi.homeSessionTotal > homeUi.homeDuplicateGroups.length;
  const alreadyActive = spansMultiplePages
    ? homeUi.selectOlderDuplicatesMatching
    : isPageOlderDuplicatesSelected();
  homeUi.selectAllMatching = false;
  if (alreadyActive) {
    homeUi.selectOlderDuplicatesMatching = false;
    homeUi.selectedHomeSessions.clear();
    syncHomeSelectionControls();
    return;
  }
  homeUi.selectedHomeSessions.clear();
  for (const entry of pageOlderDuplicateEntries()) {
    homeUi.selectedHomeSessions.set(entry.key, entry);
  }
  homeUi.selectOlderDuplicatesMatching = spansMultiplePages;
  for (const group of homeUi.homeDuplicateGroups) {
    homeUi.expandedDuplicateGroups.add(group.groupKey);
  }
  renderHomeSummary();
}

function syncHomeSelectionControls(): void {
  const {
    selectAllSessions,
    restoreSessionsButton,
    deleteSessionsButton,
    sessionSelectionHint,
    selectOlderDuplicatesButton,
  } = controls();
  const selectableKeys = new Set(homeUi.homeSelectableEntries.map((item) => item.key));
  for (const key of [...homeUi.selectedHomeSessions.keys()]) {
    if (!selectableKeys.has(key)) homeUi.selectedHomeSessions.delete(key);
  }
  const pageTotal = homeUi.homeSelectableEntries.length;
  const allTotal = Math.max(homeUi.homeSelectableTotal, pageTotal);
  const inDuplicateMode =
    homeUi.homeView === 'active' && homeUi.sessionQuickFilter === 'duplicates';
  const hasMorePages = !inDuplicateMode && allTotal > pageTotal;
  if (inDuplicateMode && homeUi.selectAllMatching) homeUi.selectAllMatching = false;
  if (
    (!inDuplicateMode || homeUi.homeOlderDuplicateTotal <= 0) &&
    homeUi.selectOlderDuplicatesMatching
  ) {
    homeUi.selectOlderDuplicatesMatching = false;
  }
  if (homeUi.selectAllMatching && allTotal === 0) homeUi.selectAllMatching = false;
  if (homeUi.selectAllMatching) {
    for (const item of homeUi.homeSelectableEntries)
      homeUi.selectedHomeSessions.set(item.key, item);
  }
  const pageSelected = homeUi.selectedHomeSessions.size;
  const pageAllSelected = pageTotal > 0 && pageSelected === pageTotal;
  const effectiveSelected = homeUi.selectOlderDuplicatesMatching
    ? homeUi.homeOlderDuplicateTotal
    : homeUi.selectAllMatching
      ? allTotal
      : pageSelected;
  selectAllSessions.disabled = allTotal === 0 || homeUi.homeSessionActionPending;
  selectAllSessions.checked = homeUi.selectAllMatching || pageAllSelected;
  selectAllSessions.indeterminate =
    !homeUi.selectAllMatching &&
    (homeUi.selectOlderDuplicatesMatching || (pageSelected > 0 && pageSelected < pageTotal));
  if (homeUi.selectAllMatching) addClass(selectAllSessions, 'is-select-all-matching');
  else removeClass(selectAllSessions, 'is-select-all-matching');
  if (selectOlderDuplicatesButton) {
    const showGlobalKeepLatest = inDuplicateMode && homeUi.homeOlderDuplicateTotal > 0;
    selectOlderDuplicatesButton.hidden = !showGlobalKeepLatest;
    selectOlderDuplicatesButton.disabled = !showGlobalKeepLatest || homeUi.homeSessionActionPending;
    const spansMultiplePages = homeUi.homeSessionTotal > homeUi.homeDuplicateGroups.length;
    const olderSelected = spansMultiplePages
      ? homeUi.selectOlderDuplicatesMatching
      : isPageOlderDuplicatesSelected();
    selectOlderDuplicatesButton.setAttribute('aria-pressed', String(olderSelected));
    selectOlderDuplicatesButton.textContent = t(
      `全选旧重复，每组保留最新 (${homeUi.homeOlderDuplicateTotal})`,
      `Select older duplicates, keep latest (${homeUi.homeOlderDuplicateTotal})`,
    );
  }
  const hasScopeFilter = Boolean(
    homeUi.sessionQuery ||
      homeUi.sessionWorkspace ||
      homeUi.sessionModelFilter ||
      homeUi.sessionProviderFilter ||
      homeUi.sessionAgentFilter ||
      homeUi.sessionEnvFilter ||
      (homeUi.homeView === 'active' && homeUi.sessionQuickFilter !== ''),
  );
  const scopeLabel = hasScopeFilter ? t('全部匹配', 'all matching') : t('全部', 'all');
  const scopeTitleLabel = hasScopeFilter ? t('全部匹配', 'All Matching') : t('全部', 'All');
  const selectAllLabel = homeUi.selectAllMatching
    ? t(
        `已选择${scopeLabel} (${allTotal})，再次点击取消全选`,
        `Selected ${scopeLabel} (${allTotal}); click again to deselect all`,
      )
    : pageTotal === 0 && allTotal > 0
      ? t(
          `本页无可选项，点击选择${scopeLabel} (${allTotal})`,
          `Nothing selectable on this page; click to select ${scopeLabel} (${allTotal})`,
        )
      : pageAllSelected && hasMorePages
        ? t(
            `已选当前页 (${pageTotal})，再次点击选择${scopeLabel} (${allTotal})`,
            `Selected current page (${pageTotal}); click again to select ${scopeLabel} (${allTotal})`,
          )
        : pageAllSelected
          ? t(
              `已选当前页 (${pageTotal})，再次点击取消全选`,
              `Selected current page (${pageTotal}); click again to deselect all`,
            )
          : t('选择当前页所有项', 'Select all items on current page');
  selectAllSessions.title = selectAllLabel;
  selectAllSessions.setAttribute('aria-label', selectAllLabel);
  if (homeUi.selectOlderDuplicatesMatching) {
    sessionSelectionHint.hidden = false;
    sessionSelectionHint.textContent = t(
      `已选全部 ${homeUi.homeSessionTotal} 组中的 ${homeUi.homeOlderDuplicateTotal} 个旧重复会话（每组保留最新）`,
      `Selected ${homeUi.homeOlderDuplicateTotal} older duplicate sessions across all ${homeUi.homeSessionTotal} groups (keeping latest in each)`,
    );
  } else if (homeUi.selectAllMatching) {
    sessionSelectionHint.hidden = false;
    sessionSelectionHint.textContent = t(
      `已选择${scopeLabel} (${allTotal})，再次点击多选框取消`,
      `Selected ${scopeLabel} (${allTotal}); click checkbox again to clear`,
    );
  } else if (pageAllSelected && hasMorePages) {
    sessionSelectionHint.hidden = false;
    sessionSelectionHint.textContent = t(
      `已选当前页 (${pageTotal})，再次点击多选框选择${scopeLabel} (${allTotal})`,
      `Selected current page (${pageTotal}); click checkbox again to select ${scopeLabel} (${allTotal})`,
    );
  } else {
    sessionSelectionHint.hidden = true;
    sessionSelectionHint.textContent = '';
  }
  if (restoreSessionsButton) {
    const showRestore = homeUi.homeView === 'trash' && effectiveSelected > 0;
    restoreSessionsButton.hidden = !showRestore;
    restoreSessionsButton.disabled = !showRestore || homeUi.homeSessionActionPending;
    restoreSessionsButton.textContent = homeUi.selectAllMatching
      ? t(
          `恢复${scopeLabel} (${effectiveSelected})`,
          `Restore ${scopeTitleLabel} (${effectiveSelected})`,
        )
      : effectiveSelected > 0
        ? t(`恢复所选 (${effectiveSelected})`, `Restore Selected (${effectiveSelected})`)
        : t('恢复所选', 'Restore Selected');
  }
  deleteSessionsButton.hidden = effectiveSelected === 0;
  deleteSessionsButton.disabled = effectiveSelected === 0 || homeUi.homeSessionActionPending;
  const actionVerb = homeUi.homeView === 'trash' ? t('永久清空', 'Purge') : t('删除', 'Delete');
  deleteSessionsButton.textContent = homeUi.selectOlderDuplicatesMatching
    ? t(
        `${actionVerb}全部旧重复 (${effectiveSelected})`,
        `${actionVerb} Older Duplicates (${effectiveSelected})`,
      )
    : homeUi.selectAllMatching
      ? t(
          `${actionVerb}${scopeLabel} (${effectiveSelected})`,
          `${actionVerb} ${scopeTitleLabel} (${effectiveSelected})`,
        )
      : effectiveSelected > 0
        ? t(
            `${actionVerb}所选 (${effectiveSelected})`,
            `${actionVerb} Selected (${effectiveSelected})`,
          )
        : t(`${actionVerb}所选`, `${actionVerb} Selected`);
  for (const [key, checkbox] of homeUi.homeRowCheckboxes) {
    const selected = homeUi.selectedHomeSessions.has(key);
    checkbox.checked = selected;
    checkbox.disabled = homeUi.homeSessionActionPending;
    const rowEl = homeUi.homeRowElements.get(key);
    if (rowEl) {
      if (selected) addClass(rowEl, 'is-selected');
      else removeClass(rowEl, 'is-selected');
    }
  }
  for (const { checkbox, rowKeys } of homeUi.homeGroupCheckboxes.values()) {
    const selectedInGroup = rowKeys.filter(
      (key) => homeUi.selectAllMatching || homeUi.selectedHomeSessions.has(key),
    ).length;
    checkbox.checked = rowKeys.length > 0 && selectedInGroup === rowKeys.length;
    checkbox.indeterminate = selectedInGroup > 0 && selectedInGroup < rowKeys.length;
    checkbox.disabled = homeUi.homeSessionActionPending;
  }
}

function syncSessionSearchClear(): void {
  const { sessionSearchClear, sessionSearchInput } = controls();
  sessionSearchClear.hidden = !sessionSearchInput.value;
}

function applySessionSearch(raw: string): void {
  if (homeUi.sessionSearchTimer !== undefined) {
    clearTimeout(homeUi.sessionSearchTimer);
    homeUi.sessionSearchTimer = undefined;
  }
  syncSessionSearchClear();
  const next = raw.trim();
  if (next === homeUi.sessionQuery) return;
  homeUi.sessionQuery = next;
  homeUi.selectAllMatching = false;
  homeUi.selectOlderDuplicatesMatching = false;
  homeUi.selectedHomeSessions.clear();
  homeUi.sessionPage = 0;
  void homeEnv.onRefresh();
}

function scheduleSessionSearch(): void {
  const { sessionSearchInput } = controls();
  syncSessionSearchClear();
  if (homeUi.sessionSearchTimer !== undefined) clearTimeout(homeUi.sessionSearchTimer);
  homeUi.sessionSearchTimer = setTimeout(() => {
    homeUi.sessionSearchTimer = undefined;
    applySessionSearch(sessionSearchInput.value);
  }, 200);
}

function renderSessionSort(): void {
  for (const { key, id } of sessionSortColumns) {
    const active = homeUi.sessionSort === key;
    el(id).setAttribute(
      'aria-sort',
      active ? (homeUi.sessionDir === 'asc' ? 'ascending' : 'descending') : 'none',
    );
  }
}

function changeSessionSort(key: SessionSort): void {
  if (homeUi.sessionSort === key) homeUi.sessionDir = homeUi.sessionDir === 'desc' ? 'asc' : 'desc';
  else {
    homeUi.sessionSort = key;
    homeUi.sessionDir = 'desc';
  }
  homeUi.sessionPage = 0;
  renderSessionSort();
  void homeEnv.onRefresh();
}

export function initHomeControls(): void {
  if (homeControls) return;
  const quickFilterButtons = new Map<Exclude<HomeSessionQuickFilter, ''>, HTMLButtonElement>();
  for (const spec of quickFilterSpecs) {
    const button = document.getElementById(spec.id) as HTMLButtonElement | null;
    if (button) quickFilterButtons.set(spec.key, button);
  }
  const elements: HomeControlElements = {
    homeViewActiveButton: el('home-view-active') as HTMLButtonElement,
    homeViewTrashButton: el('home-view-trash') as HTMLButtonElement,
    sessionWorkspaceSelect: el('session-workspace') as HTMLSelectElement,
    sessionAgentSelect: document.getElementById('session-agent-filter') as HTMLSelectElement | null,
    sessionSearchInput: el('session-search') as HTMLInputElement,
    sessionSearchClear: el('session-search-clear') as HTMLButtonElement,
    sessionQuickFiltersBar: document.getElementById('session-quick-filters'),
    quickFilterButtons,
    selectOlderDuplicatesButton: document.getElementById(
      'select-older-duplicates',
    ) as HTMLButtonElement | null,
    restoreSessionsButton: document.getElementById('restore-sessions') as HTMLButtonElement | null,
    sessionModelFilterChip: el('session-model-filter'),
    selectAllSessions: el('select-all-sessions') as HTMLInputElement,
    deleteSessionsButton: el('delete-sessions') as HTMLButtonElement,
    sessionSelectionHint: el('session-selection-hint'),
  };
  homeControls = elements;

  for (const [key, button] of elements.quickFilterButtons) {
    button.addEventListener('click', () => {
      toggleQuickFilter(key);
    });
  }
  elements.selectOlderDuplicatesButton?.addEventListener('click', () => {
    toggleSelectAllOlderDuplicates();
  });

  elements.sessionWorkspaceSelect.addEventListener('change', () => {
    const next = elements.sessionWorkspaceSelect.value.trim();
    if (next === homeUi.sessionWorkspace) return;
    homeUi.sessionWorkspace = next;
    homeUi.selectAllMatching = false;
    homeUi.selectOlderDuplicatesMatching = false;
    homeUi.selectedHomeSessions.clear();
    homeUi.sessionPage = 0;
    elements.sessionWorkspaceSelect.title = homeUi.sessionWorkspace
      ? workspaceFilterLabel(homeUi.sessionWorkspace)
      : t('全部路径', 'All Workspaces');
    syncHomeSelectionControls();
    renderHomeOverview();
    if (homeUi.sessionWorkspace || homeUi.sessionAgentFilter) {
      refreshScopedOverview(homeUi.sessionWorkspace, homeUi.sessionAgentFilter);
    } else {
      abortScopedOverview();
    }
    void homeEnv.onRefresh();
  });

  elements.sessionAgentSelect?.addEventListener('change', () => {
    const raw = elements.sessionAgentSelect?.value.trim() ?? '';
    const parsed = parseAgentSelectValue(raw);
    if (parsed.agent === homeUi.sessionAgentFilter && parsed.env === homeUi.sessionEnvFilter) {
      return;
    }
    homeUi.sessionAgentFilter = parsed.agent;
    homeUi.sessionEnvFilter = parsed.env;
    homeUi.selectAllMatching = false;
    homeUi.selectOlderDuplicatesMatching = false;
    homeUi.selectedHomeSessions.clear();
    homeUi.sessionPage = 0;
    renderAgentFilterControl();
    syncHomeSelectionControls();
    renderHomeOverview();
    if (homeUi.sessionWorkspace || homeUi.sessionAgentFilter) {
      refreshScopedOverview(homeUi.sessionWorkspace, homeUi.sessionAgentFilter);
    } else {
      abortScopedOverview();
    }
    void homeEnv.onRefresh();
  });

  elements.homeViewActiveButton.addEventListener('click', () => {
    setHomeView('active');
  });
  elements.homeViewTrashButton.addEventListener('click', () => {
    setHomeView('trash');
  });

  elements.selectAllSessions.addEventListener('change', () => {
    if (homeUi.homeSessionActionPending) {
      syncHomeSelectionControls();
      return;
    }
    const pageTotal = homeUi.homeSelectableEntries.length;
    const allTotal = Math.max(homeUi.homeSelectableTotal, pageTotal);
    const inDuplicateMode =
      homeUi.homeView === 'active' && homeUi.sessionQuickFilter === 'duplicates';
    const pageAllSelected = pageTotal > 0 && homeUi.selectedHomeSessions.size === pageTotal;
    if (homeUi.selectAllMatching || homeUi.selectOlderDuplicatesMatching) {
      homeUi.selectAllMatching = false;
      homeUi.selectOlderDuplicatesMatching = false;
      homeUi.selectedHomeSessions.clear();
    } else if (!inDuplicateMode && pageTotal === 0 && allTotal > 0) {
      homeUi.selectAllMatching = true;
    } else if (!inDuplicateMode && pageAllSelected && allTotal > pageTotal) {
      homeUi.selectAllMatching = true;
      for (const item of homeUi.homeSelectableEntries) {
        homeUi.selectedHomeSessions.set(item.key, item);
      }
    } else if (pageAllSelected) {
      homeUi.selectedHomeSessions.clear();
    } else {
      homeUi.selectAllMatching = false;
      for (const item of homeUi.homeSelectableEntries) {
        homeUi.selectedHomeSessions.set(item.key, item);
      }
    }
    syncHomeSelectionControls();
  });

  elements.restoreSessionsButton?.addEventListener('click', () => {
    void restoreSelectedTrashedSessions(actionCallbacks());
  });

  elements.deleteSessionsButton.addEventListener('click', () => {
    void deleteSelectedHomeSessions(actionCallbacks());
  });

  elements.sessionSearchInput.addEventListener('compositionstart', () => {
    homeUi.sessionSearchComposing = true;
  });
  elements.sessionSearchInput.addEventListener('compositionend', () => {
    homeUi.sessionSearchComposing = false;
    scheduleSessionSearch();
  });
  elements.sessionSearchInput.addEventListener('input', () => {
    if (homeUi.sessionSearchComposing) {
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
    } else if (
      event.key === 'Escape' &&
      (elements.sessionSearchInput.value || homeUi.sessionQuery)
    ) {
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
        ? date.toLocaleString(locale())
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
  if (homeUi.sessionPageRequestPending) return;
  const pages = Math.max(1, Math.ceil(homeUi.homeSessionTotal / sessionsPerPage));
  homeUi.sessionPage = Math.max(0, Math.min(pages - 1, next));
  homeUi.sessionPageRequestPending = true;
  try {
    void Promise.resolve(homeEnv.onRefresh())
      .catch(() => {})
      .finally(() => {
        homeUi.sessionPageRequestPending = false;
      });
  } catch (error) {
    homeUi.sessionPageRequestPending = false;
    throw error;
  }
}

function renderSessionPagination(): void {
  const pages = Math.max(1, Math.ceil(homeUi.homeSessionTotal / sessionsPerPage));
  const pagination = el('session-pagination');
  pagination.replaceChildren();
  if (homeUi.homeSessionTotal > sessionsPerPage) {
    const first = node('button', t('首页', 'First'));
    first.type = 'button';
    first.disabled = homeUi.sessionPage === 0;
    first.addEventListener('click', () => {
      requestSessionPage(0);
    });
    const previous = node('button', t('上一页', 'Prev'));
    previous.type = 'button';
    previous.disabled = homeUi.sessionPage === 0;
    previous.addEventListener('click', () => {
      requestSessionPage(homeUi.sessionPage - 1);
    });
    const next = node('button', t('下一页', 'Next'));
    next.type = 'button';
    next.disabled = homeUi.sessionPage === pages - 1;
    next.addEventListener('click', () => {
      requestSessionPage(homeUi.sessionPage + 1);
    });
    const last = node('button', t('尾页', 'Last'));
    last.type = 'button';
    last.disabled = homeUi.sessionPage === pages - 1;
    last.addEventListener('click', () => {
      requestSessionPage(pages - 1);
    });
    const label = node('label', t('跳至 ', 'Go to '));
    const input = node('input');
    input.type = 'number';
    input.min = '1';
    input.max = String(pages);
    input.step = '1';
    input.setAttribute('aria-label', t('跳转页码', 'Go to page'));
    label.append(input);
    const jump = node('button', t('跳转', 'Go'));
    jump.type = 'button';
    const error = node('span', '', 'pagination-error');
    error.setAttribute('role', 'status');
    const go = () => {
      const page = Number(input.value);
      if (!input.value.trim() || !Number.isInteger(page) || page < 1 || page > pages) {
        error.textContent = t(
          `请输入 1 到 ${pages} 的整数页码`,
          `Enter a whole page number between 1 and ${pages}`,
        );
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
      node(
        'span',
        t(
          `第 ${homeUi.sessionPage + 1} / ${pages} 页`,
          `Page ${homeUi.sessionPage + 1} / ${pages}`,
        ),
      ),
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
  renderOverview([], [], true, [], homePageCapturedCount());
  syncHomeViewControls();
  renderWorkspaceOptions();
  renderAgentFilterControl();
  renderSessionModelFilterChip();
  const staleSuffix = homeState.rowsStale ? t('（更新中）', ' (updating)') : '';
  const hasActiveFilter = Boolean(
    homeUi.sessionQuery ||
      homeUi.sessionModelFilter ||
      homeUi.sessionProviderFilter ||
      homeUi.sessionWorkspace ||
      homeUi.sessionAgentFilter ||
      homeUi.sessionEnvFilter ||
      (homeUi.homeView === 'active' && homeUi.sessionQuickFilter !== ''),
  );
  const inDuplicateMode =
    homeUi.homeView === 'active' && homeUi.sessionQuickFilter === 'duplicates';
  el('session-count').textContent =
    homeUi.homeView === 'trash'
      ? hasActiveFilter
        ? t(
            `回收站找到 ${homeUi.homeSessionTotal} 个匹配会话${staleSuffix}`,
            `${homeUi.homeSessionTotal} matching ${homeUi.homeSessionTotal === 1 ? 'session' : 'sessions'} in Trash${staleSuffix}`,
          )
        : t(
            `回收站 ${homeUi.homeSessionTotal} 个会话${staleSuffix}`,
            `${homeUi.homeSessionTotal} ${homeUi.homeSessionTotal === 1 ? 'session' : 'sessions'} in Trash${staleSuffix}`,
          )
      : inDuplicateMode
        ? t(
            `找到 ${homeUi.homeSessionTotal} 组重复标题（共 ${homeUi.homeDuplicateSessionTotal} 个会话）${staleSuffix}`,
            `${homeUi.homeSessionTotal} duplicate title ${homeUi.homeSessionTotal === 1 ? 'group' : 'groups'} (${homeUi.homeDuplicateSessionTotal} ${homeUi.homeDuplicateSessionTotal === 1 ? 'session' : 'sessions'})${staleSuffix}`,
          )
        : hasActiveFilter
          ? t(
              `找到 ${homeUi.homeSessionTotal} 个匹配会话${staleSuffix}`,
              `${homeUi.homeSessionTotal} matching ${homeUi.homeSessionTotal === 1 ? 'session' : 'sessions'}${staleSuffix}`,
            )
          : t(
              `${homeUi.homeSessionTotal} 个会话${staleSuffix}`,
              `${homeUi.homeSessionTotal} ${homeUi.homeSessionTotal === 1 ? 'session' : 'sessions'}${staleSuffix}`,
            );
  const list = el('sessions');
  list.replaceChildren();
  homeUi.homeSelectableEntries = [];
  homeUi.homeRowCheckboxes = new Map();
  homeUi.homeRowElements = new Map();
  homeUi.homeGroupCheckboxes = new Map();

  const makeSelectionEntry = (data: HomeSessionRow): HomeSelectionEntry => {
    const localAgentHistory: Partial<Record<KnownAgentId, boolean>> = {};
    for (const spec of CLI_PURGE_AGENT_SPECS) {
      localAgentHistory[spec.id] =
        homeUi.homeView === 'trash'
          ? data.trashKind === 'agent' &&
            (data.agentSource?.agent === spec.id || data.client === spec.id)
          : data.agentSource?.status === 'available' && data.agentSource?.agent === spec.id;
    }
    return {
      key: data.key,
      sessionId: data.sessionId,
      sourceId: data.sourceId,
      hasPiHistory:
        homeUi.homeView === 'trash' ? data.trashKind === 'pi' : data.source?.status === 'available',
      hasDshHistory:
        homeUi.homeView === 'trash'
          ? data.trashKind === 'dsh' || data.trashKind === 'agent'
          : (data.dshSource?.status === 'available' && data.dshSource?.backend === 'jsonl') ||
            (data.agentSource?.status === 'available' &&
              (data.agentSource?.backend !== 'sqlite' ||
                CLI_PURGE_SQLITE_AGENT_SET.has(data.agentSource.agent))),
      localAgentHistory,
    };
  };

  const buildSummaryRow = (
    data: HomeSessionRow,
    options: {
      isGroupChild?: boolean;
      isNewestInGroup?: boolean;
      alreadyRegistered?: boolean;
    } = {},
  ): HTMLElement => {
    const isDeleted = data.loomDeleted === true || homeUi.homeView === 'trash';
    const row = node(
      'tr',
      undefined,
      options.isGroupChild ? 'session-row session-dup-child' : 'session-row',
    );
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
    const canSelect = homeUi.homeView === 'trash' ? isDeleted : !isDeleted;
    if (!canSelect) {
      checkbox.disabled = true;
      checkbox.setAttribute(
        'aria-label',
        t(`${displayTitle}（回收站）`, `${displayTitle} (Trash)`),
      );
    } else {
      addClass(selectCell, 'is-clickable');
      const entry = makeSelectionEntry(data);
      if (!options.alreadyRegistered) homeUi.homeSelectableEntries.push(entry);
      homeUi.homeRowCheckboxes.set(data.key, checkbox);
      homeUi.homeRowElements.set(data.key, row);
      const checked = homeUi.selectAllMatching || homeUi.selectedHomeSessions.has(data.key);
      checkbox.checked = checked;
      if (checked) addClass(row, 'is-selected');
      checkbox.disabled = homeUi.homeSessionActionPending;
      checkbox.setAttribute(
        'aria-label',
        homeUi.homeView === 'trash'
          ? t(`选择回收站会话 ${displayTitle}`, `Select trashed session ${displayTitle}`)
          : t(`选择会话 ${displayTitle}`, `Select session ${displayTitle}`),
      );
      const applySelection = (nextChecked: boolean) => {
        homeUi.selectOlderDuplicatesMatching = false;
        if (nextChecked) homeUi.selectedHomeSessions.set(data.key, entry);
        else {
          homeUi.selectAllMatching = false;
          homeUi.selectedHomeSessions.delete(data.key);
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
      const isDshTrash = data.trashKind === 'dsh';
      const isAgentTrash = data.trashKind === 'agent';
      const trashedAgentLabel = agentDisplayLabel(resolveSessionAgent(data));
      const hasArchivedPiFile = isPiTrash && Boolean(data.piFileArchived);
      const hasArchivedDshFile = isDshTrash && Boolean(data.dshFileArchived);
      const hasDeferredAgentDelete = isAgentTrash && data.localFileArchived?.kind === 'deferred';
      const hasArchivedAgentFile =
        isAgentTrash && Boolean(data.localFileArchived) && !hasDeferredAgentDelete;
      row.title = hasArchivedPiFile
        ? t(
            '该会话的 Pi 原始文件已转存至 Loom 回收站（7 天后自动彻底清理），双击可原位恢复到原目录',
            'Pi session file is archived in Loom Trash (auto-purged after 7 days). Double-click to restore it back to its original path.',
          )
        : hasArchivedDshFile
          ? t(
              '该会话的 DSH 目录已转存至 Loom 回收站（7 天后自动彻底清理），双击可原位恢复到原目录',
              'DSH session directory is archived in Loom Trash (auto-purged after 7 days). Double-click to restore it back to its original path.',
            )
          : hasDeferredAgentDelete
            ? t(
                `该 ${trashedAgentLabel} 会话已标记：彻底清空回收站或 7 天到期时将调用官方 CLI 同步删除，双击可立即取消删除并恢复`,
                `Scheduled for native ${trashedAgentLabel} CLI deletion on permanent purge or 7-day expiry. Double-click to cancel and restore immediately.`,
              )
            : hasArchivedAgentFile
              ? t(
                  `该会话的 ${trashedAgentLabel} 本地记录已转存至 Loom 回收站（7 天后自动彻底清理），双击可原位恢复`,
                  `${trashedAgentLabel} local session files are archived in Loom Trash (auto-purged after 7 days). Double-click to restore in place.`,
                )
              : isPiTrash
                ? t(
                    '该会话在回收站中（已清除 Loom 存储），双击可从 Pi 历史恢复',
                    'In Trash (Loom storage cleared). Double-click to restore from Pi history.',
                  )
                : isDshTrash
                  ? t(
                      '该会话在回收站中（7 天后自动清理），双击可恢复并重新同步 DSH 历史',
                      'In Trash (auto-purged after 7 days). Double-click to restore and re-sync DSH history.',
                    )
                  : isAgentTrash
                    ? t(
                        `该会话在回收站中（7 天后自动清理），双击可恢复并重新同步 ${trashedAgentLabel} 历史`,
                        `In Trash (auto-purged after 7 days). Double-click to restore and re-sync ${trashedAgentLabel} history.`,
                      )
                    : t(
                        '该会话在回收站中（7 天后自动清理），双击可恢复',
                        'In Trash (auto-purged after 7 days). Double-click to restore.',
                      );
      const deletedTitle = node('span', displayTitle, 'session-link is-deleted');
      deletedTitle.title = data.sessionId;
      title.append(deletedTitle);
      row.addEventListener('dblclick', async (event) => {
        if (homeUi.homeSessionActionPending || event?.target === checkbox) return;
        const confirmed = await confirmDialog(
          hasArchivedPiFile
            ? {
                title: t('原位恢复 Pi 会话文件', 'Restore Pi Session File in Place'),
                message: t(
                  `确定将「${displayTitle}」的 Pi 会话文件恢复到原路径？`,
                  `Restore the Pi session file for "${displayTitle}" back to its original path?`,
                ),
                details: [
                  t(
                    '将把归档的 .jsonl 文件无损写回原 Pi 会话目录（若原路径已有同名文件则拒绝覆盖），并重新同步回首页列表。',
                    'The archived .jsonl file will be restored losslessly to its original Pi directory (never overwriting an existing file) and re-synced to the session list.',
                  ),
                ],
                confirmLabel: t('原位恢复', 'Restore in Place'),
                tone: 'primary',
              }
            : hasArchivedDshFile
              ? {
                  title: t('原位恢复 DSH 会话目录', 'Restore DSH Session Directory in Place'),
                  message: t(
                    `确定将「${displayTitle}」的 DSH 会话目录恢复到原路径？`,
                    `Restore the DSH session directory for "${displayTitle}" back to its original path?`,
                  ),
                  details: [
                    t(
                      '将把归档的 DSH 会话目录无损写回原路径（若原路径已存在目录则拒绝覆盖），并重新同步回首页列表。',
                      'The archived DSH session directory will be restored losslessly to its original path (never overwriting an existing directory) and re-synced to the session list.',
                    ),
                  ],
                  confirmLabel: t('原位恢复', 'Restore in Place'),
                  tone: 'primary',
                }
              : hasArchivedAgentFile
                ? {
                    title: t(
                      `原位恢复 ${trashedAgentLabel} 会话文件`,
                      `Restore ${trashedAgentLabel} Session Files in Place`,
                    ),
                    message: t(
                      `确定将「${displayTitle}」的 ${trashedAgentLabel} 本地记录恢复到原路径？`,
                      `Restore the local ${trashedAgentLabel} session files for "${displayTitle}" back to their original path?`,
                    ),
                    details: [
                      t(
                        '将把归档的本地会话文件无损写回原路径（若原路径已存在文件则拒绝覆盖），并重新同步回首页列表。',
                        'The archived local session files will be restored losslessly to their original path (never overwriting existing files) and re-synced to the session list.',
                      ),
                    ],
                    confirmLabel: t('原位恢复', 'Restore in Place'),
                    tone: 'primary',
                  }
                : isPiTrash
                  ? {
                      title: t('从 Pi 历史恢复会话', 'Restore Session from Pi History'),
                      message: t(
                        `确定从本地 Pi 历史文件重新恢复「${displayTitle}」？`,
                        `Restore "${displayTitle}" from local Pi history?`,
                      ),
                      details: [
                        t(
                          '恢复后将重新同步该会话的历史记录，并移出回收站。',
                          'History for this session will be re-synced and moved out of Trash.',
                        ),
                      ],
                      confirmLabel: t('从 Pi 历史恢复', 'Restore from Pi History'),
                      tone: 'primary',
                    }
                  : {
                      title: t('恢复会话', 'Restore Session'),
                      message: t(
                        `确定将「${displayTitle}」从回收站恢复？`,
                        `Restore "${displayTitle}" from Trash?`,
                      ),
                      details: [
                        t(
                          '恢复后会话将回到正常列表，不会在 7 天到期时被清理。',
                          'The session will return to the active list and will not be auto-purged after 7 days.',
                        ),
                      ],
                      confirmLabel: t('立即恢复', 'Restore Now'),
                      tone: 'primary',
                    },
        );
        if (!confirmed) return;
        void restoreTrashedSession(
          {
            key: data.key,
            sessionId: data.sessionId,
            sourceId: data.sourceId,
          },
          actionCallbacks(),
        );
      });
    } else {
      const link = node('a', displayTitle, 'session-link');
      link.href = `/?session=${encodeURIComponent(data.sessionId)}${data.sourceId ? `&source=${encodeURIComponent(data.sourceId)}` : ''}`;
      link.title = data.sessionId;
      title.append(link);
    }
    if (options.isNewestInGroup) {
      title.append(node('small', t('最新', 'Latest'), 'session-dup-latest-badge'));
    }
    if (data.agentSource?.truncated || data.dshSource?.truncated) {
      const truncatedBadge = node(
        'small',
        t('历史已截断', 'History truncated'),
        'session-quick-badge',
      );
      truncatedBadge.title = t(
        '历史记录超过读取上限，这里仅显示已读取的部分。',
        'The session history exceeds the read limit. Only part of it is shown.',
      );
      title.append(truncatedBadge);
    }
    if (data.workspaceStatus === 'missing') {
      title.append(node('small', t('目录不存在', 'Missing dir'), 'session-quick-badge'));
    } else if (data.workspaceStatus === 'temporary') {
      title.append(node('small', t('临时目录', 'Temp dir'), 'session-quick-badge'));
    }
    if (
      homeUi.sessionQuickFilter === 'empty_failed' &&
      data.requests === 0 &&
      Number(data.source?.replies ?? data.agentSource?.replies ?? data.dshSource?.replies ?? 0) ===
        0
    ) {
      title.append(node('small', t('无回复', 'No replies'), 'session-quick-badge'));
    }
    const workspaceCwd =
      typeof data.cwd === 'string' && data.cwd.trim()
        ? data.cwd.trim()
        : typeof data.source?.cwd === 'string' && data.source.cwd.trim()
          ? data.source.cwd.trim()
          : null;
    if (workspaceCwd) {
      const badge = node('small', compactWorkspacePath(workspaceCwd), 'session-workspace-badge');
      badge.title = t(`工作目录：${workspaceCwd}`, `Workspace: ${workspaceCwd}`);
      title.append(badge);
    }
    if (isDeleted) title.append(node('small', formatTrashBadge(data), 'session-coverage'));
    markNoHistorySession(title, data);
    if (data.source && data.conflict)
      title.append(
        node(
          'small',
          t(' · 来源冲突（归属不确定）', ' · Source conflict (ownership uncertain)'),
          'session-coverage',
        ),
      );
    markPiCapture(title, data.piCapture);
    const count = node('td', String(data.requests), 'session-num-col');
    if (data.interrupted)
      count.append(
        node(
          'small',
          t(`${data.interrupted} 条残缺`, `${data.interrupted} incomplete`),
          'session-coverage session-subline',
        ),
      );
    if (data.source?.replies)
      count.append(
        node(
          'small',
          t(
            `pi ${data.source.replies} 条回复`,
            `pi ${data.source.replies} ${data.source.replies === 1 ? 'reply' : 'replies'}`,
          ),
          'session-coverage session-subline',
        ),
      );
    const tokens = node(
      'td',
      data.tokens === null ? t('未知', 'Unknown') : formatTokens(data.tokens),
      'session-num-col',
    );
    tokens.title =
      data.requests === 0 && data.tokens !== null
        ? t(
            '来自 Pi 历史记录的回复累计用量；历史上下文重复计入。',
            'Cumulative reply usage from Pi history; historical context is counted per turn.',
          )
        : t(
            `${data.tokenCount}/${data.requests} 次请求有完整用量；历史上下文重复计入。`,
            `${data.tokenCount}/${data.requests} requests with complete usage; historical context is counted per request.`,
          );
    if (data.tokenCount > 0 && data.tokenCount < data.requests)
      tokens.append(
        node(
          'small',
          t(`（${data.tokenCount}/${data.requests}）`, `(${data.tokenCount}/${data.requests})`),
          'session-coverage session-subline',
        ),
      );
    const cost = node(
      'td',
      data.cost.covered
        ? data.cost.amount > 0 && data.cost.amount < 0.0001
          ? '<$0.0001'
          : `$${data.cost.amount.toFixed(4)}`
        : t('未知', 'Unknown'),
      'session-num-col',
    );
    cost.title = t(
      `${data.cost.covered}/${data.cost.count} 条记录有费用；按官方价格估算。`,
      `${data.cost.covered}/${data.cost.count} records priced; estimated from official pricing.`,
    );
    if (data.cost.covered > 0 && data.cost.covered < data.cost.count)
      cost.append(
        node(
          'small',
          t(
            `（${data.cost.covered}/${data.cost.count}）`,
            `(${data.cost.covered}/${data.cost.count})`,
          ),
          'session-coverage session-subline',
        ),
      );
    const modelCell = node('td', data.model ?? '—', 'session-model-col');
    if (data.model) modelCell.title = data.model;
    const time = node('td', '—', 'session-time-col');
    if (data.updated) {
      time.dataset.updatedAt = data.updated;
      time.title = new Date(data.updated).toLocaleString(locale());
    }
    const agentCell = createSessionAgentCell([
      {
        kind: resolveSessionAgent(data),
        ...(shouldShowAgentEnv(data.env)
          ? { env: data.env, ...(data.envDistro ? { envDistro: data.envDistro } : {}) }
          : {}),
      },
    ]);
    row.append(selectCell, title, agentCell, count, tokens, cost, modelCell, time);
    return row;
  };

  if (inDuplicateMode) {
    for (const group of homeUi.homeDuplicateGroups) {
      const groupEntries = group.rows.map(makeSelectionEntry);
      for (const entry of groupEntries) homeUi.homeSelectableEntries.push(entry);
      const groupRowKeys = groupEntries.map((entry) => entry.key);
      const isExpanded = homeUi.expandedDuplicateGroups.has(group.groupKey);

      const groupRow = node(
        'tr',
        undefined,
        isExpanded ? 'session-row session-dup-group is-expanded' : 'session-row session-dup-group',
      );
      groupRow.dataset.dupGroupKey = group.groupKey;
      const displayGroupTitle = displaySessionTitle(group.title);

      const selectCell = node('td', undefined, 'session-select-col is-clickable');
      const groupCheckbox = node('input') as HTMLInputElement;
      groupCheckbox.type = 'checkbox';
      groupCheckbox.setAttribute(
        'aria-label',
        t(
          `选择整组重复会话 ${displayGroupTitle} (${group.count})`,
          `Select all ${group.count} duplicate sessions for ${displayGroupTitle}`,
        ),
      );
      const applyGroupSelection = (checked: boolean) => {
        homeUi.selectAllMatching = false;
        homeUi.selectOlderDuplicatesMatching = false;
        for (const entry of groupEntries) {
          if (checked) homeUi.selectedHomeSessions.set(entry.key, entry);
          else homeUi.selectedHomeSessions.delete(entry.key);
        }
        syncHomeSelectionControls();
      };
      groupCheckbox.addEventListener('change', () => {
        applyGroupSelection(groupCheckbox.checked);
      });
      groupCheckbox.addEventListener('click', (event) => event?.stopPropagation?.());
      selectCell.addEventListener('click', (event) => {
        event?.stopPropagation?.();
        if (event?.target === groupCheckbox || groupCheckbox.disabled) return;
        groupCheckbox.checked = !groupCheckbox.checked;
        applyGroupSelection(groupCheckbox.checked);
      });
      selectCell.append(groupCheckbox);
      homeUi.homeGroupCheckboxes.set(group.groupKey, {
        checkbox: groupCheckbox,
        rowKeys: groupRowKeys,
      });

      const titleCell = node('td', undefined, 'session-title-col');
      const headWrap = node('div', undefined, 'session-dup-head');
      const toggleBtn = node(
        'button',
        isExpanded ? '▾' : '▸',
        'session-dup-toggle',
      ) as HTMLButtonElement;
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('aria-expanded', String(isExpanded));
      toggleBtn.setAttribute(
        'aria-label',
        isExpanded
          ? t(`收起重复组 ${displayGroupTitle}`, `Collapse duplicate group ${displayGroupTitle}`)
          : t(`展开重复组 ${displayGroupTitle}`, `Expand duplicate group ${displayGroupTitle}`),
      );
      const toggleGroup = () => {
        if (homeUi.expandedDuplicateGroups.has(group.groupKey)) {
          homeUi.expandedDuplicateGroups.delete(group.groupKey);
        } else {
          homeUi.expandedDuplicateGroups.add(group.groupKey);
        }
        renderHomeSummary();
      };
      toggleBtn.addEventListener('click', (event) => {
        event?.stopPropagation?.();
        toggleGroup();
      });

      const titleSpan = node('span', displayGroupTitle, 'session-dup-title');
      titleSpan.title = displayGroupTitle;
      const countBadge = node(
        'span',
        t(`${group.count} 个重复`, `${group.count} duplicates`),
        'session-dup-count',
      );
      const olderCount = group.count - 1;
      const keepNewestBtn = node(
        'button',
        t(`保留最新，选其余 ${olderCount} 个`, `Keep latest, select ${olderCount}`),
        'session-dup-keep-btn',
      ) as HTMLButtonElement;
      keepNewestBtn.type = 'button';
      keepNewestBtn.addEventListener('click', (event) => {
        event?.stopPropagation?.();
        homeUi.selectAllMatching = false;
        homeUi.selectOlderDuplicatesMatching = false;
        const sortedByUpdated = [...group.rows].sort((a, b) =>
          (b.updated ?? '').localeCompare(a.updated ?? ''),
        );
        const newestKey = sortedByUpdated[0]?.key;
        for (const entry of groupEntries) {
          if (entry.key === newestKey) homeUi.selectedHomeSessions.delete(entry.key);
          else homeUi.selectedHomeSessions.set(entry.key, entry);
        }
        homeUi.expandedDuplicateGroups.add(group.groupKey);
        renderHomeSummary();
      });
      headWrap.append(toggleBtn, titleSpan, countBadge, keepNewestBtn);
      titleCell.append(headWrap);

      groupRow.addEventListener('click', () => {
        toggleGroup();
      });

      const reqCell = node('td', String(group.totalRequests), 'session-num-col');
      const tokCell = node(
        'td',
        group.totalTokens > 0 ? formatTokens(group.totalTokens) : '—',
        'session-num-col',
      );
      const costCell = node(
        'td',
        group.costCovered > 0
          ? group.totalCost > 0 && group.totalCost < 0.0001
            ? '<$0.0001'
            : `$${group.totalCost.toFixed(4)}`
          : '—',
        'session-num-col',
      );
      const distinctModels = [
        ...new Set(group.rows.map((r) => r.model).filter((m): m is string => Boolean(m))),
      ];
      const modelLabelText =
        distinctModels.length === 0
          ? '—'
          : distinctModels.length === 1
            ? (distinctModels[0] ?? '—')
            : `${distinctModels[0]} +${distinctModels.length - 1}`;
      const modelCell = node('td', modelLabelText, 'session-model-col');
      if (distinctModels.length) modelCell.title = distinctModels.join(', ');
      const timeCell = node('td', '—', 'session-time-col');
      if (group.latestUpdated) {
        timeCell.dataset.updatedAt = group.latestUpdated;
        timeCell.title = new Date(group.latestUpdated).toLocaleString(locale());
      }

      const groupAgents = group.rows.map((item) => ({
        kind: resolveSessionAgent(item),
        ...(shouldShowAgentEnv(item.env)
          ? { env: item.env, ...(item.envDistro ? { envDistro: item.envDistro } : {}) }
          : {}),
      }));
      const agentCell = createSessionAgentCell(groupAgents);
      groupRow.append(
        selectCell,
        titleCell,
        agentCell,
        reqCell,
        tokCell,
        costCell,
        modelCell,
        timeCell,
      );
      list.append(groupRow);

      if (isExpanded) {
        const newestKey = [...group.rows].sort((a, b) =>
          (b.updated ?? '').localeCompare(a.updated ?? ''),
        )[0]?.key;
        for (const childData of group.rows) {
          list.append(
            buildSummaryRow(childData, {
              isGroupChild: true,
              isNewestInGroup: childData.key === newestKey,
              alreadyRegistered: true,
            }),
          );
        }
      }
    }
  } else {
    for (const data of homeState.rows ?? []) {
      list.append(buildSummaryRow(data));
    }
  }
  syncHomeSelectionControls();
  const isEmptyList = inDuplicateMode
    ? homeUi.homeDuplicateGroups.length === 0
    : !homeState.rows?.length;
  if (isEmptyList) {
    const row = node('tr');
    const modelLabelText = homeUi.sessionModelFilter
      ? formatSessionModelLabel(
          displayModel(homeUi.sessionModelFilter),
          displayProvider(homeUi.sessionProviderFilter),
        )
      : '';
    const workspaceLabelText = homeUi.sessionWorkspace
      ? workspaceFilterLabel(homeUi.sessionWorkspace)
      : '';
    const agentLabelText = homeUi.sessionAgentFilter
      ? agentFilterLabel(homeUi.sessionAgentFilter)
      : '';
    const modelWorkspaceScopeZh =
      modelLabelText && workspaceLabelText
        ? `位于路径「${workspaceLabelText}」且使用过模型「${modelLabelText}」`
        : '';
    const modelWorkspaceScopeEn =
      modelLabelText && workspaceLabelText
        ? `in workspace "${workspaceLabelText}" using model "${modelLabelText}"`
        : '';
    const pendingSuffixZh = '（会话列表仍在更新，稍后会自动刷新）';
    const pendingSuffixEn = ' (session list is still updating and will refresh automatically)';
    const activeQuickSpec =
      homeUi.homeView === 'active' ? quickFilterSpec(homeUi.sessionQuickFilter) : undefined;
    const activeEmptyText = activeQuickSpec
      ? homeState.rowsPending
        ? t(
            `${activeQuickSpec.emptyZh}${pendingSuffixZh}。`,
            `${activeQuickSpec.emptyEn}${pendingSuffixEn}.`,
          )
        : t(`${activeQuickSpec.emptyZh}。`, `${activeQuickSpec.emptyEn}.`)
      : homeUi.sessionQuery
        ? homeState.rowsPending
          ? t(`未找到匹配会话${pendingSuffixZh}。`, `No matching sessions found${pendingSuffixEn}.`)
          : t('未找到匹配该标题的会话。', 'No sessions matching that title.')
        : modelWorkspaceScopeZh
          ? homeState.rowsPending
            ? t(
                `未找到${modelWorkspaceScopeZh}的会话${pendingSuffixZh}。`,
                `No sessions found ${modelWorkspaceScopeEn}${pendingSuffixEn}.`,
              )
            : t(
                `未找到${modelWorkspaceScopeZh}的会话。`,
                `No sessions found ${modelWorkspaceScopeEn}.`,
              )
          : modelLabelText
            ? homeState.rowsPending
              ? t(
                  `未找到使用过模型「${modelLabelText}」的会话${pendingSuffixZh}。`,
                  `No sessions found using model "${modelLabelText}"${pendingSuffixEn}.`,
                )
              : t(
                  `未找到使用过模型「${modelLabelText}」的会话。`,
                  `No sessions found using model "${modelLabelText}".`,
                )
            : agentLabelText
              ? homeState.rowsPending
                ? t(
                    `未找到来自「${agentLabelText}」的会话${pendingSuffixZh}。`,
                    `No ${agentLabelText} sessions found${pendingSuffixEn}.`,
                  )
                : t(
                    `未找到来自「${agentLabelText}」的会话。`,
                    `No ${agentLabelText} sessions found.`,
                  )
              : workspaceLabelText
                ? homeState.rowsPending
                  ? t(
                      `该路径下暂无会话${pendingSuffixZh}。`,
                      `No sessions in this workspace${pendingSuffixEn}.`,
                    )
                  : t('该路径下暂无会话。', 'No sessions in this workspace.')
                : homeState.rowsPending
                  ? t(
                      '正在准备会话列表，稍后会自动更新。',
                      'Preparing session list; will update automatically.',
                    )
                  : t('暂无会话。', 'No sessions yet.');
    const cell = node(
      'td',
      homeUi.homeView === 'trash'
        ? homeUi.sessionQuery
          ? t('回收站中未找到匹配该标题的会话。', 'No trashed sessions matching that title.')
          : modelWorkspaceScopeZh
            ? t(
                `回收站中未找到${modelWorkspaceScopeZh}的会话。`,
                `No trashed sessions found ${modelWorkspaceScopeEn}.`,
              )
            : modelLabelText
              ? t(
                  `回收站中未找到使用过模型「${modelLabelText}」的会话。`,
                  `No trashed sessions found using model "${modelLabelText}".`,
                )
              : agentLabelText
                ? t(
                    `回收站中未找到来自「${agentLabelText}」的会话。`,
                    `No trashed ${agentLabelText} sessions found.`,
                  )
                : workspaceLabelText
                  ? t('回收站该路径下暂无会话。', 'No trashed sessions in this workspace.')
                  : t('回收站为空。', 'Trash is empty.')
        : activeEmptyText,
      'empty',
    );
    cell.setAttribute('colspan', '8');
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
    renderOverview([], [], true, [], 0);
    el('session-count').textContent = t('正在加载会话列表…', 'Loading sessions…');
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
    homeUi.homeSessionOrder.map((item, index) => [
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
    homeState.costError,
  );
  syncHomeViewControls();
  el('session-count').textContent = t(
    `${homeUi.homeSessionTotal} 个会话`,
    `${homeUi.homeSessionTotal} ${homeUi.homeSessionTotal === 1 ? 'session' : 'sessions'}`,
  );
  const list = el('sessions');
  list.replaceChildren();
  homeUi.homeSelectableEntries = [];
  homeUi.homeRowCheckboxes = new Map();
  homeUi.homeRowElements = new Map();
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
    homeUi.homeSelectableEntries.push(entry);
    homeUi.homeRowCheckboxes.set(rowKey, checkbox);
    homeUi.homeRowElements.set(rowKey, row);
    const checked = homeUi.selectedHomeSessions.has(rowKey);
    checkbox.checked = checked;
    if (checked) addClass(row, 'is-selected');
    checkbox.disabled = homeUi.homeSessionActionPending;
    checkbox.setAttribute(
      'aria-label',
      t(`选择会话 ${displayTitle}`, `Select session ${displayTitle}`),
    );
    const applySelection = (nextChecked: boolean) => {
      if (nextChecked) homeUi.selectedHomeSessions.set(rowKey, entry);
      else homeUi.selectedHomeSessions.delete(rowKey);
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
      badge.title = t(`工作目录：${fallbackCwd}`, `Workspace: ${fallbackCwd}`);
      title.append(badge);
    }
    const rowClient = items.map((item) => item.client).find(Boolean);
    markNoHistorySession(title, {
      client: rowClient,
      source,
      piCapture: items[0]?.piCapture,
      requests: items.length,
    });
    if (source && isolated.includes(source))
      title.append(
        node(
          'small',
          t(' · 来源冲突（归属不确定）', ' · Source conflict (ownership uncertain)'),
          'session-coverage',
        ),
      );
    else if (!source && isolated.some((item) => item.sessionId === id))
      title.append(
        node(
          'small',
          t(' · 实际请求归属不确定', ' · Request ownership uncertain'),
          'session-coverage',
        ),
      );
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
          : t('未知', 'Unknown'),
      'session-num-col',
    );
    tokenCell.title = totals.length
      ? t(
          `输入与输出之和；${totals.length}/${items.length} 次请求有完整用量，历史上下文重复计入。`,
          `Sum of input and output; ${totals.length}/${items.length} requests with complete usage, historical context counted per request.`,
        )
      : historyTotal === undefined
        ? t('没有可用的用量数据。', 'No usage data available.')
        : t(
            'pi 历史消息自报的用量之和：输入、输出、缓存读取与缓存写入，历史上下文重复计入。',
            'Self-reported usage from Pi history: input, output, cache reads and writes; historical context counted per turn.',
          );
    if (!totals.length && historyTotal !== undefined)
      tokenCell.append(
        node('small', t('pi 历史', 'Pi history'), 'session-coverage session-subline'),
      );
    else if (totals.length && totals.length < items.length)
      tokenCell.append(
        node(
          'small',
          t(`（${totals.length}/${items.length}）`, `(${totals.length}/${items.length})`),
          'session-coverage session-subline',
        ),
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
        node(
          'small',
          t(`${interrupted} 条残缺`, `${interrupted} incomplete`),
          'session-coverage session-subline',
        ),
      );
    if (typeof source?.replies === 'number' && source.replies > 0)
      requestCell.append(
        node(
          'small',
          t(
            `pi ${source.replies} 条回复`,
            `pi ${source.replies} ${source.replies === 1 ? 'reply' : 'replies'}`,
          ),
          'session-coverage session-subline',
        ),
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
        : t('未知', 'Unknown'),
      'session-num-col',
    );
    if (cost?.covered && cost.covered < cost.count)
      costCell.append(
        node(
          'small',
          t(`（${cost.covered}/${cost.count}）`, `(${cost.covered}/${cost.count})`),
          'session-coverage session-subline',
        ),
      );
    costCell.title = cost
      ? t(
          `${cost.covered}/${cost.count} 条记录有费用；按官方价格估算。`,
          `${cost.covered}/${cost.count} records priced; estimated from official pricing.`,
        )
      : t('费用数据暂不可用。', 'Cost data unavailable.');
    const fallbackModel = recentModel(items, source);
    const modelCell = node('td', fallbackModel ?? '—', 'session-model-col');
    if (fallbackModel) modelCell.title = fallbackModel;
    const time = updatedAt(rowData);
    const timeCell = node('td', '—', 'session-time-col');
    if (time) {
      timeCell.dataset.updatedAt = time.value;
      const date = new Date(time.time);
      if (Number.isFinite(date.getTime())) timeCell.title = date.toLocaleString(locale());
    }
    const agentCell = createSessionAgentCell([
      resolveSessionAgent({
        client: rowClient,
        source,
        piCapture: items[0]?.piCapture,
      }),
    ]);
    row.append(selectCell, title, agentCell, requestCell, tokenCell, costCell, modelCell, timeCell);
    list.append(row);
  }
  syncHomeSelectionControls();
  refreshSessionTimes();
  if (!rows.length) {
    const row = node('tr');
    const cell = node(
      'td',
      t(
        '暂无会话。使用 Context Loom 扩展运行 pi，响应结束后会自动显示。',
        'No sessions yet. Run pi with the Context Loom extension; sessions appear after a response finishes.',
      ),
      'empty',
    );
    cell.setAttribute('colspan', '8');
    row.append(cell);
    list.append(row);
  }
  renderSessionPagination();
}

homeUi.onRenderHomeList = renderHomeList;

export async function refreshHomeSessions(isCurrentSeq: () => boolean): Promise<void> {
  if (!homeState.pageReady) renderHomeList();
  const requestQuery = homeUi.sessionQuery;
  const requestView = homeUi.homeView;
  const requestWorkspace = homeUi.sessionWorkspace;
  const requestModel = homeUi.sessionModelFilter;
  const requestProvider = homeUi.sessionProviderFilter;
  const requestAgent = homeUi.sessionAgentFilter;
  const requestEnv = homeUi.sessionEnvFilter;
  const requestQuickFilter: HomeSessionQuickFilter =
    requestView === 'active' ? homeUi.sessionQuickFilter : '';
  const queryParam = requestQuery ? `&q=${encodeURIComponent(requestQuery)}` : '';
  const viewParam = requestView === 'trash' ? '&view=trash' : '';
  const cwdParam = requestWorkspace ? `&cwd=${encodeURIComponent(requestWorkspace)}` : '';
  const modelParam = requestModel ? `&model=${encodeURIComponent(requestModel)}` : '';
  const providerParam = requestProvider ? `&provider=${encodeURIComponent(requestProvider)}` : '';
  const filterParam = requestQuickFilter ? `&filter=${encodeURIComponent(requestQuickFilter)}` : '';
  const agentParam = requestAgent ? `&agent=${encodeURIComponent(requestAgent)}` : '';
  const envParam = requestEnv ? `&env=${encodeURIComponent(requestEnv)}` : '';
  const page = await api<{
    total: number;
    trashTotal?: number;
    activePiTotal?: number;
    trashPiTotal?: number;
    selectableTotal?: number;
    selectablePiTotal?: number;
    selectableDshTotal?: number;
    selectableHermesTotal?: number;
    selectableOpenCodeTotal?: number;
    selectableCodexTotal?: number;
    selectableOpenClawTotal?: number;
    selectableAntigravityTotal?: number;
    selectableLoomTotal?: number;
    duplicateGroupTotal?: number;
    duplicateSessionTotal?: number;
    olderDuplicateTotal?: number;
    olderDuplicatePiTotal?: number;
    olderDuplicateDshTotal?: number;
    olderDuplicateHermesTotal?: number;
    olderDuplicateOpenCodeTotal?: number;
    olderDuplicateCodexTotal?: number;
    olderDuplicateOpenClawTotal?: number;
    olderDuplicateAntigravityTotal?: number;
    olderDuplicateLoomTotal?: number;
    olderDuplicatePiOnlyGroupTotal?: number;
    olderDuplicatePiOnlyNewestPiTotal?: number;
    olderDuplicateLoomOnlyGroupTotal?: number;
    olderDuplicateLoomOnlyNewestPiTotal?: number;
    groups?: HomeDuplicateGroup[];
    workspaces?: HomeWorkspaceSummary[];
    availableAgents?: SessionAgentKind[];
    availableEnvs?: SessionEnvironmentKind[];
    availableAgentEnvs?: Partial<Record<SessionAgentKind, SessionEnvironmentKind[]>>;
    hostEnv?: 'wsl' | 'windows' | 'other';
    sources: PiSource[];
    records: Summary[];
    hidden: PiSource[];
    order?: { sessionId: string; sourceId: string | null }[];
    format?: string;
    rows?: HomeSessionRow[];
    stale?: boolean;
    pending?: number;
  }>(
    `/api/home/sessions?page=${homeUi.sessionPage}&limit=${sessionsPerPage}&sort=${homeUi.sessionSort}&dir=${homeUi.sessionDir}&format=summary${queryParam}${viewParam}${cwdParam}${modelParam}${providerParam}${filterParam}${agentParam}${envParam}`,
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
    const rawSelectableAgentTotals = extractPageAgentTotals(
      page as unknown as Record<string, unknown>,
      'selectable',
    );
    const rawOlderDuplicateAgentTotals = extractPageAgentTotals(
      page as unknown as Record<string, unknown>,
      'olderDuplicate',
    );
    const rawSelectablePi = getAgentTotal(rawSelectableAgentTotals, 'pi');
    const rawPiHistoryTotal =
      typeof page.activePiTotal === 'number' || typeof page.trashPiTotal === 'number'
        ? (typeof page.activePiTotal === 'number' ? page.activePiTotal : 0) +
          (typeof page.trashPiTotal === 'number' ? page.trashPiTotal : 0)
        : null;
    const rawSelectableLoom =
      typeof page.selectableLoomTotal === 'number'
        ? page.selectableLoomTotal
        : rawSelectablePi !== null
          ? Math.max(0, rawSelectable - rawSelectablePi)
          : null;
    const nextWorkspaces = Array.isArray(page.workspaces) ? page.workspaces : [];
    const fallbackAgentRows =
      Array.isArray(page.groups) && page.groups.length > 0
        ? page.groups.flatMap((group) => group.rows)
        : page.rows;
    const nextAvailableAgents = Array.isArray(page.availableAgents)
      ? normalizeAvailableAgents(page.availableAgents)
      : normalizeAvailableAgents(fallbackAgentRows.map((row) => resolveSessionAgent(row)));
    const nextAvailableEnvs: SessionEnvironmentKind[] = Array.isArray(page.availableEnvs)
      ? page.availableEnvs.filter(
          (item): item is SessionEnvironmentKind => item === 'windows' || item === 'wsl',
        )
      : [];
    const nextAvailableAgentEnvs: Partial<Record<SessionAgentKind, SessionEnvironmentKind[]>> = {};
    if (page.availableAgentEnvs && typeof page.availableAgentEnvs === 'object') {
      for (const [agentKey, rawEnvs] of Object.entries(page.availableAgentEnvs)) {
        if (!isSessionAgentFilter(agentKey) || agentKey === '' || !Array.isArray(rawEnvs)) continue;
        const filtered = rawEnvs.filter(
          (item): item is SessionEnvironmentKind => item === 'windows' || item === 'wsl',
        );
        if (filtered.length > 0) nextAvailableAgentEnvs[agentKey] = filtered;
      }
    }
    const nextHostEnv: 'wsl' | 'windows' | 'other' =
      page.hostEnv === 'wsl' || page.hostEnv === 'windows' ? page.hostEnv : 'other';
    const duplicateFilter =
      requestQuickFilter === 'duplicates' && Array.isArray(page.groups)
        ? applyPendingDuplicateGroups(
            page.groups,
            requestQuery,
            requestWorkspace,
            requestModel,
            requestProvider,
            requestAgent,
          )
        : null;
    const nextGroups = duplicateFilter?.groups ?? [];
    const duplicateBeforeStats =
      duplicateFilter && Array.isArray(page.groups) ? duplicateGroupStats(page.groups) : null;
    const duplicateAfterStats = duplicateFilter ? duplicateGroupStats(nextGroups) : null;
    const duplicateDelta =
      duplicateBeforeStats && duplicateAfterStats
        ? {
            groups: Math.max(0, duplicateBeforeStats.groups - duplicateAfterStats.groups),
            sessions: Math.max(0, duplicateBeforeStats.sessions - duplicateAfterStats.sessions),
            older: Math.max(0, duplicateBeforeStats.older - duplicateAfterStats.older),
            pi: Math.max(0, duplicateBeforeStats.pi - duplicateAfterStats.pi),
            loom: Math.max(0, duplicateBeforeStats.loom - duplicateAfterStats.loom),
            olderPi: Math.max(0, duplicateBeforeStats.olderPi - duplicateAfterStats.olderPi),
            olderLoom: Math.max(0, duplicateBeforeStats.olderLoom - duplicateAfterStats.olderLoom),
          }
        : { groups: 0, sessions: 0, older: 0, pi: 0, loom: 0, olderPi: 0, olderLoom: 0 };
    const duplicateDeletingAllOlder = Boolean(duplicateFilter?.deletingAllOlder);
    const duplicateFilterKey = allFilterKey(
      requestQuery,
      requestWorkspace,
      requestModel,
      requestProvider,
      'duplicates_older',
      requestAgent,
    );
    const duplicateSpansMultiplePages =
      (typeof page.duplicateGroupTotal === 'number' ? page.duplicateGroupTotal : page.total) >
      (Array.isArray(page.groups) ? page.groups.length : 0);
    const pageCollapse = Array.isArray(page.groups) ? duplicateCollapseStats(page.groups) : null;
    const fallbackCollapse = duplicateSpansMultiplePages ? null : pageCollapse;
    const pagePiOnlyGroupTotal =
      typeof page.olderDuplicatePiOnlyGroupTotal === 'number'
        ? page.olderDuplicatePiOnlyGroupTotal
        : (fallbackCollapse?.piOnlyGroups ?? 0);
    const pagePiOnlyNewestPiTotal =
      typeof page.olderDuplicatePiOnlyNewestPiTotal === 'number'
        ? page.olderDuplicatePiOnlyNewestPiTotal
        : (fallbackCollapse?.piOnlyNewestPi ?? 0);
    const pageLoomOnlyGroupTotal =
      typeof page.olderDuplicateLoomOnlyGroupTotal === 'number'
        ? page.olderDuplicateLoomOnlyGroupTotal
        : (fallbackCollapse?.loomOnlyGroups ?? 0);
    const pageLoomOnlyNewestPiTotal =
      typeof page.olderDuplicateLoomOnlyNewestPiTotal === 'number'
        ? page.olderDuplicateLoomOnlyNewestPiTotal
        : (fallbackCollapse?.loomOnlyNewestPi ?? 0);
    const duplicateCounts =
      requestQuickFilter === 'duplicates' && duplicateFilter && Array.isArray(page.groups)
        ? duplicatePendingCounts({
            groupTotal:
              typeof page.duplicateGroupTotal === 'number' ? page.duplicateGroupTotal : page.total,
            sessionTotal:
              typeof page.duplicateSessionTotal === 'number'
                ? page.duplicateSessionTotal
                : (duplicateBeforeStats?.sessions ??
                  nextGroups.reduce((sum, g) => sum + g.count, 0)),
            olderTotal:
              typeof page.olderDuplicateTotal === 'number'
                ? page.olderDuplicateTotal
                : (duplicateBeforeStats?.older ?? 0),
            olderPiTotal:
              typeof page.olderDuplicatePiTotal === 'number' ? page.olderDuplicatePiTotal : null,
            olderLoomTotal:
              typeof page.olderDuplicateLoomTotal === 'number'
                ? page.olderDuplicateLoomTotal
                : null,
            olderDuplicatePiOnlyGroupTotal: pagePiOnlyGroupTotal,
            olderDuplicatePiOnlyNewestPiTotal: pagePiOnlyNewestPiTotal,
            olderDuplicateLoomOnlyGroupTotal: pageLoomOnlyGroupTotal,
            olderDuplicateLoomOnlyNewestPiTotal: pageLoomOnlyNewestPiTotal,
            selectableTotal:
              typeof page.duplicateSessionTotal === 'number'
                ? page.duplicateSessionTotal
                : (duplicateBeforeStats?.sessions ??
                  nextGroups.reduce((sum, g) => sum + g.count, 0)),
            selectablePiTotal: rawSelectablePi,
            selectableLoomTotal: rawSelectableLoom,
            trashTotal: rawTrashTotal,
            trashFilterKey: allFilterKey(
              requestQuery,
              requestWorkspace,
              requestModel,
              requestProvider,
              '',
              requestAgent,
            ),
            deleting: pendingKindsFor(homeUi.pendingDeleteAllOps, duplicateFilterKey),
            deletingAllOlder: duplicateDeletingAllOlder,
            pageRemovedTotal: duplicateFilter.removed.total,
            pageDelta: duplicateDelta,
            extraSingleDelta: duplicateFilter.extraSingleDelta,
          })
        : null;
    const effective =
      requestQuickFilter === 'duplicates'
        ? duplicateCounts
          ? {
              rows: nextGroups.flatMap((group) => group.rows),
              total: duplicateCounts.groupTotal,
              trashTotal: duplicateCounts.trashTotal,
              selectableTotal: duplicateCounts.selectableTotal,
              selectablePiTotal: duplicateCounts.selectablePiTotal,
              selectableLoomTotal: duplicateCounts.selectableLoomTotal,
            }
          : {
              rows: nextGroups.flatMap((group) => group.rows),
              total: duplicateDeletingAllOlder
                ? 0
                : Math.max(
                    0,
                    (typeof page.duplicateGroupTotal === 'number'
                      ? page.duplicateGroupTotal
                      : page.total) - duplicateDelta.groups,
                  ),
              trashTotal:
                rawTrashTotal +
                (duplicateDeletingAllOlder
                  ? (page.olderDuplicateTotal ?? 0)
                  : (duplicateFilter?.removed.total ?? 0)),
              selectableTotal: duplicateDeletingAllOlder
                ? 0
                : Math.max(
                    0,
                    (typeof page.duplicateSessionTotal === 'number'
                      ? page.duplicateSessionTotal
                      : nextGroups.reduce((sum, g) => sum + g.count, 0)) - duplicateDelta.sessions,
                  ),
              selectablePiTotal:
                rawSelectablePi === null
                  ? null
                  : duplicateDeletingAllOlder
                    ? 0
                    : Math.max(0, rawSelectablePi - duplicateDelta.pi),
              selectableLoomTotal:
                rawSelectableLoom === null
                  ? null
                  : duplicateDeletingAllOlder
                    ? 0
                    : Math.max(0, rawSelectableLoom - duplicateDelta.loom),
            }
        : applyPendingHomeDeletes(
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
            requestQuickFilter,
            requestAgent,
          );
    const nextDuplicateSessionTotal =
      requestQuickFilter === 'duplicates' ? effective.selectableTotal : 0;
    const nextOlderDuplicateTotal =
      requestQuickFilter === 'duplicates'
        ? duplicateCounts
          ? duplicateCounts.olderTotal
          : duplicateDeletingAllOlder
            ? 0
            : typeof page.olderDuplicateTotal === 'number'
              ? Math.max(0, page.olderDuplicateTotal - duplicateDelta.older)
              : Math.max(0, nextDuplicateSessionTotal - effective.total)
        : 0;
    const nextOlderDuplicatePiTotal =
      requestQuickFilter === 'duplicates'
        ? duplicateCounts
          ? duplicateCounts.olderPiTotal
          : duplicateDeletingAllOlder
            ? rawSelectablePi === null
              ? null
              : 0
            : typeof page.olderDuplicatePiTotal === 'number'
              ? Math.max(0, page.olderDuplicatePiTotal - duplicateDelta.olderPi)
              : null
        : null;
    const nextOlderDuplicateLoomTotal =
      requestQuickFilter === 'duplicates'
        ? duplicateCounts
          ? duplicateCounts.olderLoomTotal
          : duplicateDeletingAllOlder
            ? rawSelectableLoom === null
              ? null
              : 0
            : typeof page.olderDuplicateLoomTotal === 'number'
              ? Math.max(0, page.olderDuplicateLoomTotal - duplicateDelta.olderLoom)
              : nextOlderDuplicatePiTotal !== null
                ? Math.max(0, nextOlderDuplicateTotal - nextOlderDuplicatePiTotal)
                : null
        : null;
    const pageCollapseAfter = Array.isArray(page.groups)
      ? duplicateCollapseStats(nextGroups)
      : { piOnlyGroups: 0, piOnlyNewestPi: 0, loomOnlyGroups: 0, loomOnlyNewestPi: 0 };
    const collapseBefore = pageCollapse ?? {
      piOnlyGroups: 0,
      piOnlyNewestPi: 0,
      loomOnlyGroups: 0,
      loomOnlyNewestPi: 0,
    };
    const collapsePageDelta = {
      piOnlyGroups: collapseBefore.piOnlyGroups - pageCollapseAfter.piOnlyGroups,
      piOnlyNewestPi: collapseBefore.piOnlyNewestPi - pageCollapseAfter.piOnlyNewestPi,
      loomOnlyGroups: collapseBefore.loomOnlyGroups - pageCollapseAfter.loomOnlyGroups,
      loomOnlyNewestPi: collapseBefore.loomOnlyNewestPi - pageCollapseAfter.loomOnlyNewestPi,
    };
    const pendingDeleting = pendingKindsFor(homeUi.pendingDeleteAllOps, duplicateFilterKey);
    const nextPiOnlyGroupTotal =
      requestQuickFilter !== 'duplicates'
        ? 0
        : duplicateCounts && pendingDeleting.pi
          ? 0
          : Math.max(
              0,
              pagePiOnlyGroupTotal - (duplicateCounts ? collapsePageDelta.piOnlyGroups : 0),
            );
    const nextPiOnlyNewestPiTotal =
      requestQuickFilter !== 'duplicates'
        ? 0
        : duplicateCounts && pendingDeleting.pi
          ? 0
          : Math.max(
              0,
              pagePiOnlyNewestPiTotal - (duplicateCounts ? collapsePageDelta.piOnlyNewestPi : 0),
            );
    const nextLoomOnlyGroupTotal =
      requestQuickFilter !== 'duplicates'
        ? 0
        : duplicateCounts && pendingDeleting.loom
          ? 0
          : Math.max(
              0,
              pageLoomOnlyGroupTotal - (duplicateCounts ? collapsePageDelta.loomOnlyGroups : 0),
            );
    const nextLoomOnlyNewestPiTotal =
      requestQuickFilter !== 'duplicates'
        ? 0
        : duplicateCounts && pendingDeleting.loom
          ? 0
          : Math.max(
              0,
              pageLoomOnlyNewestPiTotal -
                (duplicateCounts ? collapsePageDelta.loomOnlyNewestPi : 0),
            );
    const nextOlderDuplicateAgentTotals: AgentTotalMap =
      requestQuickFilter === 'duplicates'
        ? { ...rawOlderDuplicateAgentTotals, pi: nextOlderDuplicatePiTotal }
        : {};
    const nextSelectableAgentTotals: AgentTotalMap = {
      ...rawSelectableAgentTotals,
      pi: effective.selectablePiTotal,
    };
    const changed =
      JSON.stringify([
        homeState.rows,
        homeUi.homeDuplicateGroups,
        homeUi.homeDuplicateSessionTotal,
        homeUi.homeOlderDuplicateTotal,
        homeUi.homeOlderDuplicateAgentTotals,
        homeUi.homeOlderDuplicateLoomTotal,
        homeUi.homeOlderDuplicatePiOnlyGroupTotal,
        homeUi.homeOlderDuplicatePiOnlyNewestPiTotal,
        homeUi.homeOlderDuplicateLoomOnlyGroupTotal,
        homeUi.homeOlderDuplicateLoomOnlyNewestPiTotal,
        homeUi.homeSessionTotal,
        homeUi.homeTrashTotal,
        homeUi.homeSelectableTotal,
        homeUi.homeSelectableAgentTotals,
        homeUi.homeSelectableLoomTotal,
        homeUi.homePiHistoryTotal,
        homeUi.homeWorkspaces,
        homeUi.homeAvailableAgents,
        homeUi.homeAvailableEnvs,
        homeUi.homeAvailableAgentEnvs,
        homeUi.homeHostEnv,
        homeState.rowsStale,
        homeState.rowsPending,
        homeState.hiddenSources,
        homeUi.homeRenderedQuery,
        homeUi.homeRenderedView,
        homeUi.homeRenderedWorkspace,
        homeUi.homeRenderedModel,
        homeUi.homeRenderedProvider,
        homeUi.homeRenderedQuickFilter,
        homeUi.homeRenderedAgent,
        homeUi.homeRenderedEnv,
      ]) !==
      JSON.stringify([
        effective.rows,
        nextGroups,
        nextDuplicateSessionTotal,
        nextOlderDuplicateTotal,
        nextOlderDuplicateAgentTotals,
        nextOlderDuplicateLoomTotal,
        nextPiOnlyGroupTotal,
        nextPiOnlyNewestPiTotal,
        nextLoomOnlyGroupTotal,
        nextLoomOnlyNewestPiTotal,
        effective.total,
        effective.trashTotal,
        effective.selectableTotal,
        nextSelectableAgentTotals,
        effective.selectableLoomTotal,
        rawPiHistoryTotal,
        nextWorkspaces,
        nextAvailableAgents,
        nextAvailableEnvs,
        nextAvailableAgentEnvs,
        nextHostEnv,
        page.stale,
        page.pending,
        page.hidden ?? [],
        requestQuery,
        requestView,
        requestWorkspace,
        requestModel,
        requestProvider,
        requestQuickFilter,
        requestAgent,
        requestEnv,
      ]);
    homeState.rows = effective.rows;
    homeUi.homeDuplicateGroups = nextGroups;
    homeUi.homeDuplicateSessionTotal = nextDuplicateSessionTotal;
    homeUi.homeOlderDuplicateTotal = nextOlderDuplicateTotal;
    homeUi.homeOlderDuplicateAgentTotals = nextOlderDuplicateAgentTotals;
    homeUi.homeOlderDuplicateLoomTotal = nextOlderDuplicateLoomTotal;
    homeUi.homeOlderDuplicatePiOnlyGroupTotal = nextPiOnlyGroupTotal;
    homeUi.homeOlderDuplicatePiOnlyNewestPiTotal = nextPiOnlyNewestPiTotal;
    homeUi.homeOlderDuplicateLoomOnlyGroupTotal = nextLoomOnlyGroupTotal;
    homeUi.homeOlderDuplicateLoomOnlyNewestPiTotal = nextLoomOnlyNewestPiTotal;
    homeUi.homeSessionTotal = effective.total;
    homeUi.homeTrashTotal = effective.trashTotal;
    homeUi.homeSelectableTotal = effective.selectableTotal;
    homeUi.homeSelectableAgentTotals = nextSelectableAgentTotals;
    homeUi.homeSelectableLoomTotal = effective.selectableLoomTotal;
    homeUi.homePiHistoryTotal = rawPiHistoryTotal;
    homeUi.homeWorkspaces = nextWorkspaces;
    homeUi.homeAvailableAgents = nextAvailableAgents;
    homeUi.homeAvailableEnvs = nextAvailableEnvs;
    homeUi.homeAvailableAgentEnvs = nextAvailableAgentEnvs;
    homeUi.homeHostEnv = nextHostEnv;
    homeState.rowsStale = page.stale ?? false;
    homeState.rowsPending = page.pending ?? 0;
    homeState.hiddenSources = page.hidden ?? [];
    homeUi.homeRenderedQuery = requestQuery;
    homeUi.homeRenderedView = requestView;
    homeUi.homeRenderedWorkspace = requestWorkspace;
    homeUi.homeRenderedModel = requestModel;
    homeUi.homeRenderedProvider = requestProvider;
    homeUi.homeRenderedQuickFilter = requestQuickFilter;
    homeUi.homeRenderedAgent = requestAgent;
    homeUi.homeRenderedEnv = requestEnv;
    piState.sources = effective.rows.flatMap((row) => (row.source ? [row.source] : []));
    piState.sourcesAvailable = true;
    if (homeUi.sessionPage > Math.max(0, Math.ceil(effective.total / sessionsPerPage) - 1)) {
      homeUi.sessionPage = Math.max(0, Math.ceil(effective.total / sessionsPerPage) - 1);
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
  const totalChanged = homeUi.homeSessionTotal !== page.total || !piState.sourcesAvailable;
  homeUi.homeSessionTotal = page.total;
  const lastPage = Math.max(0, Math.ceil(homeUi.homeSessionTotal / sessionsPerPage) - 1);
  if (homeUi.sessionPage > lastPage) {
    homeUi.sessionPage = lastPage;
    void homeEnv.onRefresh();
    return;
  }
  const legacyAgents = normalizeAvailableAgents([
    ...page.records.map((item) =>
      resolveSessionAgent({
        client: item.client,
        piCapture: item.piCapture,
        sourceId: item.source === 'pi-history' || item.source === 'pi-offline' ? 'pi' : null,
      }),
    ),
    ...page.sources.map((source) => resolveSessionAgent({ source })),
  ]);
  const contentChanged =
    totalChanged ||
    JSON.stringify([
      piState.sources,
      homeEnv.getRecords(),
      homeState.hiddenSources,
      homeUi.homeAvailableAgents,
    ]) !== JSON.stringify([page.sources, page.records, page.hidden ?? [], legacyAgents]);
  const orderChanged = JSON.stringify(homeUi.homeSessionOrder) !== JSON.stringify(nextOrder);
  homeUi.homeSessionOrder = nextOrder;
  homeUi.homeAvailableAgents = legacyAgents;
  piState.sources = page.sources;
  homeState.hiddenSources = page.hidden ?? [];
  if (contentChanged) renderPiSync(piState.latestSyncStatus);
  piState.sourcesAvailable = true;
  piState.listKey = JSON.stringify(piState.sources);
  homeEnv.setRecords(page.records);
  if (contentChanged || orderChanged) renderHomeList();
  refreshSessionTimes();
}
