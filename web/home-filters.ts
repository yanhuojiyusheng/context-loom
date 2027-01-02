import { agentDisplayLabel, isSessionAgentFilter, type SessionAgentKind } from './agent-icon.js';
import { allFilterKey } from './format.js';
import { homeAgentOrderIndex, homeUi } from './home-state.js';
import { t } from './i18n.js';
import type {
  HomeDuplicateGroup,
  HomeSessionAgentFilter,
  HomeSessionDeleteKind,
  HomeSessionEnvFilter,
  HomeSessionQuickFilter,
  HomeSessionRow,
  HomeView,
  SessionEnvironmentKind,
} from './types.js';

export function normalizeAvailableAgents(values: Iterable<unknown>): SessionAgentKind[] {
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

export function agentFilterOptionLabel(agent: SessionAgentKind): string {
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

export function agentFilterLabel(agent: HomeSessionAgentFilter): string {
  return agentDisplayLabel(agent);
}

export function envShortLabel(env: SessionEnvironmentKind): string {
  return env === 'windows' ? 'Win' : 'WSL';
}

export function envFullLabel(env: SessionEnvironmentKind): string {
  return env === 'windows' ? 'Windows' : 'WSL';
}

export function shouldShowAgentEnv(
  rowEnv: SessionEnvironmentKind | undefined,
): rowEnv is SessionEnvironmentKind {
  if (rowEnv !== 'windows' && rowEnv !== 'wsl') return false;
  return (
    homeUi.homeAvailableEnvs.length > 1 ||
    homeUi.sessionEnvFilter !== '' ||
    (homeUi.homeHostEnv !== 'other' && rowEnv !== homeUi.homeHostEnv)
  );
}

export function currentAgentSelectValue(): string {
  if (homeUi.sessionAgentFilter && homeUi.sessionEnvFilter) {
    return `${homeUi.sessionAgentFilter}@${homeUi.sessionEnvFilter}`;
  }
  if (homeUi.sessionAgentFilter) return homeUi.sessionAgentFilter;
  if (homeUi.sessionEnvFilter) return `env:${homeUi.sessionEnvFilter}`;
  return '';
}

export function parseAgentSelectValue(raw: string): {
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

export function pendingKindsFor(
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

export function applyPendingHomeDeletes(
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
    const purging = pendingKindsFor(homeUi.pendingPurgeAllOps, filterKey);
    const purgingAll = purging.loom && purging.pi;
    if (!homeUi.pendingTrashPurges.size && !purging.loom && !purging.pi) {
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
      const pending = homeUi.pendingTrashPurges.get(row.key);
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
  const purgingTrash = pendingKindsFor(homeUi.pendingPurgeAllOps, filterKey);
  const purgedAllCount = homeUi.pendingPurgeAllOps
    .filter((op) => op.filterKey === filterKey)
    .reduce((sum, op) => sum + (op.count ?? 0), 0);
  const adjustedTrashTotal = Math.max(
    0,
    trashTotal -
      (purgingTrash.loom && purgingTrash.pi && purgedAllCount === 0 ? trashTotal : purgedAllCount) -
      homeUi.pendingTrashPurges.size,
  );
  const deleting = pendingKindsFor(homeUi.pendingDeleteAllOps, filterKey);
  const deletingAll = deleting.loom && deleting.pi;
  if (!homeUi.pendingHomeDeletes.size && !deleting.loom && !deleting.pi) {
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
    const pending = homeUi.pendingHomeDeletes.get(row.key);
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

export function duplicateGroupStats(groups: HomeDuplicateGroup[]): {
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

export function duplicateCollapseStats(groups: HomeDuplicateGroup[]): {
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

export function applyPendingDuplicateGroups(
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
  const deleting = pendingKindsFor(homeUi.pendingDeleteAllOps, filterKey);
  const deletingOlder = deleting.loom || deleting.pi;
  const deletingAllOlder = deleting.loom && deleting.pi;
  if (!homeUi.pendingHomeDeletes.size && !deletingOlder) {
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
      const removedBySingle = homeUi.pendingHomeDeletes.has(row.key);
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

export function adjustedActiveTrashTotal(rawTrashTotal: number, filterKey: string): number {
  const purgingTrash = pendingKindsFor(homeUi.pendingPurgeAllOps, filterKey);
  const purgedAllCount = homeUi.pendingPurgeAllOps
    .filter((op) => op.filterKey === filterKey)
    .reduce((sum, op) => sum + (op.count ?? 0), 0);
  return Math.max(
    0,
    rawTrashTotal -
      (purgingTrash.loom && purgingTrash.pi && purgedAllCount === 0
        ? rawTrashTotal
        : purgedAllCount) -
      homeUi.pendingTrashPurges.size,
  );
}

export function duplicatePendingCounts(input: {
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
      : Math.max(0, rawTrashTotal - homeUi.pendingTrashPurges.size);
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
