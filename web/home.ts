import {
  agentDisplayLabel,
  createSessionAgentCell,
  isSessionAgentFilter,
  resolveSessionAgent,
  type SessionAgentKind,
} from './agent-icon.js';
import { activeChartModelFilter, clearChartModelFilter, renderOverview } from './charts.js';
import {
  ApiResponseError,
  addClass,
  api,
  confirmDialog,
  el,
  newAbortController,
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
import { displayModel, displayProvider, displaySessionTitle, locale, t } from './i18n.js';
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
  HomeDuplicateGroup,
  HomeSelectionEntry,
  HomeSessionAgentFilter,
  HomeSessionDeleteKind,
  HomeSessionEnvFilter,
  HomeSessionQuickFilter,
  HomeSessionRow,
  HomeView,
  HomeWorkspaceSummary,
  PiSource,
  SessionEnvironmentKind,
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
  overviewHasCwd: boolean;
  overviewHasAgent: boolean;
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
  overviewHasCwd: false,
  overviewHasAgent: false,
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

interface ScopedOverviewEntry {
  totals: HomeCostTotal[];
  generatedAt: string | null;
  stale: boolean;
}
const scopedOverviewCache = new Map<string, ScopedOverviewEntry>();
let scopedOverviewSeq = 0;
let scopedOverviewController: AbortController | undefined;
let localFilteredOverviewMemo:
  | {
      source: HomeCostTotal[];
      workspace: string;
      agent: HomeSessionAgentFilter;
      result: HomeCostTotal[];
    }
  | undefined;

function overviewScopeKey(workspace: string, agent: HomeSessionAgentFilter): string {
  return `${workspace}\0${agent}`;
}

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
let sessionQuickFilter: HomeSessionQuickFilter = '';
let homeRenderedQuickFilter: HomeSessionQuickFilter = '';
let homeDuplicateGroups: HomeDuplicateGroup[] = [];
let homeDuplicateSessionTotal = 0;
let homeOlderDuplicateTotal = 0;
let homeOlderDuplicatePiTotal: number | null = null;
let homeOlderDuplicateDshTotal: number | null = null;
let homeOlderDuplicateHermesTotal: number | null = null;
let homeOlderDuplicateOpenCodeTotal: number | null = null;
let homeOlderDuplicateCodexTotal: number | null = null;
let homeOlderDuplicateOpenClawTotal: number | null = null;
let homeOlderDuplicateAntigravityTotal: number | null = null;
let homeOlderDuplicateLoomTotal: number | null = null;
let homeOlderDuplicatePiOnlyGroupTotal = 0;
let homeOlderDuplicatePiOnlyNewestPiTotal = 0;
let homeOlderDuplicateLoomOnlyGroupTotal = 0;
let homeOlderDuplicateLoomOnlyNewestPiTotal = 0;
const expandedDuplicateGroups = new Set<string>();
let homeGroupCheckboxes = new Map<string, { checkbox: HTMLInputElement; rowKeys: string[] }>();
let selectOlderDuplicatesMatching = false;
let sessionWorkspace = '';
let homeRenderedWorkspace = '';
let homeWorkspaces: HomeWorkspaceSummary[] = [];
let homeAvailableAgents: SessionAgentKind[] = [];
let homeAvailableEnvs: SessionEnvironmentKind[] = [];
let homeAvailableAgentEnvs: Partial<Record<SessionAgentKind, SessionEnvironmentKind[]>> = {};
let homeHostEnv: 'wsl' | 'windows' | 'other' = 'other';
let homeSessionTotal = 0;
let homeTrashTotal = 0;
let homeSelectableTotal = 0;
let homeSelectablePiTotal: number | null = null;
let homeSelectableDshTotal: number | null = null;
let homeSelectableHermesTotal: number | null = null;
let homeSelectableOpenCodeTotal: number | null = null;
let homeSelectableCodexTotal: number | null = null;
let homeSelectableOpenClawTotal: number | null = null;
let homeSelectableAntigravityTotal: number | null = null;
let homeSelectableLoomTotal: number | null = null;
let homePiHistoryTotal: number | null = null;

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
let sessionAgentFilter: HomeSessionAgentFilter = '';
let homeRenderedAgent: HomeSessionAgentFilter = '';
let sessionEnvFilter: HomeSessionEnvFilter = '';
let homeRenderedEnv: HomeSessionEnvFilter = '';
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

const quickFilterSpecs: ReadonlyArray<{
  key: Exclude<HomeSessionQuickFilter, ''>;
  id: string;
  label: () => string;
  scopeZh: string;
  scopeEn: string;
  emptyZh: string;
  emptyEn: string;
}> = [
  {
    key: 'duplicates',
    id: 'quick-filter-duplicates',
    label: () => t('重复标题', 'Duplicate Titles'),
    scopeZh: '重复标题中的',
    scopeEn: 'in "Duplicate Titles"',
    emptyZh: '当前没有标题重复的会话',
    emptyEn: 'No duplicate-title sessions found',
  },
  {
    key: 'dead_workspace',
    id: 'quick-filter-dead-workspace',
    label: () => t('失效/临时目录', 'Missing / Temp Dir'),
    scopeZh: '「失效/临时目录」中的',
    scopeEn: 'in "Missing / Temp Dir"',
    emptyZh: '当前没有位于失效或临时目录的会话',
    emptyEn: 'No sessions in missing or temporary directories',
  },
  {
    key: 'empty_failed',
    id: 'quick-filter-empty-failed',
    label: () => t('空/中断会话', 'Empty / Interrupted'),
    scopeZh: '「空/中断会话」中的',
    scopeEn: 'in "Empty / Interrupted"',
    emptyZh: '当前没有空会话或报错中断的会话',
    emptyEn: 'No empty or interrupted sessions found',
  },
  {
    key: 'subagent',
    id: 'quick-filter-subagent',
    label: () => t('子代理/自动任务', 'Subagent / Auto'),
    scopeZh: '「子代理/自动任务」中的',
    scopeEn: 'in "Subagent / Auto"',
    emptyZh: '当前没有子代理或自动任务会话',
    emptyEn: 'No subagent or automated sessions found',
  },
  {
    key: 'stale_30d',
    id: 'quick-filter-stale-30d',
    label: () => t('30 天前', '> 30d Old'),
    scopeZh: '「30 天前」的',
    scopeEn: 'older than 30 days',
    emptyZh: '当前没有超过 30 天未更新的会话',
    emptyEn: 'No sessions older than 30 days',
  },
  {
    key: 'stale_90d',
    id: 'quick-filter-stale-90d',
    label: () => t('90 天前', '> 90d Old'),
    scopeZh: '「90 天前」的',
    scopeEn: 'older than 90 days',
    emptyZh: '当前没有超过 90 天未更新的会话',
    emptyEn: 'No sessions older than 90 days',
  },
];

function quickFilterSpec(key: HomeSessionQuickFilter) {
  return quickFilterSpecs.find((spec) => spec.key === key);
}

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

export function invalidateHomeSnapshot(): void {
  homeState.snapshotRevision++;
  homeState.costTotals = null;
  homeState.costStale = false;
  homeState.overviewHasCwd = false;
  homeState.overviewHasAgent = false;
  scopedOverviewCache.clear();
  localFilteredOverviewMemo = undefined;
  scopedOverviewController?.abort();
  scopedOverviewController = undefined;
}

function renderSessionModelFilterChip(): void {
  const { sessionModelFilterChip } = controls();
  if (!sessionModelFilter) {
    sessionModelFilterChip.hidden = true;
    sessionModelFilterChip.replaceChildren();
    return;
  }
  const label = formatSessionModelLabel(
    displayModel(sessionModelFilter),
    displayProvider(sessionProviderFilter),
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
  if (nextModel === sessionModelFilter && nextProvider === sessionProviderFilter) return;
  sessionModelFilter = nextModel;
  sessionProviderFilter = nextProvider;
  selectAllMatching = false;
  selectOlderDuplicatesMatching = false;
  selectedHomeSessions.clear();
  sessionPage = 0;
  renderSessionModelFilterChip();
  syncHomeSelectionControls();
  if (homeEnv.getSessionId() === null) void homeEnv.onRefresh();
}

const homeAgentOrder: readonly SessionAgentKind[] = [
  'pi',
  'dsh',
  'hermes',
  'claude-code',
  'codex',
  'opencode',
  'openclaw',
  'antigravity',
  'gemini-cli',
  'proxy',
];
const homeAgentOrderIndex = new Map<SessionAgentKind, number>(
  homeAgentOrder.map((agent, index) => [agent, index]),
);

function normalizeAvailableAgents(values: Iterable<unknown>): SessionAgentKind[] {
  const unique = new Set<SessionAgentKind>();
  for (const value of values) {
    if (typeof value === 'string' && isSessionAgentFilter(value) && value !== '') {
      unique.add(value);
    }
  }
  return [...unique].sort(
    (a, b) =>
      (homeAgentOrderIndex.get(a) ?? Number.MAX_SAFE_INTEGER) -
      (homeAgentOrderIndex.get(b) ?? Number.MAX_SAFE_INTEGER),
  );
}

function agentFilterOptionLabel(agent: SessionAgentKind): string {
  switch (agent) {
    case 'pi':
      return 'Pi';
    case 'dsh':
      return 'DSH';
    case 'hermes':
      return 'Hermes';
    case 'claude-code':
      return 'Claude Code';
    case 'codex':
      return 'Codex';
    case 'opencode':
      return 'OpenCode';
    case 'openclaw':
      return 'OpenClaw';
    case 'antigravity':
      return 'Antigravity';
    case 'gemini-cli':
      return 'Gemini CLI';
    case 'proxy':
      return t('代理', 'Proxy');
  }
}

function agentFilterLabel(agent: HomeSessionAgentFilter): string {
  return agentDisplayLabel(agent);
}

function envShortLabel(env: SessionEnvironmentKind): string {
  return env === 'windows' ? 'Win' : 'WSL';
}

function envFullLabel(env: SessionEnvironmentKind): string {
  return env === 'windows' ? 'Windows' : 'WSL';
}

function shouldShowAgentEnv(
  rowEnv: SessionEnvironmentKind | undefined,
): rowEnv is SessionEnvironmentKind {
  if (rowEnv !== 'windows' && rowEnv !== 'wsl') return false;
  return (
    homeAvailableEnvs.length > 1 ||
    sessionEnvFilter !== '' ||
    (homeHostEnv !== 'other' && rowEnv !== homeHostEnv)
  );
}

function currentAgentSelectValue(): string {
  if (sessionAgentFilter && sessionEnvFilter) {
    return `${sessionAgentFilter}@${sessionEnvFilter}`;
  }
  if (sessionAgentFilter) return sessionAgentFilter;
  if (sessionEnvFilter) return `env:${sessionEnvFilter}`;
  return '';
}

function parseAgentSelectValue(raw: string): {
  agent: HomeSessionAgentFilter;
  env: HomeSessionEnvFilter;
} {
  if (!raw) return { agent: '', env: '' };
  if (raw === 'env:windows') return { agent: '', env: 'windows' };
  if (raw === 'env:wsl') return { agent: '', env: 'wsl' };
  const at = raw.indexOf('@');
  if (at > 0) {
    const agentPart = raw.slice(0, at);
    const envPart = raw.slice(at + 1);
    if (
      isSessionAgentFilter(agentPart) &&
      agentPart !== '' &&
      (envPart === 'windows' || envPart === 'wsl')
    ) {
      return { agent: agentPart, env: envPart };
    }
  }
  if (isSessionAgentFilter(raw)) {
    return { agent: raw, env: '' };
  }
  return { agent: '', env: '' };
}

function renderAgentFilterControl(): void {
  const { sessionAgentSelect } = controls();
  if (!sessionAgentSelect) return;
  const crossEnvActive = homeAvailableEnvs.length > 1 || sessionEnvFilter !== '';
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
    for (const env of homeAvailableEnvs) {
      pushOption(`env:${env}`, envFullLabel(env));
    }
  }

  for (const agent of homeAvailableAgents) {
    const baseLabel = agentFilterOptionLabel(agent);
    const agentEnvs = homeAvailableAgentEnvs[agent] ?? [];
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
      sessionAgentFilter && sessionEnvFilter
        ? `${agentFilterOptionLabel(sessionAgentFilter)} · ${envShortLabel(sessionEnvFilter)}`
        : sessionAgentFilter
          ? agentFilterOptionLabel(sessionAgentFilter)
          : sessionEnvFilter
            ? envFullLabel(sessionEnvFilter)
            : selectedValue;
    pushOption(selectedValue, fallbackLabel);
  }

  sessionAgentSelect.replaceChildren(...options);
  sessionAgentSelect.value = selectedValue;
  const isFiltered = Boolean(sessionAgentFilter || sessionEnvFilter);
  const filterDesc =
    sessionAgentFilter && sessionEnvFilter
      ? `${agentFilterLabel(sessionAgentFilter)} (${envFullLabel(sessionEnvFilter)})`
      : sessionAgentFilter
        ? agentFilterLabel(sessionAgentFilter)
        : sessionEnvFilter
          ? envFullLabel(sessionEnvFilter)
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
  const totalCount = homeWorkspaces.reduce((sum, item) => sum + item.count, 0);
  const options: HTMLOptionElement[] = [];
  const allOption = node(
    'option',
    totalCount > 0
      ? t(`全部路径 (${totalCount})`, `All Workspaces (${totalCount})`)
      : t('全部路径', 'All Workspaces'),
  );
  allOption.value = '';
  options.push(allOption);
  let selectedFound = sessionWorkspace === '';
  for (const item of homeWorkspaces) {
    const value = item.cwd ?? noWorkspaceFilter;
    if (value === sessionWorkspace) selectedFound = true;
    const label = item.cwd ?? t('未记录路径', 'No Workspace');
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
    : t('全部路径', 'All Workspaces');
}

function syncHomeViewControls(): void {
  const { homeViewActiveButton, homeViewTrashButton, sessionQuickFiltersBar, quickFilterButtons } =
    controls();
  homeViewActiveButton.setAttribute('aria-pressed', String(homeView === 'active'));
  homeViewTrashButton.setAttribute('aria-pressed', String(homeView === 'trash'));
  homeViewActiveButton.textContent = t('会话', 'Sessions');
  homeViewTrashButton.textContent =
    homeTrashTotal > 0
      ? t(`回收站 (${homeTrashTotal})`, `Trash (${homeTrashTotal})`)
      : t('回收站', 'Trash');
  if (sessionQuickFiltersBar) {
    sessionQuickFiltersBar.hidden = homeView !== 'active';
  }
  for (const spec of quickFilterSpecs) {
    const button = quickFilterButtons.get(spec.key);
    if (!button) continue;
    const active = homeView === 'active' && sessionQuickFilter === spec.key;
    button.setAttribute('aria-pressed', String(active));
    const baseLabel = spec.label();
    button.textContent =
      active && homeSessionTotal > 0 ? `${baseLabel} (${homeSessionTotal})` : baseLabel;
  }
}

function setHomeView(next: HomeView): void {
  if (homeView === next) return;
  homeView = next;
  if (next !== 'active') {
    sessionQuickFilter = '';
    homeDuplicateGroups = [];
    homeDuplicateSessionTotal = 0;
    homeOlderDuplicateTotal = 0;
    homeOlderDuplicatePiTotal = null;
    homeOlderDuplicateDshTotal = null;
    homeOlderDuplicateHermesTotal = null;
    homeOlderDuplicateLoomTotal = null;
    homeOlderDuplicatePiOnlyGroupTotal = 0;
    homeOlderDuplicatePiOnlyNewestPiTotal = 0;
    homeOlderDuplicateLoomOnlyGroupTotal = 0;
    homeOlderDuplicateLoomOnlyNewestPiTotal = 0;
    expandedDuplicateGroups.clear();
  }
  selectAllMatching = false;
  selectOlderDuplicatesMatching = false;
  selectedHomeSessions.clear();
  sessionPage = 0;
  syncHomeViewControls();
  syncHomeSelectionControls();
  void homeEnv.onRefresh();
}

function toggleQuickFilter(next: HomeSessionQuickFilter): void {
  const target: HomeSessionQuickFilter = sessionQuickFilter === next ? '' : next;
  if (target === sessionQuickFilter) return;
  sessionQuickFilter = target;
  selectAllMatching = false;
  selectOlderDuplicatesMatching = false;
  selectedHomeSessions.clear();
  expandedDuplicateGroups.clear();
  sessionPage = 0;
  syncHomeViewControls();
  syncHomeSelectionControls();
  void homeEnv.onRefresh();
}

function pageOlderDuplicateEntries(): HomeSelectionEntry[] {
  const entryByKey = new Map(homeSelectableEntries.map((item) => [item.key, item]));
  const older: HomeSelectionEntry[] = [];
  for (const group of homeDuplicateGroups) {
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
  if (selectedHomeSessions.size !== older.length) return false;
  return older.every((item) => selectedHomeSessions.has(item.key));
}

function toggleSelectAllOlderDuplicates(): void {
  if (homeSessionActionPending || homeView !== 'active' || sessionQuickFilter !== 'duplicates') {
    return;
  }
  const olderTotal = homeOlderDuplicateTotal;
  if (olderTotal <= 0) return;
  const spansMultiplePages = homeSessionTotal > homeDuplicateGroups.length;
  const alreadyActive = spansMultiplePages
    ? selectOlderDuplicatesMatching
    : isPageOlderDuplicatesSelected();
  selectAllMatching = false;
  if (alreadyActive) {
    selectOlderDuplicatesMatching = false;
    selectedHomeSessions.clear();
    syncHomeSelectionControls();
    return;
  }
  selectedHomeSessions.clear();
  for (const entry of pageOlderDuplicateEntries()) {
    selectedHomeSessions.set(entry.key, entry);
  }
  selectOlderDuplicatesMatching = spansMultiplePages;
  for (const group of homeDuplicateGroups) {
    expandedDuplicateGroups.add(group.groupKey);
  }
  renderHomeSummary();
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
  quickFilter: HomeSessionQuickFilter = '',
  agent: HomeSessionAgentFilter = '',
): {
  rows: HomeSessionRow[];
  total: number;
  trashTotal: number;
  selectableTotal: number;
  selectablePiTotal: number | null;
  selectableLoomTotal: number | null;
} {
  const filterKey = allFilterKey(query, workspace, model, provider, quickFilter, agent);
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

function duplicateGroupStats(groups: HomeDuplicateGroup[]): {
  groups: number;
  sessions: number;
  older: number;
  pi: number;
  loom: number;
  olderPi: number;
  olderLoom: number;
} {
  let sessions = 0;
  let pi = 0;
  let older = 0;
  let olderPi = 0;
  for (const group of groups) {
    sessions += group.rows.length;
    for (const [index, row] of group.rows.entries()) {
      const isPi = row.source?.status === 'available';
      if (isPi) pi++;
      if (index > 0) {
        older++;
        if (isPi) olderPi++;
      }
    }
  }
  return {
    groups: groups.length,
    sessions,
    older,
    pi,
    loom: Math.max(0, sessions - pi),
    olderPi,
    olderLoom: Math.max(0, older - olderPi),
  };
}

function duplicateCollapseStats(groups: HomeDuplicateGroup[]): {
  piOnlyGroups: number;
  piOnlyNewestPi: number;
  loomOnlyGroups: number;
  loomOnlyNewestPi: number;
} {
  let piOnlyGroups = 0;
  let piOnlyNewestPi = 0;
  let loomOnlyGroups = 0;
  let loomOnlyNewestPi = 0;
  for (const group of groups) {
    if (group.rows.length < 2) continue;
    const newestPi = group.rows[0]?.source?.status === 'available';
    const older = group.rows.slice(1);
    if (older.every((row) => row.source?.status === 'available')) {
      piOnlyGroups++;
      if (newestPi) piOnlyNewestPi++;
    } else if (older.every((row) => row.source?.status !== 'available')) {
      loomOnlyGroups++;
      if (newestPi) loomOnlyNewestPi++;
    }
  }
  return { piOnlyGroups, piOnlyNewestPi, loomOnlyGroups, loomOnlyNewestPi };
}

function applyPendingDuplicateGroups(
  groups: HomeDuplicateGroup[],
  query: string,
  workspace: string,
  model: string,
  provider: string,
  agent: HomeSessionAgentFilter = '',
): {
  groups: HomeDuplicateGroup[];
  removed: { total: number; pi: number; loom: number };
  deletingAllOlder: boolean;
  extraSingleDelta: {
    groups: number;
    sessions: number;
    older: number;
    olderPi: number;
    olderLoom: number;
    pi: number;
    loom: number;
    removed: number;
  };
} {
  const emptyExtra = {
    groups: 0,
    sessions: 0,
    older: 0,
    olderPi: 0,
    olderLoom: 0,
    pi: 0,
    loom: 0,
    removed: 0,
  };
  const filterKey = allFilterKey(query, workspace, model, provider, 'duplicates_older', agent);
  const deleting = pendingKindsFor(pendingDeleteAllOps, filterKey);
  const deletingOlder = deleting.loom || deleting.pi;
  const deletingAllOlder = deleting.loom && deleting.pi;
  if (!pendingHomeDeletes.size && !deletingOlder) {
    return {
      groups,
      removed: { total: 0, pi: 0, loom: 0 },
      deletingAllOlder: false,
      extraSingleDelta: emptyExtra,
    };
  }
  const rebuildGroup = (group: HomeDuplicateGroup, rows: HomeSessionRow[]): HomeDuplicateGroup => {
    let totalRequests = 0;
    let totalTokens = 0;
    let totalCost = 0;
    let costCovered = 0;
    let latestUpdated: string | null = null;
    for (const row of rows) {
      totalRequests += row.requests;
      totalTokens += row.tokens ?? 0;
      if (row.cost.covered > 0) {
        totalCost += row.cost.amount;
        costCovered += row.cost.covered;
      }
      if (row.updated && (!latestUpdated || row.updated > latestUpdated))
        latestUpdated = row.updated;
    }
    return {
      ...group,
      rows,
      count: rows.length,
      totalRequests,
      totalTokens,
      totalCost,
      costCovered,
      latestUpdated,
    };
  };
  let removedTotal = 0;
  let removedPi = 0;
  let removedLoom = 0;
  let extraSingleRemoved = 0;
  const bulkOnlyGroups: HomeDuplicateGroup[] = [];
  const nextGroups: HomeDuplicateGroup[] = [];
  for (const group of groups) {
    const newest = [...group.rows].sort(
      (a, b) => (b.updated ?? '').localeCompare(a.updated ?? '') || a.key.localeCompare(b.key),
    )[0];
    const bulkRows: HomeSessionRow[] = [];
    const rows: HomeSessionRow[] = [];
    for (const row of group.rows) {
      const isPi = row.source?.status === 'available';
      const removedByBulk =
        deletingOlder && row.key !== newest?.key && (isPi ? deleting.pi : deleting.loom);
      const removedBySingle = pendingHomeDeletes.has(row.key);
      if (!removedByBulk) bulkRows.push(row);
      if (removedByBulk || removedBySingle) {
        removedTotal++;
        if (isPi) removedPi++;
        else removedLoom++;
        if (!removedByBulk && removedBySingle) extraSingleRemoved++;
        continue;
      }
      rows.push(row);
    }
    if (bulkRows.length >= 2) bulkOnlyGroups.push(rebuildGroup(group, bulkRows));
    if (rows.length >= 2) nextGroups.push(rebuildGroup(group, rows));
  }
  const extraSingleDelta =
    deletingOlder && !deletingAllOlder && extraSingleRemoved > 0
      ? (() => {
          const bulkStats = duplicateGroupStats(bulkOnlyGroups);
          const finalStats = duplicateGroupStats(nextGroups);
          return {
            groups: Math.max(0, bulkStats.groups - finalStats.groups),
            sessions: Math.max(0, bulkStats.sessions - finalStats.sessions),
            older: Math.max(0, bulkStats.older - finalStats.older),
            olderPi: Math.max(0, bulkStats.olderPi - finalStats.olderPi),
            olderLoom: Math.max(0, bulkStats.olderLoom - finalStats.olderLoom),
            pi: Math.max(0, bulkStats.pi - finalStats.pi),
            loom: Math.max(0, bulkStats.loom - finalStats.loom),
            removed: extraSingleRemoved,
          };
        })()
      : emptyExtra;
  return {
    groups: nextGroups,
    removed: { total: removedTotal, pi: removedPi, loom: removedLoom },
    deletingAllOlder,
    extraSingleDelta,
  };
}

function adjustedActiveTrashTotal(rawTrashTotal: number, filterKey: string): number {
  const purgingTrash = pendingKindsFor(pendingPurgeAllOps, filterKey);
  const purgedAllCount = pendingPurgeAllOps
    .filter((op) => op.filterKey === filterKey)
    .reduce((sum, op) => sum + (op.count ?? 0), 0);
  return Math.max(
    0,
    rawTrashTotal -
      (purgingTrash.loom && purgingTrash.pi && purgedAllCount === 0
        ? rawTrashTotal
        : purgedAllCount) -
      pendingTrashPurges.size,
  );
}

function duplicatePendingCounts(input: {
  groupTotal: number;
  sessionTotal: number;
  olderTotal: number;
  olderPiTotal: number | null;
  olderLoomTotal: number | null;
  olderDuplicatePiOnlyGroupTotal: number;
  olderDuplicatePiOnlyNewestPiTotal: number;
  olderDuplicateLoomOnlyGroupTotal: number;
  olderDuplicateLoomOnlyNewestPiTotal: number;
  selectableTotal: number;
  selectablePiTotal: number | null;
  selectableLoomTotal: number | null;
  trashTotal: number;
  trashFilterKey?: string;
  deleting: { loom: boolean; pi: boolean };
  deletingAllOlder: boolean;
  pageRemovedTotal: number;
  pageDelta: {
    groups: number;
    sessions: number;
    older: number;
    olderPi: number;
    olderLoom: number;
    pi: number;
    loom: number;
  };
  extraSingleDelta?: {
    groups: number;
    sessions: number;
    older: number;
    olderPi: number;
    olderLoom: number;
    pi: number;
    loom: number;
    removed: number;
  };
}): {
  groupTotal: number;
  sessionTotal: number;
  olderTotal: number;
  olderPiTotal: number | null;
  olderLoomTotal: number | null;
  selectableTotal: number;
  selectablePiTotal: number | null;
  selectableLoomTotal: number | null;
  trashTotal: number;
} {
  const {
    groupTotal,
    sessionTotal,
    olderTotal,
    olderPiTotal,
    olderLoomTotal,
    olderDuplicatePiOnlyGroupTotal,
    olderDuplicatePiOnlyNewestPiTotal,
    olderDuplicateLoomOnlyGroupTotal,
    olderDuplicateLoomOnlyNewestPiTotal,
    selectableTotal,
    selectablePiTotal,
    selectableLoomTotal,
    trashTotal: rawTrashTotal,
    trashFilterKey,
    deleting,
    deletingAllOlder,
    pageRemovedTotal,
    pageDelta,
    extraSingleDelta,
  } = input;
  const baseTrashTotal =
    trashFilterKey !== undefined
      ? adjustedActiveTrashTotal(rawTrashTotal, trashFilterKey)
      : Math.max(0, rawTrashTotal - pendingTrashPurges.size);
  if (deletingAllOlder) {
    return {
      groupTotal: 0,
      sessionTotal: 0,
      olderTotal: 0,
      olderPiTotal: olderPiTotal === null ? null : 0,
      olderLoomTotal: olderLoomTotal === null ? null : 0,
      selectableTotal: 0,
      selectablePiTotal: selectablePiTotal === null ? null : 0,
      selectableLoomTotal: selectableLoomTotal === null ? null : 0,
      trashTotal: baseTrashTotal + olderTotal,
    };
  }
  const deletingOneOlder = deleting.loom || deleting.pi;
  if (!deletingOneOlder) {
    return {
      groupTotal: Math.max(0, groupTotal - pageDelta.groups),
      sessionTotal: Math.max(0, sessionTotal - pageDelta.sessions),
      olderTotal: Math.max(0, olderTotal - pageDelta.older),
      olderPiTotal: olderPiTotal === null ? null : Math.max(0, olderPiTotal - pageDelta.olderPi),
      olderLoomTotal:
        olderLoomTotal === null ? null : Math.max(0, olderLoomTotal - pageDelta.olderLoom),
      selectableTotal: Math.max(0, selectableTotal - pageDelta.sessions),
      selectablePiTotal:
        selectablePiTotal === null ? null : Math.max(0, selectablePiTotal - pageDelta.pi),
      selectableLoomTotal:
        selectableLoomTotal === null ? null : Math.max(0, selectableLoomTotal - pageDelta.loom),
      trashTotal: baseTrashTotal + pageRemovedTotal,
    };
  }
  const extra = extraSingleDelta ?? {
    groups: 0,
    sessions: 0,
    older: 0,
    olderPi: 0,
    olderLoom: 0,
    pi: 0,
    loom: 0,
    removed: 0,
  };
  const fallbackOlder = deleting.pi ? pageDelta.olderPi : pageDelta.olderLoom;
  const globalOlder = deleting.pi
    ? (olderPiTotal ?? fallbackOlder)
    : (olderLoomTotal ?? fallbackOlder);
  const removedOlder = Math.max(0, globalOlder);
  const collapseGroups = Math.max(
    0,
    deleting.pi ? olderDuplicatePiOnlyGroupTotal : olderDuplicateLoomOnlyGroupTotal,
  );
  const collapseNewestPi = Math.max(
    0,
    Math.min(
      collapseGroups,
      deleting.pi ? olderDuplicatePiOnlyNewestPiTotal : olderDuplicateLoomOnlyNewestPiTotal,
    ),
  );
  const collapseNewestLoom = Math.max(0, collapseGroups - collapseNewestPi);
  const nextSession = Math.max(0, sessionTotal - removedOlder - collapseGroups - extra.sessions);
  return {
    groupTotal: Math.max(0, groupTotal - collapseGroups - extra.groups),
    sessionTotal: nextSession,
    olderTotal: Math.max(0, olderTotal - removedOlder - extra.older),
    olderPiTotal:
      olderPiTotal === null ? null : deleting.pi ? 0 : Math.max(0, olderPiTotal - extra.olderPi),
    olderLoomTotal:
      olderLoomTotal === null
        ? null
        : deleting.loom
          ? 0
          : Math.max(0, olderLoomTotal - extra.olderLoom),
    selectableTotal: nextSession,
    selectablePiTotal:
      selectablePiTotal === null
        ? null
        : Math.max(
            0,
            selectablePiTotal - (deleting.pi ? removedOlder : 0) - collapseNewestPi - extra.pi,
          ),
    selectableLoomTotal:
      selectableLoomTotal === null
        ? null
        : Math.max(
            0,
            selectableLoomTotal -
              (deleting.loom ? removedOlder : 0) -
              collapseNewestLoom -
              extra.loom,
          ),
    trashTotal: baseTrashTotal + removedOlder + extra.removed,
  };
}

function syncHomeSelectionControls(): void {
  const {
    selectAllSessions,
    restoreSessionsButton,
    deleteSessionsButton,
    sessionSelectionHint,
    selectOlderDuplicatesButton,
  } = controls();
  const selectableKeys = new Set(homeSelectableEntries.map((item) => item.key));
  for (const key of [...selectedHomeSessions.keys()]) {
    if (!selectableKeys.has(key)) selectedHomeSessions.delete(key);
  }
  const pageTotal = homeSelectableEntries.length;
  const allTotal = Math.max(homeSelectableTotal, pageTotal);
  const inDuplicateMode = homeView === 'active' && sessionQuickFilter === 'duplicates';
  const hasMorePages = !inDuplicateMode && allTotal > pageTotal;
  if (inDuplicateMode && selectAllMatching) selectAllMatching = false;
  if ((!inDuplicateMode || homeOlderDuplicateTotal <= 0) && selectOlderDuplicatesMatching) {
    selectOlderDuplicatesMatching = false;
  }
  if (selectAllMatching && allTotal === 0) selectAllMatching = false;
  if (selectAllMatching) {
    for (const item of homeSelectableEntries) selectedHomeSessions.set(item.key, item);
  }
  const pageSelected = selectedHomeSessions.size;
  const pageAllSelected = pageTotal > 0 && pageSelected === pageTotal;
  const effectiveSelected = selectOlderDuplicatesMatching
    ? homeOlderDuplicateTotal
    : selectAllMatching
      ? allTotal
      : pageSelected;
  selectAllSessions.disabled = allTotal === 0 || homeSessionActionPending;
  selectAllSessions.checked = selectAllMatching || pageAllSelected;
  selectAllSessions.indeterminate =
    !selectAllMatching &&
    (selectOlderDuplicatesMatching || (pageSelected > 0 && pageSelected < pageTotal));
  if (selectAllMatching) addClass(selectAllSessions, 'is-select-all-matching');
  else removeClass(selectAllSessions, 'is-select-all-matching');
  if (selectOlderDuplicatesButton) {
    const showGlobalKeepLatest = inDuplicateMode && homeOlderDuplicateTotal > 0;
    selectOlderDuplicatesButton.hidden = !showGlobalKeepLatest;
    selectOlderDuplicatesButton.disabled = !showGlobalKeepLatest || homeSessionActionPending;
    const spansMultiplePages = homeSessionTotal > homeDuplicateGroups.length;
    const olderSelected = spansMultiplePages
      ? selectOlderDuplicatesMatching
      : isPageOlderDuplicatesSelected();
    selectOlderDuplicatesButton.setAttribute('aria-pressed', String(olderSelected));
    selectOlderDuplicatesButton.textContent = t(
      `全选旧重复，每组保留最新 (${homeOlderDuplicateTotal})`,
      `Select older duplicates, keep latest (${homeOlderDuplicateTotal})`,
    );
  }
  const hasScopeFilter = Boolean(
    sessionQuery ||
      sessionWorkspace ||
      sessionModelFilter ||
      sessionProviderFilter ||
      sessionAgentFilter ||
      sessionEnvFilter ||
      (homeView === 'active' && sessionQuickFilter !== ''),
  );
  const scopeLabel = hasScopeFilter ? t('全部匹配', 'all matching') : t('全部', 'all');
  const scopeTitleLabel = hasScopeFilter ? t('全部匹配', 'All Matching') : t('全部', 'All');
  const selectAllLabel = selectAllMatching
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
  if (selectOlderDuplicatesMatching) {
    sessionSelectionHint.hidden = false;
    sessionSelectionHint.textContent = t(
      `已选全部 ${homeSessionTotal} 组中的 ${homeOlderDuplicateTotal} 个旧重复会话（每组保留最新）`,
      `Selected ${homeOlderDuplicateTotal} older duplicate sessions across all ${homeSessionTotal} groups (keeping latest in each)`,
    );
  } else if (selectAllMatching) {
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
    const showRestore = homeView === 'trash' && effectiveSelected > 0;
    restoreSessionsButton.hidden = !showRestore;
    restoreSessionsButton.disabled = !showRestore || homeSessionActionPending;
    restoreSessionsButton.textContent = selectAllMatching
      ? t(
          `恢复${scopeLabel} (${effectiveSelected})`,
          `Restore ${scopeTitleLabel} (${effectiveSelected})`,
        )
      : effectiveSelected > 0
        ? t(`恢复所选 (${effectiveSelected})`, `Restore Selected (${effectiveSelected})`)
        : t('恢复所选', 'Restore Selected');
  }
  deleteSessionsButton.hidden = effectiveSelected === 0;
  deleteSessionsButton.disabled = effectiveSelected === 0 || homeSessionActionPending;
  const actionVerb = homeView === 'trash' ? t('永久清空', 'Purge') : t('删除', 'Delete');
  deleteSessionsButton.textContent = selectOlderDuplicatesMatching
    ? t(
        `${actionVerb}全部旧重复 (${effectiveSelected})`,
        `${actionVerb} Older Duplicates (${effectiveSelected})`,
      )
    : selectAllMatching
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
  for (const { checkbox, rowKeys } of homeGroupCheckboxes.values()) {
    const selectedInGroup = rowKeys.filter(
      (key) => selectAllMatching || selectedHomeSessions.has(key),
    ).length;
    checkbox.checked = rowKeys.length > 0 && selectedInGroup === rowKeys.length;
    checkbox.indeterminate = selectedInGroup > 0 && selectedInGroup < rowKeys.length;
    checkbox.disabled = homeSessionActionPending;
  }
}

async function deleteSelectedHomeSessions(): Promise<void> {
  if (homeSessionActionPending) return;
  // 冻结打开确认框时的筛选范围，避免确认期间搜索防抖或筛选变化扩大提交范围。
  const scope = {
    view: homeView,
    query: sessionQuery,
    workspace: sessionWorkspace,
    model: sessionModelFilter,
    provider: sessionProviderFilter,
    quickFilter: sessionQuickFilter,
    agent: sessionAgentFilter,
  };
  const isTrashPurge = scope.view === 'trash';
  const isOlderDuplicatesAll =
    !isTrashPurge &&
    scope.quickFilter === 'duplicates' &&
    selectOlderDuplicatesMatching &&
    homeOlderDuplicateTotal > 0;
  const allTotal = isOlderDuplicatesAll
    ? homeOlderDuplicateTotal
    : Math.max(homeSelectableTotal, homeSelectableEntries.length);
  const isAllMatching = isOlderDuplicatesAll || (selectAllMatching && allTotal > 0);
  const chosen = [...selectedHomeSessions.values()];
  const count = isAllMatching ? allTotal : chosen.length;
  if (!count) return;
  const allBreakdown = isOlderDuplicatesAll
    ? homeOlderDuplicatePiTotal !== null && homeOlderDuplicateLoomTotal !== null
      ? { piCount: homeOlderDuplicatePiTotal, loomOnlyCount: homeOlderDuplicateLoomTotal }
      : null
    : isAllMatching && homeSelectablePiTotal !== null && homeSelectableLoomTotal !== null
      ? { piCount: homeSelectablePiTotal, loomOnlyCount: homeSelectableLoomTotal }
      : null;
  const availablePiCount = isAllMatching
    ? (allBreakdown?.piCount ?? null)
    : chosen.filter((item) => item.hasPiHistory).length;
  const selectedPureDshCount = isAllMatching
    ? isOlderDuplicatesAll
      ? (homeOlderDuplicateDshTotal ?? 0)
      : (homeSelectableDshTotal ?? 0)
    : chosen.filter(
        (item) =>
          item.hasDshHistory === true &&
          !item.hasHermesHistory &&
          !item.hasOpenCodeHistory &&
          !item.hasCodexHistory &&
          !item.hasOpenClawHistory &&
          !item.hasAntigravityHistory,
      ).length;
  const selectedHermesCount = isAllMatching
    ? isOlderDuplicatesAll
      ? (homeOlderDuplicateHermesTotal ?? 0)
      : (homeSelectableHermesTotal ?? 0)
    : chosen.filter((item) => item.hasHermesHistory === true).length;
  const selectedOpenCodeCount = isAllMatching
    ? isOlderDuplicatesAll
      ? (homeOlderDuplicateOpenCodeTotal ?? 0)
      : (homeSelectableOpenCodeTotal ?? 0)
    : chosen.filter((item) => item.hasOpenCodeHistory === true).length;
  const selectedCodexCount = isAllMatching
    ? isOlderDuplicatesAll
      ? (homeOlderDuplicateCodexTotal ?? 0)
      : (homeSelectableCodexTotal ?? 0)
    : chosen.filter((item) => item.hasCodexHistory === true).length;
  const selectedOpenClawCount = isAllMatching
    ? isOlderDuplicatesAll
      ? (homeOlderDuplicateOpenClawTotal ?? 0)
      : (homeSelectableOpenClawTotal ?? 0)
    : chosen.filter((item) => item.hasOpenClawHistory === true).length;
  const selectedAntigravityCount = isAllMatching
    ? isOlderDuplicatesAll
      ? (homeOlderDuplicateAntigravityTotal ?? 0)
      : (homeSelectableAntigravityTotal ?? 0)
    : chosen.filter((item) => item.hasAntigravityHistory === true).length;
  const hasAllLocalCounts = isOlderDuplicatesAll
    ? homeOlderDuplicateDshTotal !== null ||
      homeOlderDuplicateHermesTotal !== null ||
      homeOlderDuplicateOpenCodeTotal !== null ||
      homeOlderDuplicateCodexTotal !== null ||
      homeOlderDuplicateOpenClawTotal !== null ||
      homeOlderDuplicateAntigravityTotal !== null
    : homeSelectableDshTotal !== null ||
      homeSelectableHermesTotal !== null ||
      homeSelectableOpenCodeTotal !== null ||
      homeSelectableCodexTotal !== null ||
      homeSelectableOpenClawTotal !== null ||
      homeSelectableAntigravityTotal !== null;
  const availableDshCount = isAllMatching
    ? hasAllLocalCounts
      ? selectedPureDshCount +
        selectedHermesCount +
        selectedOpenCodeCount +
        selectedCodexCount +
        selectedOpenClawCount +
        selectedAntigravityCount
      : null
    : chosen.filter((item) => item.hasDshHistory === true).length;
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
  let archivePiFiles = false;
  let archiveDshFiles = false;
  const displayedModelLabel = scope.model
    ? formatSessionModelLabel(displayModel(scope.model), displayProvider(scope.provider))
    : '';
  const activeSpec = scope.view === 'active' ? quickFilterSpec(scope.quickFilter) : undefined;
  const displayedAgentLabel = scope.agent ? agentFilterLabel(scope.agent) : '';
  const filterScopeText = [
    scope.workspace ? `路径「${workspaceFilterLabel(scope.workspace)}」中` : '',
    displayedAgentLabel ? `来自「${displayedAgentLabel}」的` : '',
    displayedModelLabel ? `使用过模型「${displayedModelLabel}」的` : '',
    scope.query ? `匹配「${scope.query}」的` : '',
    isOlderDuplicatesAll
      ? '重复标题中保留最新后的旧'
      : activeSpec && activeSpec.key !== 'duplicates'
        ? activeSpec.scopeZh
        : '',
  ].join('');
  const filterScopePartsEn = [
    scope.workspace ? `in workspace "${workspaceFilterLabel(scope.workspace)}"` : '',
    displayedAgentLabel ? `from ${displayedAgentLabel}` : '',
    displayedModelLabel ? `using model "${displayedModelLabel}"` : '',
    scope.query ? `matching "${scope.query}"` : '',
    isOlderDuplicatesAll
      ? '(older duplicates, keeping latest per title)'
      : activeSpec && activeSpec.key !== 'duplicates'
        ? activeSpec.scopeEn
        : '',
  ].filter(Boolean);
  const filterScopeSuffixEn = filterScopePartsEn.length ? ` ${filterScopePartsEn.join(' ')}` : '';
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
      ? t(
          `（含 Pi 历史 ${allBreakdown.piCount} 条，Loom 独占 ${allBreakdown.loomOnlyCount} 条）`,
          ` (${allBreakdown.piCount} with Pi history, ${allBreakdown.loomOnlyCount} Loom-only)`,
        )
      : '';
  const buildTargetPhrase = (kind: HomeSessionDeleteKind, selectedCount: number | null) => {
    if (isAllMatching) {
      if (kind === 'all') {
        return t(
          `${filterScopeText}全部 ${count} 个会话`,
          `all ${count} ${count === 1 ? 'session' : 'sessions'}${filterScopeSuffixEn}`,
        );
      }
      const kindLabelZh = kind === 'loom' ? 'Loom 独占会话' : '含 Pi 历史会话';
      const kindLabelEn =
        kind === 'loom'
          ? selectedCount === 1
            ? 'Loom-only session'
            : 'Loom-only sessions'
          : selectedCount === 1
            ? 'session with Pi history'
            : 'sessions with Pi history';
      return t(
        `${filterScopeText}${selectedCount !== null ? ` ${selectedCount} 个` : '所有'}${kindLabelZh}`,
        `${selectedCount !== null ? `${selectedCount} ` : 'all '}${kindLabelEn}${filterScopeSuffixEn}`,
      );
    }
    if (kind === 'all') {
      return isTrashPurge
        ? t(
            `选中的 ${count} 个回收站会话`,
            `${count} selected trashed ${count === 1 ? 'session' : 'sessions'}`,
          )
        : t(`选中的 ${count} 个会话`, `${count} selected ${count === 1 ? 'session' : 'sessions'}`);
    }
    const kindLabelZh = kind === 'loom' ? 'Loom 独占会话' : '含 Pi 历史会话';
    const n = selectedCount ?? 0;
    const kindLabelEn =
      kind === 'loom'
        ? n === 1
          ? 'Loom-only session'
          : 'Loom-only sessions'
        : n === 1
          ? 'session with Pi history'
          : 'sessions with Pi history';
    return t(`选中的 ${n} 个${kindLabelZh}`, `${n} selected ${kindLabelEn}`);
  };
  const buildFirstStep = (): ConfirmDialogStep => {
    const state = resolveCategoryState();
    const optionFields = showCategoryOptions
      ? {
          optionsTitle: isTrashPurge
            ? t('按类型选择要永久清空的会话', 'Select session types to permanently purge')
            : t('按类型选择要移入回收站的会话', 'Select session types to move to Trash'),
          options: [
            {
              id: 'loom',
              label: t('Loom 独占会话', 'Loom-only sessions'),
              count: availableLoomCount,
              checked: categoryChoice.loom,
            },
            {
              id: 'pi',
              label: t('含 Pi 历史会话', 'Sessions with Pi history'),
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
        title: isTrashPurge
          ? t('永久清空回收站', 'Permanently Purge Trash')
          : t('移入回收站', 'Move to Trash'),
        message: isTrashPurge
          ? t(
              '请至少勾选一种要永久清空的会话类型。',
              'Please select at least one session type to permanently purge.',
            )
          : t(
              '请至少勾选一种要移入回收站的会话类型。',
              'Please select at least one session type to move to Trash.',
            ),
        ...optionFields,
        confirmLabel: isAllMatching
          ? t('下一步', 'Next')
          : isTrashPurge
            ? t('永久清空', 'Purge Permanently')
            : t('移入回收站', 'Move to Trash'),
        confirmDisabled: true,
        tone: 'danger',
      };
    }
    const details: string[] = [];
    if (isTrashPurge) {
      if (state.includeLoom) {
        details.push(
          state.selectedLoomCount !== null
            ? t(
                `${state.selectedLoomCount} 个 Loom 独占会话的数据将被永久删除，无法恢复。`,
                `Data for ${state.selectedLoomCount} Loom-only ${state.selectedLoomCount === 1 ? 'session' : 'sessions'} will be permanently deleted and cannot be recovered.`,
              )
            : t(
                'Loom 独占会话的数据将被永久删除，无法恢复。',
                'Data for Loom-only sessions will be permanently deleted and cannot be recovered.',
              ),
        );
      }
      if (state.includePi) {
        details.push(
          state.selectedPiCount !== null
            ? t(
                `${state.selectedPiCount} 个含 Pi 历史的会话将从回收站永久移除（若已托管 Pi 会话文件，将一并永久删除；未托管的磁盘原文件不受影响）。`,
                `${state.selectedPiCount} ${state.selectedPiCount === 1 ? 'session' : 'sessions'} with Pi history will be permanently removed from Trash (any archived Pi files in Loom Trash will also be deleted; untouched original Pi files on disk remain intact).`,
              )
            : t(
                '含 Pi 历史的会话将从回收站永久移除（若已托管 Pi 会话文件，将一并永久删除；未托管的磁盘原文件不受影响）。',
                'Sessions with Pi history will be permanently removed from Trash (any archived Pi files in Loom Trash will also be deleted; untouched original Pi files on disk remain intact).',
              ),
        );
      }
      details.push(
        t(
          '汇总页中的历史费用统计将继续永久保留。',
          'Historical cost totals in the overview will continue to be preserved permanently.',
        ),
      );
      const prefix = isAllMatching ? '回收站中' : '';
      return {
        title: t('永久清空回收站', 'Permanently Purge Trash'),
        message: t(
          `确定永久清空${prefix}${buildTargetPhrase(state.kind, state.selectedCount)}？${buildBreakdownSuffix(state.kind)}`,
          `Permanently purge ${buildTargetPhrase(state.kind, state.selectedCount)}${isAllMatching ? ' from Trash' : ''}?${buildBreakdownSuffix(state.kind)}`,
        ),
        ...optionFields,
        details,
        confirmLabel: isAllMatching ? t('下一步', 'Next') : t('永久清空', 'Purge Permanently'),
        tone: 'danger',
      };
    }
    if (state.includeLoom) {
      details.push(
        state.selectedLoomCount !== null
          ? isAllMatching
            ? t(
                `${state.selectedLoomCount} 个 Loom 独占会话将在回收站保留 ${trashRetentionDays} 天，期间可双击恢复，到期后自动彻底清理。`,
                `${state.selectedLoomCount} Loom-only ${state.selectedLoomCount === 1 ? 'session' : 'sessions'} will stay in Trash for ${trashRetentionDays} days (double-click to restore) before automatic permanent cleanup.`,
              )
            : t(
                `${state.selectedLoomCount} 个 Loom 独占会话将移入回收站保留 ${trashRetentionDays} 天，期间可双击恢复，到期自动清理。`,
                `${state.selectedLoomCount} Loom-only ${state.selectedLoomCount === 1 ? 'session' : 'sessions'} will be moved to Trash for ${trashRetentionDays} days (double-click to restore) before automatic cleanup.`,
              )
          : t(
              `Loom 独占会话将在回收站保留 ${trashRetentionDays} 天，期间可双击恢复，到期后自动彻底清理。`,
              `Loom-only sessions will stay in Trash for ${trashRetentionDays} days (double-click to restore) before automatic permanent cleanup.`,
            ),
      );
    }
    if (state.includePi) {
      if (archivePiFiles) {
        details.push(
          state.selectedPiCount !== null
            ? t(
                `${state.selectedPiCount} 个含 Pi 历史的会话将把原始 .jsonl 文件压缩转存到 Loom 回收站并从 Pi 目录移走，${trashRetentionDays} 天内可在回收站双击原位恢复，到期自动彻底清理。`,
                `Original .jsonl files for ${state.selectedPiCount} ${state.selectedPiCount === 1 ? 'session' : 'sessions'} with Pi history will be archived into Loom Trash and removed from Pi's directory; double-click in Trash within ${trashRetentionDays} days to restore in place.`,
              )
            : t(
                `含 Pi 历史的会话将把原始 .jsonl 文件压缩转存到 Loom 回收站并从 Pi 目录移走，${trashRetentionDays} 天内可在回收站双击原位恢复，到期自动彻底清理。`,
                `Original .jsonl files for sessions with Pi history will be archived into Loom Trash and removed from Pi's directory; double-click in Trash within ${trashRetentionDays} days to restore in place.`,
              ),
        );
        details.push(
          t(
            '正在 Pi 进程中运行的会话会被自动拦截并提示无法删除，请先关闭或切换该会话。',
            'Sessions currently open in a running Pi process are automatically blocked from deletion; close or switch away from them in Pi first.',
          ),
        );
      } else {
        details.push(
          state.selectedPiCount !== null
            ? t(
                `${state.selectedPiCount} 个含 Pi 历史的会话将清除 Loom 本地存储（不删除磁盘 Pi 历史文件），${trashRetentionDays} 天内可双击从 Pi 历史恢复。`,
                `${state.selectedPiCount} ${state.selectedPiCount === 1 ? 'session' : 'sessions'} with Pi history will clear local Loom storage (Pi history files on disk remain intact); double-click within ${trashRetentionDays} days to restore from Pi history.`,
              )
            : t(
                `含 Pi 历史的会话将清除 Loom 本地存储（不删除磁盘 Pi 历史文件），${trashRetentionDays} 天内可双击从 Pi 历史恢复。`,
                `Sessions with Pi history will clear local Loom storage (Pi history files on disk remain intact); double-click within ${trashRetentionDays} days to restore from Pi history.`,
              ),
        );
      }
    }
    const hasArchivableDsh =
      !isTrashPurge && state.includeLoom && availableDshCount !== null && availableDshCount > 0;
    const hasArchivablePi = !isTrashPurge && state.includePi;
    const isHermesOnlyLocal =
      selectedHermesCount > 0 &&
      selectedPureDshCount === 0 &&
      selectedOpenCodeCount === 0 &&
      selectedCodexCount === 0 &&
      selectedOpenClawCount === 0 &&
      selectedAntigravityCount === 0;
    const isOpenCodeOnlyLocal =
      selectedOpenCodeCount > 0 &&
      selectedPureDshCount === 0 &&
      selectedHermesCount === 0 &&
      selectedCodexCount === 0 &&
      selectedOpenClawCount === 0 &&
      selectedAntigravityCount === 0;
    const isCodexOnlyLocal =
      selectedCodexCount > 0 &&
      selectedPureDshCount === 0 &&
      selectedHermesCount === 0 &&
      selectedOpenCodeCount === 0 &&
      selectedOpenClawCount === 0 &&
      selectedAntigravityCount === 0;
    const isOpenClawOnlyLocal =
      selectedOpenClawCount > 0 &&
      selectedPureDshCount === 0 &&
      selectedHermesCount === 0 &&
      selectedOpenCodeCount === 0 &&
      selectedCodexCount === 0 &&
      selectedAntigravityCount === 0;
    const isAntigravityOnlyLocal =
      selectedAntigravityCount > 0 &&
      selectedPureDshCount === 0 &&
      selectedHermesCount === 0 &&
      selectedOpenCodeCount === 0 &&
      selectedCodexCount === 0 &&
      selectedOpenClawCount === 0;
    const isDshOnlyLocal =
      selectedHermesCount === 0 &&
      selectedOpenCodeCount === 0 &&
      selectedCodexCount === 0 &&
      selectedOpenClawCount === 0 &&
      selectedAntigravityCount === 0;
    if (hasArchivableDsh && archiveDshFiles) {
      if (isDshOnlyLocal) {
        details.push(
          t(
            `${availableDshCount} 个 DSH 本地会话目录将压缩转存到 Loom 回收站并从 DSH 目录移走，${trashRetentionDays} 天内可在回收站双击原位恢复，到期自动彻底清理。`,
            `Local DSH session directories for ${availableDshCount} ${availableDshCount === 1 ? 'session' : 'sessions'} will be archived into Loom Trash and removed from DSH's directory; double-click in Trash within ${trashRetentionDays} days to restore in place.`,
          ),
        );
        details.push(
          t(
            '正在 DSH 进程中运行的会话会被自动拦截并提示无法删除，请先关闭该会话。',
            'Sessions currently active in a running DSH process are automatically blocked from deletion; close them in DSH first.',
          ),
        );
      } else if (isHermesOnlyLocal) {
        details.push(
          t(
            `${selectedHermesCount} 个 Hermes 会话将在彻底清空回收站或 ${trashRetentionDays} 天到期时通过官方 hermes sessions delete 命令同步删除，期间可在回收站无损恢复。`,
            `${selectedHermesCount} Hermes ${selectedHermesCount === 1 ? 'session' : 'sessions'} will be deleted via the official hermes sessions delete CLI when permanently purged or after ${trashRetentionDays} days; restore losslessly from Trash until then.`,
          ),
        );
        details.push(
          t(
            '正在 Hermes 进程中运行的会话会被自动拦截并保留在回收站中，请先结束当前对话轮次。',
            'Sessions with active turns in Hermes are automatically blocked and kept in Trash until the turn finishes.',
          ),
        );
      } else if (isOpenCodeOnlyLocal) {
        details.push(
          t(
            `${selectedOpenCodeCount} 个 OpenCode 会话将在彻底清空回收站或 ${trashRetentionDays} 天到期时通过官方 opencode session delete 命令同步删除，期间可在回收站无损恢复。`,
            `${selectedOpenCodeCount} OpenCode ${selectedOpenCodeCount === 1 ? 'session' : 'sessions'} will be deleted via the official opencode session delete CLI when permanently purged or after ${trashRetentionDays} days; restore losslessly from Trash until then.`,
          ),
        );
        details.push(
          t(
            '移入回收站时不会修改 opencode.db；若删除失败将保留在回收站中并提示错误原因。',
            'OpenCode opencode.db stays untouched while in Trash; failed CLI purges keep the entry in Trash and report the error.',
          ),
        );
      } else if (isCodexOnlyLocal) {
        details.push(
          t(
            `${selectedCodexCount} 个 Codex 会话将在彻底清空回收站或 ${trashRetentionDays} 天到期时通过官方 codex delete --force 命令同步删除，期间可在回收站无损恢复。`,
            `${selectedCodexCount} Codex ${selectedCodexCount === 1 ? 'session' : 'sessions'} will be deleted via the official codex delete --force CLI when permanently purged or after ${trashRetentionDays} days; restore losslessly from Trash until then.`,
          ),
        );
        details.push(
          t(
            '移入回收站时不会修改 ~/.codex 文件或 state_5.sqlite；若删除失败将保留在回收站中并提示错误原因。',
            'Codex ~/.codex rollouts and state_5.sqlite stay untouched while in Trash; failed CLI purges keep the entry in Trash and report the error.',
          ),
        );
      } else if (isOpenClawOnlyLocal) {
        details.push(
          t(
            `${selectedOpenClawCount} 个 OpenClaw 会话将在彻底清空回收站或 ${trashRetentionDays} 天到期时通过官方 openclaw sessions delete 命令同步删除，期间可在回收站无损恢复。`,
            `${selectedOpenClawCount} OpenClaw ${selectedOpenClawCount === 1 ? 'session' : 'sessions'} will be deleted via the official openclaw sessions delete CLI when permanently purged or after ${trashRetentionDays} days; restore losslessly from Trash until then.`,
          ),
        );
        details.push(
          t(
            '移入回收站时不会修改 ~/.openclaw 文件；若删除失败将保留在回收站中并提示错误原因。',
            'OpenClaw ~/.openclaw files stay untouched while in Trash; failed CLI purges keep the entry in Trash and report the error.',
          ),
        );
      } else if (isAntigravityOnlyLocal) {
        details.push(
          t(
            `${selectedAntigravityCount} 个 Antigravity 会话将在彻底清空回收站或 ${trashRetentionDays} 天到期时通过官方 agy conversations clean --yes 命令同步删除，期间可在回收站无损恢复。`,
            `${selectedAntigravityCount} Antigravity ${selectedAntigravityCount === 1 ? 'session' : 'sessions'} will be deleted via the official agy conversations clean --yes CLI when permanently purged or after ${trashRetentionDays} days; restore losslessly from Trash until then.`,
          ),
        );
        details.push(
          t(
            '移入回收站时不会修改 ~/.gemini/antigravity-cli 文件；官方 CLI 删除仅支持 Antigravity CLI 会话，若删除失败将保留在回收站中并提示错误原因。',
            'Antigravity ~/.gemini/antigravity-cli files stay untouched while in Trash; official CLI deletion applies to Antigravity CLI sessions and failed purges keep the entry in Trash with the error surfaced.',
          ),
        );
      } else {
        details.push(
          t(
            `${availableDshCount} 个本地 Agent 会话将联动清理：DSH 目录将压缩转存到回收站（${trashRetentionDays} 天内可原位恢复）；Hermes / OpenCode / Codex / OpenClaw / Antigravity 会话将在彻底清空回收站或 ${trashRetentionDays} 天到期时通过各自官方 CLI 同步删除。`,
            `${availableDshCount} local agent ${availableDshCount === 1 ? 'session' : 'sessions'} will also be cleaned: DSH directories are archived into Trash (restorable in place for ${trashRetentionDays} days); Hermes / OpenCode / Codex / OpenClaw / Antigravity sessions are deleted via their official CLIs when permanently purged or after ${trashRetentionDays} days.`,
          ),
        );
        details.push(
          t(
            '正在运行中的会话会被自动拦截并提示无法删除，请先关闭该会话。',
            'Sessions currently active in a running agent process are automatically blocked from deletion; close them first.',
          ),
        );
      }
    }
    const extraOption =
      hasArchivablePi && hasArchivableDsh
        ? {
            id: 'archive-pi-files',
            label: isDshOnlyLocal
              ? t(
                  '同时移走 Pi / DSH 本地会话文件（转存至 Loom 回收站，7 天内可原位恢复）',
                  'Also move local Pi / DSH session files into Loom Trash (restorable in place for 7 days)',
                )
              : t(
                  '同时清理 Pi 及本地 Agent 会话（7 天内可在回收站恢复）',
                  'Also delete local Pi and agent sessions (restorable from Trash for 7 days)',
                ),
            hint: isDshOnlyLocal
              ? t(
                  '正在 Pi 或 DSH 进程中运行的会话会被直接拦截并提示无法删除。',
                  'Sessions currently active in a running Pi or DSH process will be blocked automatically.',
                )
              : t(
                  '正在运行中的会话会被拦截；Hermes / OpenCode / Codex / OpenClaw / Antigravity 会话在彻底清空回收站或到期时调用官方 CLI 删除。',
                  'Active sessions are blocked; Hermes / OpenCode / Codex / OpenClaw / Antigravity sessions are deleted via their official CLI on permanent purge or expiry.',
                ),
            checked: archivePiFiles || archiveDshFiles,
            onToggle: (checked: boolean) => {
              archivePiFiles = checked;
              archiveDshFiles = checked;
            },
          }
        : hasArchivablePi
          ? {
              id: 'archive-pi-files',
              label: t(
                '同时移走 Pi 本地会话文件（转存至 Loom 回收站，7 天内可原位恢复）',
                'Also move local Pi session files into Loom Trash (restorable in place for 7 days)',
              ),
              hint: t(
                '正在 Pi 进程中运行的会话会被直接拦截并提示无法删除。',
                'Sessions currently active in a running Pi process will be blocked automatically.',
              ),
              checked: archivePiFiles,
              onToggle: (checked: boolean) => {
                archivePiFiles = checked;
              },
            }
          : hasArchivableDsh
            ? {
                id: 'archive-dsh-files',
                label: isDshOnlyLocal
                  ? t(
                      '同时移走 DSH 本地会话目录（转存至 Loom 回收站，7 天内可原位恢复）',
                      'Also move local DSH session directories into Loom Trash (restorable in place for 7 days)',
                    )
                  : isHermesOnlyLocal
                    ? t(
                        '同时在彻底清空回收站时同步删除 Hermes 会话（7 天内可恢复）',
                        'Also delete Hermes sessions via Hermes CLI on permanent Trash purge (restorable for 7 days)',
                      )
                    : isOpenCodeOnlyLocal
                      ? t(
                          '同时在彻底清空回收站时同步删除 OpenCode 会话（7 天内可恢复）',
                          'Also delete OpenCode sessions via OpenCode CLI on permanent Trash purge (restorable for 7 days)',
                        )
                      : isCodexOnlyLocal
                        ? t(
                            '同时在彻底清空回收站时同步删除 Codex 会话（7 天内可恢复）',
                            'Also delete Codex sessions via Codex CLI on permanent Trash purge (restorable for 7 days)',
                          )
                        : isOpenClawOnlyLocal
                          ? t(
                              '同时在彻底清空回收站时同步删除 OpenClaw 会话（7 天内可恢复）',
                              'Also delete OpenClaw sessions via OpenClaw CLI on permanent Trash purge (restorable for 7 days)',
                            )
                          : isAntigravityOnlyLocal
                            ? t(
                                '同时在彻底清空回收站时同步删除 Antigravity CLI 会话（7 天内可恢复）',
                                'Also delete Antigravity CLI sessions via agy CLI on permanent Trash purge (restorable for 7 days)',
                              )
                            : t(
                                '同时清理 DSH / Hermes / OpenCode / Codex / OpenClaw / Antigravity 本地会话（7 天内可在回收站恢复）',
                                'Also delete local DSH / Hermes / OpenCode / Codex / OpenClaw / Antigravity sessions (restorable from Trash for 7 days)',
                              ),
                hint: isDshOnlyLocal
                  ? t(
                      '正在 DSH 进程中运行的会话会被直接拦截并提示无法删除。',
                      'Sessions currently active in a running DSH process will be blocked automatically.',
                    )
                  : isHermesOnlyLocal
                    ? t(
                        '移入回收站时不会修改 state.db；彻底清空回收站或 7 天到期时将调用 hermes sessions delete 删除。',
                        'Hermes state.db stays untouched while in Trash; permanent purge or 7-day expiry runs hermes sessions delete.',
                      )
                    : isOpenCodeOnlyLocal
                      ? t(
                          '移入回收站时不会修改 opencode.db；彻底清空回收站或 7 天到期时将调用 opencode session delete 删除。',
                          'OpenCode opencode.db stays untouched while in Trash; permanent purge or 7-day expiry runs opencode session delete.',
                        )
                      : isCodexOnlyLocal
                        ? t(
                            '移入回收站时不会修改 ~/.codex；彻底清空回收站或 7 天到期时将调用 codex delete --force 删除。',
                            'Codex ~/.codex stays untouched while in Trash; permanent purge or 7-day expiry runs codex delete --force.',
                          )
                        : isOpenClawOnlyLocal
                          ? t(
                              '移入回收站时不会修改 ~/.openclaw；彻底清空回收站或 7 天到期时将调用 openclaw sessions delete 删除。',
                              'OpenClaw ~/.openclaw stays untouched while in Trash; permanent purge or 7-day expiry runs openclaw sessions delete.',
                            )
                          : isAntigravityOnlyLocal
                            ? t(
                                '移入回收站时不会修改 ~/.gemini/antigravity-cli；彻底清空回收站或 7 天到期时将调用 agy conversations clean --yes 删除。',
                                'Antigravity ~/.gemini/antigravity-cli stays untouched while in Trash; permanent purge or 7-day expiry runs agy conversations clean --yes.',
                              )
                            : t(
                                'DSH 目录将托管至回收站；Hermes / OpenCode / Codex / OpenClaw / Antigravity 会话在彻底清空回收站或 7 天到期时调用官方 CLI 删除。',
                                'DSH directories are archived in Trash; Hermes / OpenCode / Codex / OpenClaw / Antigravity sessions are deleted via their official CLI on permanent purge or 7-day expiry.',
                              ),
                checked: archiveDshFiles,
                onToggle: (checked: boolean) => {
                  archiveDshFiles = checked;
                },
              }
            : undefined;
    return {
      title: t('移入回收站', 'Move to Trash'),
      message: t(
        `确定将${buildTargetPhrase(state.kind, state.selectedCount)}移入回收站？${buildBreakdownSuffix(state.kind)}`,
        `Move ${buildTargetPhrase(state.kind, state.selectedCount)} to Trash?${buildBreakdownSuffix(state.kind)}`,
      ),
      ...optionFields,
      ...(extraOption ? { extraOption } : {}),
      details,
      confirmLabel: isAllMatching ? t('下一步', 'Next') : t('移入回收站', 'Move to Trash'),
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
            title: t('再次确认永久清空', 'Confirm Permanent Purge'),
            message: t(
              `此操作不可恢复，确定永久清空回收站中${buildTargetPhrase(kind, state.selectedCount)}吗？${buildBreakdownSuffix(kind)}`,
              `This cannot be undone. Permanently purge ${buildTargetPhrase(kind, state.selectedCount)} from Trash?${buildBreakdownSuffix(kind)}`,
            ),
            confirmLabel: t('确认永久清空', 'Confirm Purge'),
            tone: 'danger',
          }
        : {
            title: t('再次确认移入回收站', 'Confirm Move to Trash'),
            message: t(
              `确定要将${buildTargetPhrase(kind, state.selectedCount)}移入回收站吗？${buildBreakdownSuffix(kind)}`,
              `Move ${buildTargetPhrase(kind, state.selectedCount)} to Trash?${buildBreakdownSuffix(kind)}`,
            ),
            confirmLabel: t('确认移入回收站', 'Confirm Move to Trash'),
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
  const activeQuery = scope.query;
  const activeWorkspace = scope.workspace;
  const activeModel = scope.model;
  const activeProvider = scope.provider;
  const activeAgent = scope.agent;
  const activeDeleteFilter = isOlderDuplicatesAll
    ? 'duplicates_older'
    : scope.view === 'active' && scope.quickFilter !== '' && scope.quickFilter !== 'duplicates'
      ? scope.quickFilter
      : '';
  const filterKey = allFilterKey(
    activeQuery,
    activeWorkspace,
    activeModel,
    activeProvider,
    activeDeleteFilter,
    activeAgent,
  );
  selectAllMatching = false;
  selectOlderDuplicatesMatching = false;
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
    const renderedView = homeRenderedView;
    const renderedQuickFilter = homeRenderedQuickFilter;
    const renderedQuery = homeRenderedQuery;
    const renderedWorkspace = homeRenderedWorkspace;
    const renderedModel = homeRenderedModel;
    const renderedProvider = homeRenderedProvider;
    const renderedAgent = homeRenderedAgent;
    if (renderedView === 'active' && renderedQuickFilter === 'duplicates') {
      const before = homeDuplicateGroups;
      const filtered = applyPendingDuplicateGroups(
        before,
        renderedQuery,
        renderedWorkspace,
        renderedModel,
        renderedProvider,
        renderedAgent,
      );
      const beforeStats = duplicateGroupStats(before);
      const afterStats = duplicateGroupStats(filtered.groups);
      const beforeCollapse = duplicateCollapseStats(before);
      const afterCollapse = duplicateCollapseStats(filtered.groups);
      homeDuplicateGroups = filtered.groups;
      homeState.rows = filtered.groups.flatMap((group) => group.rows);
      const duplicateFilterKey = allFilterKey(
        renderedQuery,
        renderedWorkspace,
        renderedModel,
        renderedProvider,
        'duplicates_older',
        renderedAgent,
      );
      const pendingDeleting = pendingKindsFor(pendingDeleteAllOps, duplicateFilterKey);
      const counts = duplicatePendingCounts({
        groupTotal: homeSessionTotal,
        sessionTotal: homeDuplicateSessionTotal,
        olderTotal: homeOlderDuplicateTotal,
        olderPiTotal: homeOlderDuplicatePiTotal,
        olderLoomTotal: homeOlderDuplicateLoomTotal,
        olderDuplicatePiOnlyGroupTotal: homeOlderDuplicatePiOnlyGroupTotal,
        olderDuplicatePiOnlyNewestPiTotal: homeOlderDuplicatePiOnlyNewestPiTotal,
        olderDuplicateLoomOnlyGroupTotal: homeOlderDuplicateLoomOnlyGroupTotal,
        olderDuplicateLoomOnlyNewestPiTotal: homeOlderDuplicateLoomOnlyNewestPiTotal,
        selectableTotal: homeSelectableTotal,
        selectablePiTotal: homeSelectablePiTotal,
        selectableLoomTotal: homeSelectableLoomTotal,
        trashTotal: homeTrashTotal,
        trashFilterKey: allFilterKey(
          renderedQuery,
          renderedWorkspace,
          renderedModel,
          renderedProvider,
          '',
          renderedAgent,
        ),
        deleting: pendingDeleting,
        deletingAllOlder: filtered.deletingAllOlder,
        pageDelta: {
          groups: Math.max(0, beforeStats.groups - afterStats.groups),
          sessions: Math.max(0, beforeStats.sessions - afterStats.sessions),
          older: Math.max(0, beforeStats.older - afterStats.older),
          olderPi: Math.max(0, beforeStats.olderPi - afterStats.olderPi),
          olderLoom: Math.max(0, beforeStats.olderLoom - afterStats.olderLoom),
          pi: Math.max(0, beforeStats.pi - afterStats.pi),
          loom: Math.max(0, beforeStats.loom - afterStats.loom),
        },
        pageRemovedTotal: filtered.removed.total,
        extraSingleDelta: filtered.extraSingleDelta,
      });
      homeSessionTotal = counts.groupTotal;
      homeDuplicateSessionTotal = counts.sessionTotal;
      homeOlderDuplicateTotal = counts.olderTotal;
      homeOlderDuplicatePiTotal = counts.olderPiTotal;
      homeOlderDuplicateLoomTotal = counts.olderLoomTotal;
      homeOlderDuplicatePiOnlyGroupTotal = pendingDeleting.pi
        ? 0
        : Math.max(
            0,
            homeOlderDuplicatePiOnlyGroupTotal -
              (beforeCollapse.piOnlyGroups - afterCollapse.piOnlyGroups),
          );
      homeOlderDuplicatePiOnlyNewestPiTotal = pendingDeleting.pi
        ? 0
        : Math.max(
            0,
            homeOlderDuplicatePiOnlyNewestPiTotal -
              (beforeCollapse.piOnlyNewestPi - afterCollapse.piOnlyNewestPi),
          );
      homeOlderDuplicateLoomOnlyGroupTotal = pendingDeleting.loom
        ? 0
        : Math.max(
            0,
            homeOlderDuplicateLoomOnlyGroupTotal -
              (beforeCollapse.loomOnlyGroups - afterCollapse.loomOnlyGroups),
          );
      homeOlderDuplicateLoomOnlyNewestPiTotal = pendingDeleting.loom
        ? 0
        : Math.max(
            0,
            homeOlderDuplicateLoomOnlyNewestPiTotal -
              (beforeCollapse.loomOnlyNewestPi - afterCollapse.loomOnlyNewestPi),
          );
      homeSelectableTotal = counts.selectableTotal;
      homeSelectablePiTotal = counts.selectablePiTotal;
      homeSelectableLoomTotal = counts.selectableLoomTotal;
      homeTrashTotal = counts.trashTotal;
      renderHomeList();
    } else {
      const effective = applyPendingHomeDeletes(
        homeState.rows,
        homeSessionTotal,
        homeTrashTotal,
        homeSelectableTotal,
        homeSelectablePiTotal,
        homeSelectableLoomTotal,
        renderedQuery,
        renderedWorkspace,
        renderedView,
        renderedModel,
        renderedProvider,
        renderedView === 'active' ? renderedQuickFilter : '',
        renderedAgent,
      );
      homeState.rows = effective.rows;
      homeSessionTotal = effective.total;
      homeTrashTotal = effective.trashTotal;
      homeSelectableTotal = effective.selectableTotal;
      homeSelectablePiTotal = effective.selectablePiTotal;
      homeSelectableLoomTotal = effective.selectableLoomTotal;
      renderHomeList();
    }
  } else {
    syncHomeViewControls();
    syncHomeSelectionControls();
  }
  const shouldArchivePiFiles = !isTrashPurge && archivePiFiles && finalState.includePi;
  const shouldArchiveDshFiles =
    !isTrashPurge &&
    archiveDshFiles &&
    finalState.includeLoom &&
    availableDshCount !== null &&
    availableDshCount > 0;
  const maxBatchSize = isTrashPurge ? 200 : 100;
  const payloads: Array<Record<string, unknown>> = isAllMatching
    ? [
        {
          allMatching: true,
          query: activeQuery,
          ...(activeWorkspace ? { cwd: activeWorkspace } : {}),
          ...(selectedKind !== 'all' ? { kind: selectedKind } : {}),
          ...(activeModel ? { model: activeModel } : {}),
          ...(activeProvider ? { provider: activeProvider } : {}),
          ...(activeDeleteFilter ? { filter: activeDeleteFilter } : {}),
          ...(activeAgent ? { agent: activeAgent } : {}),
          ...(sessionEnvFilter ? { env: sessionEnvFilter } : {}),
          ...(shouldArchivePiFiles ? { archivePiFiles: true } : {}),
          ...(shouldArchiveDshFiles ? { archiveDshFiles: true, archiveLocalFiles: true } : {}),
        },
      ]
    : (() => {
        const chunks: Array<Record<string, unknown>> = [];
        for (let offset = 0; offset < targetChosen.length; offset += maxBatchSize) {
          chunks.push({
            sessions: targetChosen.slice(offset, offset + maxBatchSize).map((item) => ({
              key: item.key,
              sessionId: item.sessionId,
              sourceId: item.sourceId,
            })),
            ...(shouldArchivePiFiles ? { archivePiFiles: true } : {}),
            ...(shouldArchiveDshFiles ? { archiveDshFiles: true, archiveLocalFiles: true } : {}),
          });
        }
        return chunks;
      })();
  const batchKeys = isAllMatching ? [] : targetChosen.map((item) => item.key);
  const errorScope = isTrashPurge ? 'action:purge-sessions' : 'action:delete-sessions';
  const endpoint = isTrashPurge ? '/api/home/sessions/purge' : '/api/home/sessions/delete';
  homeDeleteQueue = homeDeleteQueue.then(async () => {
    try {
      const result: {
        ok: boolean;
        deleted: string[];
        purged: Array<string | { sessionId: string; sourceId: string }>;
        blocked: string[];
        activeBlocked: string[];
        archivedPiCount: number;
        archivedDshCount: number;
        piFileErrors: Array<{ sessionId: string; error: string }>;
        dshFileErrors: Array<{ sessionId: string; error: string }>;
        agentPurgeErrors: Array<{ agent: string; sessionId: string; error: string }>;
      } = {
        ok: true,
        deleted: [],
        purged: [],
        blocked: [],
        activeBlocked: [],
        archivedPiCount: 0,
        archivedDshCount: 0,
        piFileErrors: [],
        dshFileErrors: [],
        agentPurgeErrors: [],
      };
      for (const chunkPayload of payloads) {
        const part = await api<{
          ok: boolean;
          deleted?: string[];
          purged?: Array<string | { sessionId: string; sourceId: string }>;
          blocked?: string[];
          activeBlocked?: string[];
          archivedPiCount?: number;
          archivedDshCount?: number;
          piFileErrors?: Array<{ sessionId: string; error: string }>;
          dshFileErrors?: Array<{ sessionId: string; error: string }>;
          agentPurgeErrors?: Array<{ agent: string; sessionId: string; error: string }>;
        }>(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(chunkPayload),
        });
        if (part.deleted) result.deleted.push(...part.deleted);
        if (part.purged) result.purged.push(...part.purged);
        if (part.blocked) result.blocked.push(...part.blocked);
        if (part.activeBlocked) result.activeBlocked.push(...part.activeBlocked);
        if (typeof part.archivedPiCount === 'number')
          result.archivedPiCount += part.archivedPiCount;
        if (typeof part.archivedDshCount === 'number')
          result.archivedDshCount += part.archivedDshCount;
        if (part.piFileErrors) result.piFileErrors.push(...part.piFileErrors);
        if (part.dshFileErrors) result.dshFileErrors.push(...part.dshFileErrors);
        if (part.agentPurgeErrors) result.agentPurgeErrors.push(...part.agentPurgeErrors);
      }
      if (result.agentPurgeErrors?.length) {
        const firstReason = result.agentPurgeErrors[0]?.error ?? '';
        homeEnv.onShowError(
          new Error(
            t(
              `${result.agentPurgeErrors.length} 个本地 Agent 会话未能彻底删除，已保留在回收站中${firstReason ? `：${firstReason}` : '。'}`,
              `${result.agentPurgeErrors.length} local agent ${result.agentPurgeErrors.length === 1 ? 'session' : 'sessions'} could not be permanently deleted and remain in Trash${firstReason ? `: ${firstReason}` : '.'}`,
            ),
          ),
          errorScope,
        );
      } else if (result.piFileErrors?.length) {
        const firstReason = result.piFileErrors[0]?.error ?? '';
        homeEnv.onShowError(
          new Error(
            t(
              `${result.piFileErrors.length} 个 Pi 会话文件未能移入回收站${firstReason ? `：${firstReason}` : '。'}`,
              `${result.piFileErrors.length} Pi session ${result.piFileErrors.length === 1 ? 'file' : 'files'} could not be moved to Trash${firstReason ? `: ${firstReason}` : '.'}`,
            ),
          ),
          errorScope,
        );
      } else if (result.dshFileErrors?.length) {
        const firstReason = result.dshFileErrors[0]?.error ?? '';
        homeEnv.onShowError(
          new Error(
            t(
              `${result.dshFileErrors.length} 个 DSH 会话目录未能移入回收站${firstReason ? `：${firstReason}` : '。'}`,
              `${result.dshFileErrors.length} DSH session ${result.dshFileErrors.length === 1 ? 'directory' : 'directories'} could not be moved to Trash${firstReason ? `: ${firstReason}` : '.'}`,
            ),
          ),
          errorScope,
        );
      } else if (result.activeBlocked?.length) {
        const hasPiTarget = isAllMatching
          ? availablePiCount === null || availablePiCount > 0
          : targetChosen.some((item) => item.hasPiHistory);
        const hasDshTarget = isAllMatching
          ? availableDshCount !== null && availableDshCount > 0
          : targetChosen.some((item) => item.hasDshHistory);
        homeEnv.onShowError(
          new Error(
            isTrashPurge
              ? t(
                  `${result.activeBlocked.length} 个会话仍关联活跃的 Pi 历史来源，暂未永久清空，请先清理对应的活跃 Pi 会话。`,
                  `${result.activeBlocked.length} ${result.activeBlocked.length === 1 ? 'session still has' : 'sessions still have'} active Pi history sources and could not be purged. Remove or clean the active Pi sources first.`,
                )
              : hasDshTarget && !hasPiTarget
                ? t(
                    `${result.activeBlocked.length} 个会话正在 DSH 进程中运行，无法删除，请先关闭该会话。`,
                    `${result.activeBlocked.length} ${result.activeBlocked.length === 1 ? 'session is' : 'sessions are'} currently active in a running DSH process and cannot be deleted. Close the session in DSH first.`,
                  )
                : hasPiTarget && !hasDshTarget
                  ? t(
                      `${result.activeBlocked.length} 个会话正在 Pi 进程中运行，无法删除，请先在 Pi 中关闭或切换会话。`,
                      `${result.activeBlocked.length} ${result.activeBlocked.length === 1 ? 'session is' : 'sessions are'} currently active in a running Pi process and cannot be deleted. Close or switch away in Pi first.`,
                    )
                  : t(
                      `${result.activeBlocked.length} 个会话正在 Pi / DSH 进程中运行，无法删除，请先关闭或切换会话。`,
                      `${result.activeBlocked.length} ${result.activeBlocked.length === 1 ? 'session is' : 'sessions are'} currently active in a running Pi or DSH process and cannot be deleted. Close or switch away first.`,
                    ),
          ),
          errorScope,
        );
      } else if (result.blocked?.length) {
        homeEnv.onShowError(
          new Error(
            isTrashPurge
              ? t(
                  `${result.blocked.length} 个会话存在正在进行的请求，暂未永久清空。`,
                  `${result.blocked.length} ${result.blocked.length === 1 ? 'session has' : 'sessions have'} in-flight requests and could not be purged.`,
                )
              : t(
                  `${result.blocked.length} 个会话存在正在进行的请求，暂未移入回收站。`,
                  `${result.blocked.length} ${result.blocked.length === 1 ? 'session has' : 'sessions have'} in-flight requests and could not be moved to Trash.`,
                ),
          ),
          errorScope,
        );
      } else {
        homeEnv.onClearOperationError(errorScope);
        const archivedTotal = result.archivedPiCount + result.archivedDshCount;
        showToast(
          isTrashPurge
            ? t('已永久清空所选会话', 'Selected sessions permanently purged')
            : archivedTotal > 0
              ? result.archivedDshCount > 0 && result.archivedPiCount === 0
                ? t(
                    `已移入回收站（已托管 ${result.archivedDshCount} 个 DSH 会话目录，${trashRetentionDays} 天内可原位恢复）`,
                    `Moved to Trash (${result.archivedDshCount} DSH session ${result.archivedDshCount === 1 ? 'directory' : 'directories'} archived; restorable for ${trashRetentionDays} days)`,
                  )
                : result.archivedPiCount > 0 && result.archivedDshCount === 0
                  ? t(
                      `已移入回收站（已托管 ${result.archivedPiCount} 个 Pi 会话文件，${trashRetentionDays} 天内可原位恢复）`,
                      `Moved to Trash (${result.archivedPiCount} Pi session ${result.archivedPiCount === 1 ? 'file' : 'files'} archived; restorable for ${trashRetentionDays} days)`,
                    )
                  : t(
                      `已移入回收站（已托管 ${archivedTotal} 个本地会话文件，${trashRetentionDays} 天内可原位恢复）`,
                      `Moved to Trash (${archivedTotal} local session files archived; restorable for ${trashRetentionDays} days)`,
                    )
              : t('已移入回收站', 'Moved to Trash'),
        );
      }
    } catch (error) {
      homeEnv.onShowError(
        error,
        errorScope,
        isTrashPurge ? t('清空回收站', 'Purge Trash') : t('删除会话', 'Delete Sessions'),
      );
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

async function restoreSelectedTrashedSessions(): Promise<void> {
  if (homeSessionActionPending || homeView !== 'trash') return;
  const scope = {
    query: sessionQuery,
    workspace: sessionWorkspace,
    model: sessionModelFilter,
    provider: sessionProviderFilter,
    agent: sessionAgentFilter,
  };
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
  const displayedModelLabel = scope.model
    ? formatSessionModelLabel(displayModel(scope.model), displayProvider(scope.provider))
    : '';
  const displayedAgentLabel = scope.agent ? agentFilterLabel(scope.agent) : '';
  const filterScopeText = [
    scope.workspace ? `路径「${workspaceFilterLabel(scope.workspace)}」中` : '',
    displayedAgentLabel ? `来自「${displayedAgentLabel}」的` : '',
    displayedModelLabel ? `使用过模型「${displayedModelLabel}」的` : '',
    scope.query ? `匹配「${scope.query}」的` : '',
  ].join('');
  const filterScopePartsEn = [
    scope.workspace ? `in workspace "${workspaceFilterLabel(scope.workspace)}"` : '',
    displayedAgentLabel ? `from ${displayedAgentLabel}` : '',
    displayedModelLabel ? `using model "${displayedModelLabel}"` : '',
    scope.query ? `matching "${scope.query}"` : '',
  ].filter(Boolean);
  const filterScopeSuffixEn = filterScopePartsEn.length ? ` ${filterScopePartsEn.join(' ')}` : '';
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
      ? t(
          `（含 Pi 历史 ${allBreakdown.piCount} 条，Loom 独占 ${allBreakdown.loomOnlyCount} 条）`,
          ` (${allBreakdown.piCount} with Pi history, ${allBreakdown.loomOnlyCount} Loom-only)`,
        )
      : '';
  const buildTargetPhrase = (kind: HomeSessionDeleteKind, selectedCount: number | null) => {
    if (isAllMatching) {
      if (kind === 'all') {
        return t(
          `回收站中${filterScopeText}全部 ${count} 个会话`,
          `all ${count} trashed ${count === 1 ? 'session' : 'sessions'}${filterScopeSuffixEn}`,
        );
      }
      const kindLabelZh = kind === 'loom' ? 'Loom 独占会话' : '含 Pi 历史会话';
      const kindLabelEn =
        kind === 'loom'
          ? selectedCount === 1
            ? 'Loom-only session'
            : 'Loom-only sessions'
          : selectedCount === 1
            ? 'session with Pi history'
            : 'sessions with Pi history';
      return t(
        `回收站中${filterScopeText}${selectedCount !== null ? ` ${selectedCount} 个` : '所有'}${kindLabelZh}`,
        `${selectedCount !== null ? `${selectedCount} ` : 'all '}trashed ${kindLabelEn}${filterScopeSuffixEn}`,
      );
    }
    if (kind === 'all') {
      return t(
        `选中的 ${count} 个回收站会话`,
        `${count} selected trashed ${count === 1 ? 'session' : 'sessions'}`,
      );
    }
    const kindLabelZh = kind === 'loom' ? 'Loom 独占会话' : '含 Pi 历史会话';
    const n = selectedCount ?? 0;
    const kindLabelEn =
      kind === 'loom'
        ? n === 1
          ? 'Loom-only session'
          : 'Loom-only sessions'
        : n === 1
          ? 'session with Pi history'
          : 'sessions with Pi history';
    return t(`选中的 ${n} 个${kindLabelZh}`, `${n} selected ${kindLabelEn}`);
  };
  const buildStep = (): ConfirmDialogStep => {
    const state = resolveCategoryState();
    const optionFields = showCategoryOptions
      ? {
          optionsTitle: t('按类型选择要恢复的会话', 'Select session types to restore'),
          options: [
            {
              id: 'loom',
              label: t('Loom 独占会话', 'Loom-only sessions'),
              count: availableLoomCount,
              checked: categoryChoice.loom,
            },
            {
              id: 'pi',
              label: t('含 Pi 历史会话', 'Sessions with Pi history'),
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
        title: t('批量恢复会话', 'Restore Sessions'),
        message: t(
          '请至少勾选一种要恢复的会话类型。',
          'Please select at least one session type to restore.',
        ),
        ...optionFields,
        confirmLabel: t('立即恢复', 'Restore Now'),
        confirmDisabled: true,
        tone: 'primary',
      };
    }
    const details: string[] = [];
    if (state.includeLoom) {
      details.push(
        t(
          'Loom 独占会话将回到活跃列表，不会在 7 天到期时被自动清理。',
          'Loom-only sessions will return to the active list and will not be auto-purged after 7 days.',
        ),
      );
    }
    if (state.includePi) {
      details.push(
        t(
          '已托管到回收站的 Pi .jsonl 文件将无损原位恢复到原目录（若原路径已有同名文件会跳过并提示）；未托管的会话将从磁盘 Pi 历史重新同步。',
          'Archived Pi .jsonl files will be restored losslessly to their original paths (existing files will never be overwritten); unarchived Pi sessions will re-sync from disk.',
        ),
      );
    }
    return {
      title: t('批量恢复会话', 'Restore Sessions'),
      message: t(
        `确定恢复${buildTargetPhrase(state.kind, state.selectedCount)}？${buildBreakdownSuffix(state.kind)}`,
        `Restore ${buildTargetPhrase(state.kind, state.selectedCount)}?${buildBreakdownSuffix(state.kind)}`,
      ),
      ...optionFields,
      details,
      confirmLabel: t('立即恢复', 'Restore Now'),
      tone: 'primary',
    };
  };
  if (!(await confirmDialog([buildStep]))) return;
  const finalState = resolveCategoryState();
  if (finalState.kind === null) return;
  const selectedKind = finalState.kind;
  const targetChosen = isAllMatching
    ? []
    : chosen.filter((item) => (item.hasPiHistory ? finalState.includePi : finalState.includeLoom));
  if (!isAllMatching && !targetChosen.length) return;
  const payload = isAllMatching
    ? {
        allMatching: true,
        query: scope.query,
        ...(scope.workspace ? { cwd: scope.workspace } : {}),
        ...(selectedKind !== 'all' ? { kind: selectedKind } : {}),
        ...(scope.model ? { model: scope.model } : {}),
        ...(scope.provider ? { provider: scope.provider } : {}),
        ...(scope.agent ? { agent: scope.agent } : {}),
        ...(sessionEnvFilter ? { env: sessionEnvFilter } : {}),
      }
    : {
        sessions: targetChosen.map((item) => ({
          key: item.key,
          sessionId: item.sessionId,
          sourceId: item.sourceId,
        })),
      };
  const errorScope = 'action:restore-sessions';
  homeSessionActionPending = true;
  selectAllMatching = false;
  selectedHomeSessions.clear();
  syncHomeSelectionControls();
  try {
    const result = await api<{
      ok: boolean;
      restored?: Array<{
        key: string;
        sessionId: string;
        piFileRestored?: boolean;
        dshFileRestored?: boolean;
      }>;
      failed?: Array<{ key: string; sessionId: string; error: string }>;
      restoredFromArchiveCount?: number;
    }>('/api/home/sessions/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const restoredCount = result.restored?.length ?? 0;
    const failedCount = result.failed?.length ?? 0;
    const archivedCount = result.restoredFromArchiveCount ?? 0;
    const dshArchivedRestored = result.restored?.filter((r) => r.dshFileRestored).length ?? 0;
    const piArchivedRestored = result.restored?.filter((r) => r.piFileRestored).length ?? 0;
    if (failedCount > 0) {
      const firstReason = result.failed?.[0]?.error ?? '';
      homeEnv.onShowError(
        new Error(
          restoredCount > 0
            ? t(
                `已恢复 ${restoredCount} 个会话，另有 ${failedCount} 个未能恢复${firstReason ? `：${firstReason}` : '。'}`,
                `Restored ${restoredCount} ${restoredCount === 1 ? 'session' : 'sessions'}, but ${failedCount} failed${firstReason ? `: ${firstReason}` : '.'}`,
              )
            : t(
                `${failedCount} 个会话未能恢复${firstReason ? `：${firstReason}` : '。'}`,
                `${failedCount} ${failedCount === 1 ? 'session' : 'sessions'} could not be restored${firstReason ? `: ${firstReason}` : '.'}`,
              ),
        ),
        errorScope,
      );
    } else {
      homeEnv.onClearOperationError(errorScope);
      showToast(
        archivedCount > 0
          ? dshArchivedRestored > 0 && piArchivedRestored === 0
            ? t(
                `已恢复 ${restoredCount} 个会话（其中 ${dshArchivedRestored} 个 DSH 会话目录已原位恢复）`,
                `Restored ${restoredCount} ${restoredCount === 1 ? 'session' : 'sessions'} (${dshArchivedRestored} DSH ${dshArchivedRestored === 1 ? 'directory' : 'directories'} restored in place)`,
              )
            : t(
                `已恢复 ${restoredCount} 个会话（其中 ${archivedCount} 个本地会话文件已原位恢复）`,
                `Restored ${restoredCount} ${restoredCount === 1 ? 'session' : 'sessions'} (${archivedCount} local ${archivedCount === 1 ? 'file' : 'files'} restored in place)`,
              )
          : t(
              `已恢复 ${restoredCount} 个会话`,
              `Restored ${restoredCount} ${restoredCount === 1 ? 'session' : 'sessions'}`,
            ),
      );
    }
    await homeEnv.onRefresh();
    void refreshPi();
  } catch (error) {
    homeEnv.onShowError(error, errorScope, t('批量恢复会话', 'Restore Sessions'));
  } finally {
    homeSessionActionPending = false;
    syncHomeSelectionControls();
  }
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
    const result = await api<{ ok: boolean; piFileRestored?: boolean; dshFileRestored?: boolean }>(
      '/api/home/sessions/restore',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(target),
      },
    );
    homeEnv.onClearOperationError(errorScope);
    showToast(
      result.dshFileRestored
        ? t(
            '已将 DSH 会话目录原位恢复并重新同步',
            'DSH session directory restored in place and re-synced',
          )
        : result.piFileRestored
          ? t(
              '已将 Pi 会话文件原位恢复并重新同步',
              'Pi session file restored in place and re-synced',
            )
          : t('会话已恢复', 'Session restored'),
    );
    await homeEnv.onRefresh();
    void refreshPi();
  } catch (error) {
    homeEnv.onShowError(error, errorScope, t('恢复会话', 'Restore Session'));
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
  selectOlderDuplicatesMatching = false;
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
    if (next === sessionWorkspace) return;
    sessionWorkspace = next;
    selectAllMatching = false;
    selectOlderDuplicatesMatching = false;
    selectedHomeSessions.clear();
    sessionPage = 0;
    elements.sessionWorkspaceSelect.title = sessionWorkspace
      ? workspaceFilterLabel(sessionWorkspace)
      : t('全部路径', 'All Workspaces');
    syncHomeSelectionControls();
    renderHomeOverview();
    if (sessionWorkspace || sessionAgentFilter) {
      refreshScopedOverview(sessionWorkspace, sessionAgentFilter);
    } else {
      scopedOverviewController?.abort();
      scopedOverviewController = undefined;
    }
    void homeEnv.onRefresh();
  });

  elements.sessionAgentSelect?.addEventListener('change', () => {
    const raw = elements.sessionAgentSelect?.value.trim() ?? '';
    const parsed = parseAgentSelectValue(raw);
    if (parsed.agent === sessionAgentFilter && parsed.env === sessionEnvFilter) return;
    sessionAgentFilter = parsed.agent;
    sessionEnvFilter = parsed.env;
    selectAllMatching = false;
    selectOlderDuplicatesMatching = false;
    selectedHomeSessions.clear();
    sessionPage = 0;
    renderAgentFilterControl();
    syncHomeSelectionControls();
    renderHomeOverview();
    if (sessionWorkspace || sessionAgentFilter) {
      refreshScopedOverview(sessionWorkspace, sessionAgentFilter);
    } else {
      scopedOverviewController?.abort();
      scopedOverviewController = undefined;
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
    if (homeSessionActionPending) {
      syncHomeSelectionControls();
      return;
    }
    const pageTotal = homeSelectableEntries.length;
    const allTotal = Math.max(homeSelectableTotal, pageTotal);
    const inDuplicateMode = homeView === 'active' && sessionQuickFilter === 'duplicates';
    const pageAllSelected = pageTotal > 0 && selectedHomeSessions.size === pageTotal;
    if (selectAllMatching || selectOlderDuplicatesMatching) {
      selectAllMatching = false;
      selectOlderDuplicatesMatching = false;
      selectedHomeSessions.clear();
    } else if (!inDuplicateMode && pageTotal === 0 && allTotal > 0) {
      selectAllMatching = true;
    } else if (!inDuplicateMode && pageAllSelected && allTotal > pageTotal) {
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

  elements.restoreSessionsButton?.addEventListener('click', () => {
    void restoreSelectedTrashedSessions();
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

function homePageCapturedCount(): number {
  return homeState.rows?.reduce((sum, row) => sum + row.requests, 0) ?? 0;
}

export function homeVisibleHistoryCount(): number {
  if (homeState.rows !== undefined) {
    if (homePiHistoryTotal !== null) return Math.max(0, homePiHistoryTotal);
    return Math.max(0, homeSelectablePiTotal ?? 0);
  }
  return piState.sources.filter((source) => !source.hidden).length;
}

export function activeHomeWorkspace(): string {
  return sessionWorkspace;
}

export function activeHomeWorkspaceLabel(): string {
  return sessionWorkspace ? workspaceFilterLabel(sessionWorkspace) : '';
}

export function activeHomeAgent(): HomeSessionAgentFilter {
  return sessionAgentFilter;
}

export function activeHomeAgentLabel(): string {
  return sessionAgentFilter ? agentFilterLabel(sessionAgentFilter) : '';
}

function fullOverviewHasCwd(totals: HomeCostTotal[] | null): boolean {
  if (!totals) return false;
  if (homeState.overviewHasCwd) return true;
  return totals.some((item) => typeof item.cwd === 'string' && item.cwd.trim().length > 0);
}

function fullOverviewHasAgent(totals: HomeCostTotal[] | null): boolean {
  if (!totals) return false;
  if (homeState.overviewHasAgent) return true;
  return totals.some((item) => typeof item.agent === 'string' && item.agent.trim().length > 0);
}

export function scopedHomeCostState(): {
  totals: HomeCostTotal[] | null;
  stale: boolean;
  generatedAt: string | null;
} {
  if (!sessionWorkspace && !sessionAgentFilter) {
    return {
      totals: homeState.costTotals,
      stale: homeState.costStale,
      generatedAt: homeState.overviewGeneratedAt,
    };
  }
  const cacheKey = overviewScopeKey(sessionWorkspace, sessionAgentFilter);
  const cached = scopedOverviewCache.get(cacheKey);
  if (cached) {
    return {
      totals: cached.totals,
      stale: cached.stale,
      generatedAt: cached.generatedAt,
    };
  }
  if (
    homeState.costTotals === null ||
    (sessionWorkspace && !fullOverviewHasCwd(homeState.costTotals)) ||
    (sessionAgentFilter && !fullOverviewHasAgent(homeState.costTotals))
  ) {
    return {
      totals: null,
      stale: false,
      generatedAt: homeState.overviewGeneratedAt,
    };
  }
  if (
    localFilteredOverviewMemo &&
    localFilteredOverviewMemo.source === homeState.costTotals &&
    localFilteredOverviewMemo.workspace === sessionWorkspace &&
    localFilteredOverviewMemo.agent === sessionAgentFilter
  ) {
    return {
      totals: localFilteredOverviewMemo.result,
      stale: homeState.costStale,
      generatedAt: homeState.overviewGeneratedAt,
    };
  }
  const filtered = homeState.costTotals.filter((item) => {
    if (sessionWorkspace) {
      const cwd = typeof item.cwd === 'string' ? item.cwd.trim() : '';
      if (sessionWorkspace === noWorkspaceFilter ? Boolean(cwd) : cwd !== sessionWorkspace) {
        return false;
      }
    }
    if (sessionAgentFilter) {
      const itemAgent = typeof item.agent === 'string' && item.agent ? item.agent : 'proxy';
      if (itemAgent !== sessionAgentFilter) return false;
    }
    return true;
  });
  localFilteredOverviewMemo = {
    source: homeState.costTotals,
    workspace: sessionWorkspace,
    agent: sessionAgentFilter,
    result: filtered,
  };
  return {
    totals: filtered,
    stale: homeState.costStale,
    generatedAt: homeState.overviewGeneratedAt,
  };
}

export function scopedHomeCostTotals(): HomeCostTotal[] | null {
  return scopedHomeCostState().totals;
}

function refreshScopedOverview(workspace: string, agent: HomeSessionAgentFilter): void {
  if ((!workspace && !agent) || homeState.overviewAvailable === false) return;
  scopedOverviewController?.abort();
  const controller = newAbortController();
  scopedOverviewController = controller;
  const seq = ++scopedOverviewSeq;
  const revision = homeState.snapshotRevision;
  const queryParts: string[] = [];
  if (workspace) queryParts.push(`cwd=${encodeURIComponent(workspace)}`);
  if (agent) queryParts.push(`agent=${encodeURIComponent(agent)}`);
  const cacheKey = overviewScopeKey(workspace, agent);
  void api<{
    totals: HomeCostTotal[] | null;
    generatedAt: string | null;
    stale: boolean;
    error: string | null;
  }>(
    `/api/home/overview?${queryParts.join('&')}`,
    controller ? { signal: controller.signal } : undefined,
  )
    .then((snapshot) => {
      if (seq !== scopedOverviewSeq || revision !== homeState.snapshotRevision) return;
      if (Array.isArray(snapshot.totals)) {
        scopedOverviewCache.set(cacheKey, {
          totals: snapshot.totals,
          generatedAt: snapshot.generatedAt,
          stale: snapshot.stale,
        });
        if (sessionWorkspace === workspace && sessionAgentFilter === agent) renderHomeOverview();
      }
    })
    .catch(() => {
      // Ignore aborts or legacy servers without scoped overview support; local filtered totals remain intact.
    })
    .finally(() => {
      if (scopedOverviewController === controller) {
        scopedOverviewController = undefined;
      }
    });
}

export function renderHomeOverview(): void {
  if (homeState.rows !== undefined || !homeState.pageReady)
    renderOverview([], [], true, [], homePageCapturedCount());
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
  if (sessionWorkspace || sessionAgentFilter) {
    refreshScopedOverview(sessionWorkspace, sessionAgentFilter);
  }
  if (homeState.overviewPending || Date.now() < homeState.overviewRetryAt) return;
  homeState.overviewPending = true;
  const revision = homeState.snapshotRevision;
  void api<{
    totals: HomeCostTotal[] | null;
    generatedAt: string | null;
    stale: boolean;
    hasCwd?: boolean;
    hasAgent?: boolean;
    error: string | null;
  }>('/api/home/overview')
    .then((snapshot) => {
      if (revision !== homeState.snapshotRevision) return;
      homeState.overviewAvailable = true;
      homeState.overviewRetryAt = 0;
      const nextHasCwd =
        snapshot.hasCwd === true ||
        Boolean(snapshot.totals?.some((item) => typeof item.cwd === 'string' && item.cwd.trim()));
      const nextHasAgent =
        snapshot.hasAgent === true ||
        Boolean(
          snapshot.totals?.some((item) => typeof item.agent === 'string' && item.agent.trim()),
        );
      const changed =
        homeState.overviewHasCwd !== nextHasCwd ||
        homeState.overviewHasAgent !== nextHasAgent ||
        homeState.costStale !== snapshot.stale ||
        homeState.costError !== Boolean(snapshot.error) ||
        homeState.overviewGeneratedAt !== snapshot.generatedAt ||
        JSON.stringify(homeState.costTotals) !== JSON.stringify(snapshot.totals);
      homeState.overviewHasCwd = nextHasCwd;
      homeState.overviewHasAgent = nextHasAgent;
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
    const first = node('button', t('首页', 'First'));
    first.type = 'button';
    first.disabled = sessionPage === 0;
    first.addEventListener('click', () => {
      requestSessionPage(0);
    });
    const previous = node('button', t('上一页', 'Prev'));
    previous.type = 'button';
    previous.disabled = sessionPage === 0;
    previous.addEventListener('click', () => {
      requestSessionPage(sessionPage - 1);
    });
    const next = node('button', t('下一页', 'Next'));
    next.type = 'button';
    next.disabled = sessionPage === pages - 1;
    next.addEventListener('click', () => {
      requestSessionPage(sessionPage + 1);
    });
    const last = node('button', t('尾页', 'Last'));
    last.type = 'button';
    last.disabled = sessionPage === pages - 1;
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
      node('span', t(`第 ${sessionPage + 1} / ${pages} 页`, `Page ${sessionPage + 1} / ${pages}`)),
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
    sessionQuery ||
      sessionModelFilter ||
      sessionProviderFilter ||
      sessionWorkspace ||
      sessionAgentFilter ||
      sessionEnvFilter ||
      (homeView === 'active' && sessionQuickFilter !== ''),
  );
  const inDuplicateMode = homeView === 'active' && sessionQuickFilter === 'duplicates';
  el('session-count').textContent =
    homeView === 'trash'
      ? hasActiveFilter
        ? t(
            `回收站找到 ${homeSessionTotal} 个匹配会话${staleSuffix}`,
            `${homeSessionTotal} matching ${homeSessionTotal === 1 ? 'session' : 'sessions'} in Trash${staleSuffix}`,
          )
        : t(
            `回收站 ${homeSessionTotal} 个会话${staleSuffix}`,
            `${homeSessionTotal} ${homeSessionTotal === 1 ? 'session' : 'sessions'} in Trash${staleSuffix}`,
          )
      : inDuplicateMode
        ? t(
            `找到 ${homeSessionTotal} 组重复标题（共 ${homeDuplicateSessionTotal} 个会话）${staleSuffix}`,
            `${homeSessionTotal} duplicate title ${homeSessionTotal === 1 ? 'group' : 'groups'} (${homeDuplicateSessionTotal} ${homeDuplicateSessionTotal === 1 ? 'session' : 'sessions'})${staleSuffix}`,
          )
        : hasActiveFilter
          ? t(
              `找到 ${homeSessionTotal} 个匹配会话${staleSuffix}`,
              `${homeSessionTotal} matching ${homeSessionTotal === 1 ? 'session' : 'sessions'}${staleSuffix}`,
            )
          : t(
              `${homeSessionTotal} 个会话${staleSuffix}`,
              `${homeSessionTotal} ${homeSessionTotal === 1 ? 'session' : 'sessions'}${staleSuffix}`,
            );
  const list = el('sessions');
  list.replaceChildren();
  homeSelectableEntries = [];
  homeRowCheckboxes = new Map();
  homeRowElements = new Map();
  homeGroupCheckboxes = new Map();

  const makeSelectionEntry = (data: HomeSessionRow): HomeSelectionEntry => ({
    key: data.key,
    sessionId: data.sessionId,
    sourceId: data.sourceId,
    hasPiHistory:
      homeView === 'trash' ? data.trashKind === 'pi' : data.source?.status === 'available',
    hasDshHistory:
      homeView === 'trash'
        ? data.trashKind === 'dsh' || data.trashKind === 'agent'
        : (data.dshSource?.status === 'available' && data.dshSource?.backend === 'jsonl') ||
          (data.agentSource?.status === 'available' &&
            (data.agentSource?.backend !== 'sqlite' ||
              data.agentSource?.agent === 'hermes' ||
              data.agentSource?.agent === 'opencode' ||
              data.agentSource?.agent === 'codex' ||
              data.agentSource?.agent === 'openclaw')),
    hasHermesHistory:
      homeView === 'trash'
        ? data.trashKind === 'agent' &&
          (data.agentSource?.agent === 'hermes' || data.client === 'hermes')
        : data.agentSource?.status === 'available' && data.agentSource?.agent === 'hermes',
    hasOpenCodeHistory:
      homeView === 'trash'
        ? data.trashKind === 'agent' &&
          (data.agentSource?.agent === 'opencode' || data.client === 'opencode')
        : data.agentSource?.status === 'available' && data.agentSource?.agent === 'opencode',
    hasCodexHistory:
      homeView === 'trash'
        ? data.trashKind === 'agent' &&
          (data.agentSource?.agent === 'codex' || data.client === 'codex')
        : data.agentSource?.status === 'available' && data.agentSource?.agent === 'codex',
    hasOpenClawHistory:
      homeView === 'trash'
        ? data.trashKind === 'agent' &&
          (data.agentSource?.agent === 'openclaw' || data.client === 'openclaw')
        : data.agentSource?.status === 'available' && data.agentSource?.agent === 'openclaw',
    hasAntigravityHistory:
      homeView === 'trash'
        ? data.trashKind === 'agent' &&
          (data.agentSource?.agent === 'antigravity' || data.client === 'antigravity')
        : data.agentSource?.status === 'available' && data.agentSource?.agent === 'antigravity',
  });

  const buildSummaryRow = (
    data: HomeSessionRow,
    options: {
      isGroupChild?: boolean;
      isNewestInGroup?: boolean;
      alreadyRegistered?: boolean;
    } = {},
  ): HTMLElement => {
    const isDeleted = data.loomDeleted === true || homeView === 'trash';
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
    const canSelect = homeView === 'trash' ? isDeleted : !isDeleted;
    if (!canSelect) {
      checkbox.disabled = true;
      checkbox.setAttribute(
        'aria-label',
        t(`${displayTitle}（回收站）`, `${displayTitle} (Trash)`),
      );
    } else {
      addClass(selectCell, 'is-clickable');
      const entry = makeSelectionEntry(data);
      if (!options.alreadyRegistered) homeSelectableEntries.push(entry);
      homeRowCheckboxes.set(data.key, checkbox);
      homeRowElements.set(data.key, row);
      const checked = selectAllMatching || selectedHomeSessions.has(data.key);
      checkbox.checked = checked;
      if (checked) addClass(row, 'is-selected');
      checkbox.disabled = homeSessionActionPending;
      checkbox.setAttribute(
        'aria-label',
        homeView === 'trash'
          ? t(`选择回收站会话 ${displayTitle}`, `Select trashed session ${displayTitle}`)
          : t(`选择会话 ${displayTitle}`, `Select session ${displayTitle}`),
      );
      const applySelection = (nextChecked: boolean) => {
        selectOlderDuplicatesMatching = false;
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
        if (homeSessionActionPending || event?.target === checkbox) return;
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
      sessionQuickFilter === 'empty_failed' &&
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
    for (const group of homeDuplicateGroups) {
      const groupEntries = group.rows.map(makeSelectionEntry);
      for (const entry of groupEntries) homeSelectableEntries.push(entry);
      const groupRowKeys = groupEntries.map((entry) => entry.key);
      const isExpanded = expandedDuplicateGroups.has(group.groupKey);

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
        selectAllMatching = false;
        selectOlderDuplicatesMatching = false;
        for (const entry of groupEntries) {
          if (checked) selectedHomeSessions.set(entry.key, entry);
          else selectedHomeSessions.delete(entry.key);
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
      homeGroupCheckboxes.set(group.groupKey, {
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
        if (expandedDuplicateGroups.has(group.groupKey)) {
          expandedDuplicateGroups.delete(group.groupKey);
        } else {
          expandedDuplicateGroups.add(group.groupKey);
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
        selectAllMatching = false;
        selectOlderDuplicatesMatching = false;
        const sortedByUpdated = [...group.rows].sort((a, b) =>
          (b.updated ?? '').localeCompare(a.updated ?? ''),
        );
        const newestKey = sortedByUpdated[0]?.key;
        for (const entry of groupEntries) {
          if (entry.key === newestKey) selectedHomeSessions.delete(entry.key);
          else selectedHomeSessions.set(entry.key, entry);
        }
        expandedDuplicateGroups.add(group.groupKey);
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
  const isEmptyList = inDuplicateMode ? homeDuplicateGroups.length === 0 : !homeState.rows?.length;
  if (isEmptyList) {
    const row = node('tr');
    const modelLabelText = sessionModelFilter
      ? formatSessionModelLabel(
          displayModel(sessionModelFilter),
          displayProvider(sessionProviderFilter),
        )
      : '';
    const workspaceLabelText = sessionWorkspace ? workspaceFilterLabel(sessionWorkspace) : '';
    const agentLabelText = sessionAgentFilter ? agentFilterLabel(sessionAgentFilter) : '';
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
    const activeQuickSpec = homeView === 'active' ? quickFilterSpec(sessionQuickFilter) : undefined;
    const activeEmptyText = activeQuickSpec
      ? homeState.rowsPending
        ? t(
            `${activeQuickSpec.emptyZh}${pendingSuffixZh}。`,
            `${activeQuickSpec.emptyEn}${pendingSuffixEn}.`,
          )
        : t(`${activeQuickSpec.emptyZh}。`, `${activeQuickSpec.emptyEn}.`)
      : sessionQuery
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
      homeView === 'trash'
        ? sessionQuery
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
  syncHomeViewControls();
  el('session-count').textContent = t(
    `${homeSessionTotal} 个会话`,
    `${homeSessionTotal} ${homeSessionTotal === 1 ? 'session' : 'sessions'}`,
  );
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
    checkbox.setAttribute(
      'aria-label',
      t(`选择会话 ${displayTitle}`, `Select session ${displayTitle}`),
    );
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

export async function refreshHomeSessions(isCurrentSeq: () => boolean): Promise<void> {
  if (!homeState.pageReady) renderHomeList();
  const requestQuery = sessionQuery;
  const requestView = homeView;
  const requestWorkspace = sessionWorkspace;
  const requestModel = sessionModelFilter;
  const requestProvider = sessionProviderFilter;
  const requestAgent = sessionAgentFilter;
  const requestEnv = sessionEnvFilter;
  const requestQuickFilter: HomeSessionQuickFilter =
    requestView === 'active' ? sessionQuickFilter : '';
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
    `/api/home/sessions?page=${sessionPage}&limit=${sessionsPerPage}&sort=${sessionSort}&dir=${sessionDir}&format=summary${queryParam}${viewParam}${cwdParam}${modelParam}${providerParam}${filterParam}${agentParam}${envParam}`,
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
    const rawSelectableDsh =
      typeof page.selectableDshTotal === 'number' ? page.selectableDshTotal : null;
    const rawSelectableHermes =
      typeof page.selectableHermesTotal === 'number' ? page.selectableHermesTotal : null;
    const rawSelectableOpenCode =
      typeof page.selectableOpenCodeTotal === 'number' ? page.selectableOpenCodeTotal : null;
    const rawSelectableCodex =
      typeof page.selectableCodexTotal === 'number' ? page.selectableCodexTotal : null;
    const rawSelectableOpenClaw =
      typeof page.selectableOpenClawTotal === 'number' ? page.selectableOpenClawTotal : null;
    const rawSelectableAntigravity =
      typeof page.selectableAntigravityTotal === 'number' ? page.selectableAntigravityTotal : null;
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
            deleting: pendingKindsFor(pendingDeleteAllOps, duplicateFilterKey),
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
    const pendingDeleting = pendingKindsFor(pendingDeleteAllOps, duplicateFilterKey);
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
    const changed =
      JSON.stringify([
        homeState.rows,
        homeDuplicateGroups,
        homeDuplicateSessionTotal,
        homeOlderDuplicateTotal,
        homeOlderDuplicatePiTotal,
        homeOlderDuplicateLoomTotal,
        homeOlderDuplicatePiOnlyGroupTotal,
        homeOlderDuplicatePiOnlyNewestPiTotal,
        homeOlderDuplicateLoomOnlyGroupTotal,
        homeOlderDuplicateLoomOnlyNewestPiTotal,
        homeSessionTotal,
        homeTrashTotal,
        homeSelectableTotal,
        homeSelectablePiTotal,
        homeSelectableLoomTotal,
        homePiHistoryTotal,
        homeWorkspaces,
        homeAvailableAgents,
        homeAvailableEnvs,
        homeAvailableAgentEnvs,
        homeHostEnv,
        homeState.rowsStale,
        homeState.rowsPending,
        homeState.hiddenSources,
        homeRenderedQuery,
        homeRenderedView,
        homeRenderedWorkspace,
        homeRenderedModel,
        homeRenderedProvider,
        homeRenderedQuickFilter,
        homeRenderedAgent,
        homeRenderedEnv,
      ]) !==
      JSON.stringify([
        effective.rows,
        nextGroups,
        nextDuplicateSessionTotal,
        nextOlderDuplicateTotal,
        nextOlderDuplicatePiTotal,
        nextOlderDuplicateLoomTotal,
        nextPiOnlyGroupTotal,
        nextPiOnlyNewestPiTotal,
        nextLoomOnlyGroupTotal,
        nextLoomOnlyNewestPiTotal,
        effective.total,
        effective.trashTotal,
        effective.selectableTotal,
        effective.selectablePiTotal,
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
    homeDuplicateGroups = nextGroups;
    homeDuplicateSessionTotal = nextDuplicateSessionTotal;
    homeOlderDuplicateTotal = nextOlderDuplicateTotal;
    homeOlderDuplicatePiTotal = nextOlderDuplicatePiTotal;
    homeOlderDuplicateDshTotal =
      typeof page.olderDuplicateDshTotal === 'number' ? page.olderDuplicateDshTotal : null;
    homeOlderDuplicateHermesTotal =
      typeof page.olderDuplicateHermesTotal === 'number' ? page.olderDuplicateHermesTotal : null;
    homeOlderDuplicateOpenCodeTotal =
      typeof page.olderDuplicateOpenCodeTotal === 'number'
        ? page.olderDuplicateOpenCodeTotal
        : null;
    homeOlderDuplicateCodexTotal =
      typeof page.olderDuplicateCodexTotal === 'number' ? page.olderDuplicateCodexTotal : null;
    homeOlderDuplicateOpenClawTotal =
      typeof page.olderDuplicateOpenClawTotal === 'number'
        ? page.olderDuplicateOpenClawTotal
        : null;
    homeOlderDuplicateAntigravityTotal =
      typeof page.olderDuplicateAntigravityTotal === 'number'
        ? page.olderDuplicateAntigravityTotal
        : null;
    homeOlderDuplicateLoomTotal = nextOlderDuplicateLoomTotal;
    homeOlderDuplicatePiOnlyGroupTotal = nextPiOnlyGroupTotal;
    homeOlderDuplicatePiOnlyNewestPiTotal = nextPiOnlyNewestPiTotal;
    homeOlderDuplicateLoomOnlyGroupTotal = nextLoomOnlyGroupTotal;
    homeOlderDuplicateLoomOnlyNewestPiTotal = nextLoomOnlyNewestPiTotal;
    homeSessionTotal = effective.total;
    homeTrashTotal = effective.trashTotal;
    homeSelectableTotal = effective.selectableTotal;
    homeSelectablePiTotal = effective.selectablePiTotal;
    homeSelectableDshTotal = rawSelectableDsh;
    homeSelectableHermesTotal = rawSelectableHermes;
    homeSelectableOpenCodeTotal = rawSelectableOpenCode;
    homeSelectableCodexTotal = rawSelectableCodex;
    homeSelectableOpenClawTotal = rawSelectableOpenClaw;
    homeSelectableAntigravityTotal = rawSelectableAntigravity;
    homeSelectableLoomTotal = effective.selectableLoomTotal;
    homePiHistoryTotal = rawPiHistoryTotal;
    homeWorkspaces = nextWorkspaces;
    homeAvailableAgents = nextAvailableAgents;
    homeAvailableEnvs = nextAvailableEnvs;
    homeAvailableAgentEnvs = nextAvailableAgentEnvs;
    homeHostEnv = nextHostEnv;
    homeState.rowsStale = page.stale ?? false;
    homeState.rowsPending = page.pending ?? 0;
    homeState.hiddenSources = page.hidden ?? [];
    homeRenderedQuery = requestQuery;
    homeRenderedView = requestView;
    homeRenderedWorkspace = requestWorkspace;
    homeRenderedModel = requestModel;
    homeRenderedProvider = requestProvider;
    homeRenderedQuickFilter = requestQuickFilter;
    homeRenderedAgent = requestAgent;
    homeRenderedEnv = requestEnv;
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
      homeAvailableAgents,
    ]) !== JSON.stringify([page.sources, page.records, page.hidden ?? [], legacyAgents]);
  const orderChanged = JSON.stringify(homeSessionOrder) !== JSON.stringify(nextOrder);
  homeSessionOrder = nextOrder;
  homeAvailableAgents = legacyAgents;
  piState.sources = page.sources;
  homeState.hiddenSources = page.hidden ?? [];
  if (contentChanged) renderPiSync(piState.latestSyncStatus);
  piState.sourcesAvailable = true;
  piState.listKey = JSON.stringify(piState.sources);
  homeEnv.setRecords(page.records);
  if (contentChanged || orderChanged) renderHomeList();
  refreshSessionTimes();
}
