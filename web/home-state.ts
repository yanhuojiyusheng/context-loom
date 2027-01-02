import type { SessionAgentKind } from './agent-icon.js';
import { t } from './i18n.js';
import type {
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
  KnownAgentId,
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

export const sessionsPerPage = 20;

export const sessionSortColumns: { key: SessionSort; id: string }[] = [
  { key: 'requests', id: 'sort-requests' },
  { key: 'tokens', id: 'sort-tokens' },
  { key: 'cost', id: 'sort-cost' },
  { key: 'model', id: 'sort-model' },
  { key: 'updated', id: 'sort-updated' },
];

export type TrackedHistoryAgentId =
  | 'pi'
  | 'dsh'
  | 'hermes'
  | 'opencode'
  | 'codex'
  | 'openclaw'
  | 'antigravity';
export type CliPurgeAgentId = 'hermes' | 'opencode' | 'codex' | 'openclaw' | 'antigravity';
export type LocalArchiveAgentId = Exclude<TrackedHistoryAgentId, 'pi'>;
export type AgentTotalMap = Partial<Record<KnownAgentId, number | null>>;

export const TRACKED_AGENT_API_SUFFIX: ReadonlyArray<readonly [TrackedHistoryAgentId, string]> = [
  ['pi', 'Pi'],
  ['dsh', 'Dsh'],
  ['hermes', 'Hermes'],
  ['opencode', 'OpenCode'],
  ['codex', 'Codex'],
  ['openclaw', 'OpenClaw'],
  ['antigravity', 'Antigravity'],
];

export const LOCAL_ARCHIVE_AGENT_IDS: readonly LocalArchiveAgentId[] = [
  'dsh',
  'hermes',
  'opencode',
  'codex',
  'openclaw',
  'antigravity',
];

export const CLI_PURGE_SQLITE_AGENT_SET = new Set<KnownAgentId>([
  'hermes',
  'opencode',
  'codex',
  'openclaw',
]);

export interface CliPurgeAgentCopy {
  readonly id: CliPurgeAgentId;
  readonly displayName: string;
  readonly cliCommand: string;
  readonly cliLabel: string;
  readonly detailSecondZh: string;
  readonly detailSecondEn: string;
  readonly optionLabelTargetZh: string;
  readonly optionLabelTargetEn: string;
  readonly optionHintZh: string;
  readonly optionHintEn: string;
}

export const CLI_PURGE_AGENT_SPECS: readonly CliPurgeAgentCopy[] = [
  {
    id: 'hermes',
    displayName: 'Hermes',
    cliCommand: 'hermes sessions delete',
    cliLabel: 'Hermes CLI',
    detailSecondZh:
      '正在 Hermes 进程中运行的会话会被自动拦截并保留在回收站中，请先结束当前对话轮次。',
    detailSecondEn:
      'Sessions with active turns in Hermes are automatically blocked and kept in Trash until the turn finishes.',
    optionLabelTargetZh: 'Hermes 会话',
    optionLabelTargetEn: 'Hermes sessions',
    optionHintZh:
      '移入回收站时不会修改 state.db；彻底清空回收站或 7 天到期时将调用 hermes sessions delete 删除。',
    optionHintEn:
      'Hermes state.db stays untouched while in Trash; permanent purge or 7-day expiry runs hermes sessions delete.',
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    cliCommand: 'opencode session delete',
    cliLabel: 'OpenCode CLI',
    detailSecondZh: '移入回收站时不会修改 opencode.db；若删除失败将保留在回收站中并提示错误原因。',
    detailSecondEn:
      'OpenCode opencode.db stays untouched while in Trash; failed CLI purges keep the entry in Trash and report the error.',
    optionLabelTargetZh: 'OpenCode 会话',
    optionLabelTargetEn: 'OpenCode sessions',
    optionHintZh:
      '移入回收站时不会修改 opencode.db；彻底清空回收站或 7 天到期时将调用 opencode session delete 删除。',
    optionHintEn:
      'OpenCode opencode.db stays untouched while in Trash; permanent purge or 7-day expiry runs opencode session delete.',
  },
  {
    id: 'codex',
    displayName: 'Codex',
    cliCommand: 'codex delete --force',
    cliLabel: 'Codex CLI',
    detailSecondZh:
      '移入回收站时不会修改 ~/.codex 文件或 state_5.sqlite；若删除失败将保留在回收站中并提示错误原因。',
    detailSecondEn:
      'Codex ~/.codex rollouts and state_5.sqlite stay untouched while in Trash; failed CLI purges keep the entry in Trash and report the error.',
    optionLabelTargetZh: 'Codex 会话',
    optionLabelTargetEn: 'Codex sessions',
    optionHintZh:
      '移入回收站时不会修改 ~/.codex；彻底清空回收站或 7 天到期时将调用 codex delete --force 删除。',
    optionHintEn:
      'Codex ~/.codex stays untouched while in Trash; permanent purge or 7-day expiry runs codex delete --force.',
  },
  {
    id: 'openclaw',
    displayName: 'OpenClaw',
    cliCommand: 'openclaw sessions delete',
    cliLabel: 'OpenClaw CLI',
    detailSecondZh:
      '移入回收站时不会修改 ~/.openclaw 文件；若删除失败将保留在回收站中并提示错误原因。',
    detailSecondEn:
      'OpenClaw ~/.openclaw files stay untouched while in Trash; failed CLI purges keep the entry in Trash and report the error.',
    optionLabelTargetZh: 'OpenClaw 会话',
    optionLabelTargetEn: 'OpenClaw sessions',
    optionHintZh:
      '移入回收站时不会修改 ~/.openclaw；彻底清空回收站或 7 天到期时将调用 openclaw sessions delete 删除。',
    optionHintEn:
      'OpenClaw ~/.openclaw stays untouched while in Trash; permanent purge or 7-day expiry runs openclaw sessions delete.',
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    cliCommand: 'agy conversations clean --yes',
    cliLabel: 'agy CLI',
    detailSecondZh:
      '移入回收站时不会修改 ~/.gemini/antigravity-cli 文件；官方 CLI 删除仅支持 Antigravity CLI 会话，若删除失败将保留在回收站中并提示错误原因。',
    detailSecondEn:
      'Antigravity ~/.gemini/antigravity-cli files stay untouched while in Trash; official CLI deletion applies to Antigravity CLI sessions and failed purges keep the entry in Trash with the error surfaced.',
    optionLabelTargetZh: 'Antigravity CLI 会话',
    optionLabelTargetEn: 'Antigravity CLI sessions',
    optionHintZh:
      '移入回收站时不会修改 ~/.gemini/antigravity-cli；彻底清空回收站或 7 天到期时将调用 agy conversations clean --yes 删除。',
    optionHintEn:
      'Antigravity ~/.gemini/antigravity-cli stays untouched while in Trash; permanent purge or 7-day expiry runs agy conversations clean --yes.',
  },
];

export const CLI_PURGE_AGENT_SPEC_MAP = new Map<KnownAgentId, CliPurgeAgentCopy>(
  CLI_PURGE_AGENT_SPECS.map((spec) => [spec.id, spec]),
);

export function getAgentTotal(totals: AgentTotalMap, agent: KnownAgentId): number | null {
  const value = totals[agent];
  return typeof value === 'number' ? value : null;
}

export function extractPageAgentTotals(
  page: Record<string, unknown>,
  prefix: 'selectable' | 'olderDuplicate',
): AgentTotalMap {
  const totals: AgentTotalMap = {};
  for (const [agent, suffix] of TRACKED_AGENT_API_SUFFIX) {
    const raw = page[`${prefix}${suffix}Total`];
    totals[agent] = typeof raw === 'number' ? raw : null;
  }
  return totals;
}

export const quickFilterSpecs: ReadonlyArray<{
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

export function quickFilterSpec(key: HomeSessionQuickFilter) {
  return quickFilterSpecs.find((spec) => spec.key === key);
}

export const homeAgentOrder: readonly SessionAgentKind[] = [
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

export const homeAgentOrderIndex = new Map<SessionAgentKind, number>(
  homeAgentOrder.map((agent, index) => [agent, index]),
);

export interface PendingDeleteAllOp {
  filterKey: string;
  kind: HomeSessionDeleteKind;
  expiresAt: string;
}

export interface PendingPurgeAllOp {
  filterKey: string;
  kind: HomeSessionDeleteKind;
  count: number | null;
}

export const homeUi: {
  sessionPage: number;
  sessionPageRequestPending: boolean;
  homeView: HomeView;
  homeRenderedView: HomeView;
  sessionQuickFilter: HomeSessionQuickFilter;
  homeRenderedQuickFilter: HomeSessionQuickFilter;
  homeDuplicateGroups: HomeDuplicateGroup[];
  homeDuplicateSessionTotal: number;
  homeOlderDuplicateTotal: number;
  homeOlderDuplicateAgentTotals: AgentTotalMap;
  homeOlderDuplicateLoomTotal: number | null;
  homeOlderDuplicatePiOnlyGroupTotal: number;
  homeOlderDuplicatePiOnlyNewestPiTotal: number;
  homeOlderDuplicateLoomOnlyGroupTotal: number;
  homeOlderDuplicateLoomOnlyNewestPiTotal: number;
  expandedDuplicateGroups: Set<string>;
  homeGroupCheckboxes: Map<string, { checkbox: HTMLInputElement; rowKeys: string[] }>;
  selectOlderDuplicatesMatching: boolean;
  sessionWorkspace: string;
  homeRenderedWorkspace: string;
  homeWorkspaces: HomeWorkspaceSummary[];
  homeAvailableAgents: SessionAgentKind[];
  homeAvailableEnvs: SessionEnvironmentKind[];
  homeAvailableAgentEnvs: Partial<Record<SessionAgentKind, SessionEnvironmentKind[]>>;
  homeHostEnv: 'wsl' | 'windows' | 'other';
  homeSessionTotal: number;
  homeTrashTotal: number;
  homeSelectableTotal: number;
  homeSelectableAgentTotals: AgentTotalMap;
  homeSelectableLoomTotal: number | null;
  homePiHistoryTotal: number | null;
  sessionSort: SessionSort;
  sessionDir: 'asc' | 'desc';
  sessionQuery: string;
  homeRenderedQuery: string;
  sessionModelFilter: string;
  sessionProviderFilter: string;
  homeRenderedModel: string;
  homeRenderedProvider: string;
  sessionAgentFilter: HomeSessionAgentFilter;
  homeRenderedAgent: HomeSessionAgentFilter;
  sessionEnvFilter: HomeSessionEnvFilter;
  homeRenderedEnv: HomeSessionEnvFilter;
  sessionSearchTimer: ReturnType<typeof setTimeout> | undefined;
  sessionSearchComposing: boolean;
  homeSessionOrder: { sessionId: string; sourceId: string | null }[];
  selectedHomeSessions: Map<string, HomeSelectionEntry>;
  pendingHomeDeletes: Map<string, { trashKind: 'loom' | 'pi'; expiresAt: string }>;
  pendingDeleteAllOps: PendingDeleteAllOp[];
  pendingTrashPurges: Map<string, { trashKind: 'loom' | 'pi' }>;
  pendingPurgeAllOps: PendingPurgeAllOp[];
  selectAllMatching: boolean;
  homeDeleteQueue: Promise<void>;
  homeSelectableEntries: HomeSelectionEntry[];
  homeRowCheckboxes: Map<string, HTMLInputElement>;
  homeRowElements: Map<string, HTMLTableRowElement>;
  homeSessionActionPending: boolean;
  onRenderHomeList: () => void;
} = {
  sessionPage: 0,
  sessionPageRequestPending: false,
  homeView: 'active',
  homeRenderedView: 'active',
  sessionQuickFilter: '',
  homeRenderedQuickFilter: '',
  homeDuplicateGroups: [],
  homeDuplicateSessionTotal: 0,
  homeOlderDuplicateTotal: 0,
  homeOlderDuplicateAgentTotals: {},
  homeOlderDuplicateLoomTotal: null,
  homeOlderDuplicatePiOnlyGroupTotal: 0,
  homeOlderDuplicatePiOnlyNewestPiTotal: 0,
  homeOlderDuplicateLoomOnlyGroupTotal: 0,
  homeOlderDuplicateLoomOnlyNewestPiTotal: 0,
  expandedDuplicateGroups: new Set<string>(),
  homeGroupCheckboxes: new Map<string, { checkbox: HTMLInputElement; rowKeys: string[] }>(),
  selectOlderDuplicatesMatching: false,
  sessionWorkspace: '',
  homeRenderedWorkspace: '',
  homeWorkspaces: [],
  homeAvailableAgents: [],
  homeAvailableEnvs: [],
  homeAvailableAgentEnvs: {},
  homeHostEnv: 'other',
  homeSessionTotal: 0,
  homeTrashTotal: 0,
  homeSelectableTotal: 0,
  homeSelectableAgentTotals: {},
  homeSelectableLoomTotal: null,
  homePiHistoryTotal: null,
  sessionSort: 'updated',
  sessionDir: 'desc',
  sessionQuery: '',
  homeRenderedQuery: '',
  sessionModelFilter: '',
  sessionProviderFilter: '',
  homeRenderedModel: '',
  homeRenderedProvider: '',
  sessionAgentFilter: '',
  homeRenderedAgent: '',
  sessionEnvFilter: '',
  homeRenderedEnv: '',
  sessionSearchTimer: undefined,
  sessionSearchComposing: false,
  homeSessionOrder: [],
  selectedHomeSessions: new Map<string, HomeSelectionEntry>(),
  pendingHomeDeletes: new Map<string, { trashKind: 'loom' | 'pi'; expiresAt: string }>(),
  pendingDeleteAllOps: [],
  pendingTrashPurges: new Map<string, { trashKind: 'loom' | 'pi' }>(),
  pendingPurgeAllOps: [],
  selectAllMatching: false,
  homeDeleteQueue: Promise.resolve(),
  homeSelectableEntries: [],
  homeRowCheckboxes: new Map<string, HTMLInputElement>(),
  homeRowElements: new Map<string, HTMLTableRowElement>(),
  homeSessionActionPending: false,
  onRenderHomeList: () => {},
};
