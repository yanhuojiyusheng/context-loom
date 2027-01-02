import { renderOverview } from './charts.js';
import { ApiResponseError, api, newAbortController } from './dom.js';
import { noWorkspaceFilter, workspaceFilterLabel } from './format.js';
import { agentFilterLabel } from './home-filters.js';
import { getAgentTotal, homeEnv, homeState, homeUi } from './home-state.js';
import { piState } from './pi-views.js';
import type { HomeCostTotal, HomeSessionAgentFilter } from './types.js';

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

export function abortScopedOverview(): void {
  scopedOverviewController?.abort();
  scopedOverviewController = undefined;
}

export function invalidateHomeSnapshot(): void {
  homeState.snapshotRevision++;
  homeState.costTotals = null;
  homeState.costStale = false;
  homeState.overviewHasCwd = false;
  homeState.overviewHasAgent = false;
  scopedOverviewCache.clear();
  localFilteredOverviewMemo = undefined;
  abortScopedOverview();
}

export function homePageCapturedCount(): number {
  return homeState.rows?.reduce((sum, row) => sum + row.requests, 0) ?? 0;
}

export function homeVisibleHistoryCount(): number {
  if (homeState.rows !== undefined) {
    if (homeUi.homePiHistoryTotal !== null) return Math.max(0, homeUi.homePiHistoryTotal);
    return Math.max(0, getAgentTotal(homeUi.homeSelectableAgentTotals, 'pi') ?? 0);
  }
  return piState.sources.filter((source) => !source.hidden).length;
}

export function activeHomeWorkspace(): string {
  return homeUi.sessionWorkspace;
}

export function activeHomeWorkspaceLabel(): string {
  return homeUi.sessionWorkspace ? workspaceFilterLabel(homeUi.sessionWorkspace) : '';
}

export function activeHomeAgent(): HomeSessionAgentFilter {
  return homeUi.sessionAgentFilter;
}

export function activeHomeAgentLabel(): string {
  return homeUi.sessionAgentFilter ? agentFilterLabel(homeUi.sessionAgentFilter) : '';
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
  if (!homeUi.sessionWorkspace && !homeUi.sessionAgentFilter) {
    return {
      totals: homeState.costTotals,
      stale: homeState.costStale,
      generatedAt: homeState.overviewGeneratedAt,
    };
  }
  const cacheKey = overviewScopeKey(homeUi.sessionWorkspace, homeUi.sessionAgentFilter);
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
    (homeUi.sessionWorkspace && !fullOverviewHasCwd(homeState.costTotals)) ||
    (homeUi.sessionAgentFilter && !fullOverviewHasAgent(homeState.costTotals))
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
    localFilteredOverviewMemo.workspace === homeUi.sessionWorkspace &&
    localFilteredOverviewMemo.agent === homeUi.sessionAgentFilter
  ) {
    return {
      totals: localFilteredOverviewMemo.result,
      stale: homeState.costStale,
      generatedAt: homeState.overviewGeneratedAt,
    };
  }
  const filtered = homeState.costTotals.filter((item) => {
    if (homeUi.sessionWorkspace) {
      const cwd = typeof item.cwd === 'string' ? item.cwd.trim() : '';
      if (
        homeUi.sessionWorkspace === noWorkspaceFilter
          ? Boolean(cwd)
          : cwd !== homeUi.sessionWorkspace
      ) {
        return false;
      }
    }
    if (homeUi.sessionAgentFilter) {
      const itemAgent = typeof item.agent === 'string' && item.agent ? item.agent : 'proxy';
      if (itemAgent !== homeUi.sessionAgentFilter) return false;
    }
    return true;
  });
  localFilteredOverviewMemo = {
    source: homeState.costTotals,
    workspace: homeUi.sessionWorkspace,
    agent: homeUi.sessionAgentFilter,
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

export function refreshScopedOverview(workspace: string, agent: HomeSessionAgentFilter): void {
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
        if (homeUi.sessionWorkspace === workspace && homeUi.sessionAgentFilter === agent) {
          renderHomeOverview();
        }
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
  else homeUi.onRenderHomeList();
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
  if (homeUi.sessionWorkspace || homeUi.sessionAgentFilter) {
    refreshScopedOverview(homeUi.sessionWorkspace, homeUi.sessionAgentFilter);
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
