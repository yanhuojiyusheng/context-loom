import {
  appendBatched,
  appendState,
  dump,
  groupKeyOf,
  groupPopulate,
  groupStateKeys,
  preserveContentViews,
} from './content-render.js';
import {
  addClass,
  api,
  confirmDialog,
  el,
  isAbort,
  newAbortController,
  node,
  removeClass,
  setMetaPills,
  setMetaText,
  showToast,
} from './dom.js';
import {
  buildPiCurrentEditPanel,
  clearEditSelection,
  createContextEditRenderHooks,
  getSessionEditData,
  hasActiveInlineEditor,
  isInlineEditing,
  loadSessionEditState,
} from './editor.js';
import {
  estimatedContextTokens,
  expandPiDetail,
  formatBytes,
  formatTokens,
  messageChars,
  object,
  piCaptureLabel,
  profileOf,
  tokenCount,
  tokenLabel,
} from './format.js';
import {
  clearDiffJumpFocus,
  groupBlock,
  messageTokens,
  renderContext,
  renderMessage,
  tokenState,
  toolsBlock,
  userPreview,
} from './messages.js';
import type {
  Detail,
  PiCurrentSnapshot,
  PiCurrentView,
  PiDetail,
  PiSource,
  PiSyncStatus,
  Summary,
  TokenEstimate,
} from './types.js';

export const piState: {
  sources: PiSource[];
  sourcesAvailable: boolean;
  listKey: string;
  leaf: string | undefined;
  detailSequence: number;
  detailKey: string;
  chartKey: string;
  chart: { sourceId: string; items: Summary[] } | undefined;
  historyViewLeaf: string | undefined;
  historyJumpLeaf: string | undefined;
  currentVersion: number;
  currentAbort: AbortController | undefined;
  currentLoading: boolean;
  currentInstance: string | undefined;
  currentSnapshotId: string | undefined;
  currentSnapshot: PiCurrentSnapshot | undefined;
  currentTokens: TokenEstimate | undefined;
  currentKey: string;
  currentView: PiCurrentView | undefined;
  /** Snapshot changed while an inline edit was open; reload edit state once editing ends. */
  pendingEditReload: string | undefined;
  inferredUserTokens: Record<string, number>;
  barKey: string;
  syncKey: string;
  latestSyncStatus: PiSyncStatus | null;
  syncStarting: boolean;
  syncFailuresExpanded: boolean;
  syncActionError: string;
  syncStatusError: string;
  sourcesError: string;
  pendingActions: Set<string>;
} = {
  sources: [],
  sourcesAvailable: false,
  listKey: '',
  leaf: undefined,
  detailSequence: 0,
  detailKey: '',
  chartKey: '',
  chart: undefined,
  historyViewLeaf: undefined,
  historyJumpLeaf: undefined,
  currentVersion: 0,
  currentAbort: undefined,
  currentLoading: false,
  currentInstance: undefined,
  currentSnapshotId: undefined,
  currentSnapshot: undefined,
  currentTokens: undefined,
  currentKey: '',
  currentView: undefined,
  pendingEditReload: undefined,
  inferredUserTokens: {},
  barKey: '',
  syncKey: '',
  latestSyncStatus: null,
  syncStarting: false,
  syncFailuresExpanded: false,
  syncActionError: '',
  syncStatusError: '',
  sourcesError: '',
  pendingActions: new Set<string>(),
};

export const piDetailCache = new Map<string, { revision: string; detail: PiDetail }>();
export const pendingPiDetails = new Map<
  string,
  { revision: string; promise: Promise<PiDetail>; controller?: AbortController }
>();

export const piEnv: {
  getSessionId: () => string | null;
  getSourceId: () => string | null;
  getMode: () => string;
  isPageSuspended: () => boolean;
  getRecords: () => Summary[];
  getCurrentRecords: () => Summary[];
  getDetail: () => Detail | null;
  getHomeHiddenSources: () => PiSource[];
  getHomeCostSnapshotKey: () => string;
  onApplySessionTitle: () => void;
  onRenderTabs: () => void;
  onRenderChart: () => void;
  onRenderList: () => void;
  onRenderHomeOverview: () => void;
  onRefreshHomeCosts: () => void;
  onRefreshSessionTimes: () => void;
  onRefresh: () => Promise<void>;
  onSelectRequest: (id: string) => void;
  onSwitchToHistory: () => void;
  onInvalidateHomeSnapshot: () => void;
  onRenderTokenMap: (
    request: Record<string, unknown>,
    input?: number,
    origins?: Readonly<Record<number, unknown>>,
  ) => HTMLElement;
  onClearOperationError: (scope: string) => void;
  onShowError: (error: unknown, scope: string, action?: string) => void;
  onStopWaitingForLatest: () => void;
} = {
  getSessionId: () => null,
  getSourceId: () => null,
  getMode: () => 'conversation',
  isPageSuspended: () => false,
  getRecords: () => [],
  getCurrentRecords: () => [],
  getDetail: () => null,
  getHomeHiddenSources: () => [],
  getHomeCostSnapshotKey: () => '',
  onApplySessionTitle: () => {},
  onRenderTabs: () => {},
  onRenderChart: () => {},
  onRenderList: () => {},
  onRenderHomeOverview: () => {},
  onRefreshHomeCosts: () => {},
  onRefreshSessionTimes: () => {},
  onRefresh: async () => {},
  onSelectRequest: () => {},
  onSwitchToHistory: () => {},
  onInvalidateHomeSnapshot: () => {},
  onRenderTokenMap: () => node('div'),
  onClearOperationError: () => {},
  onShowError: () => {},
  onStopWaitingForLatest: () => {},
};

export function markPiCapture(element: HTMLElement, kind: Summary['piCapture']): void {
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
export function markNoHistorySession(
  element: HTMLElement,
  session: {
    source?: PiSource | undefined;
    piCapture?: Summary['piCapture'];
    requests: number;
    conflict?: boolean;
  },
): void {
  if (session.source || session.piCapture || session.conflict || session.requests <= 0) return;
  const badge = node('small', '无 Pi 历史', 'pi-no-history-badge');
  badge.title =
    '没有找到该会话的 Pi 历史文件，请求仍完整记录；把会话目录加入 LOOM_PI_SESSION_DIRS 可同步历史。';
  element.append(badge);
}

export function currentPiSource(): PiSource | undefined {
  const sessionId = piEnv.getSessionId();
  const sourceId = piEnv.getSourceId();
  const matches = piState.sources.filter((source) => source.sessionId === sessionId);
  return sourceId
    ? matches.find((source) => source.id === sourceId)
    : matches.length === 1 && !matches[0]?.conflict
      ? matches[0]
      : undefined;
}

export function cancelPiCurrent(): void {
  piState.currentVersion++;
  piState.currentAbort?.abort();
  piState.currentAbort = undefined;
  piState.currentLoading = false;
}

export function showPiCurrent(result: PiCurrentView): void {
  if (piEnv.getMode() !== 'pi-current') return;
  if (isInlineEditing()) return;
  if (piState.pendingEditReload === piEnv.getSessionId()) {
    const sessionId = piState.pendingEditReload;
    piState.pendingEditReload = undefined;
    if (sessionId) void loadSessionEditState(sessionId, { silent: true });
  }
  const key = JSON.stringify([result.state, result.snapshotId, result.instances, result.error]);
  if (piState.currentKey === key) return;
  const preserve = piState.currentKey !== '';
  piState.currentKey = key;
  if (preserve) preserveContentViews(() => drawPiCurrent(result));
  else drawPiCurrent(result);
}

export function redrawPiCurrentForEdit(options?: { force?: boolean; synced?: boolean }): void {
  if (piEnv.getMode() !== 'pi-current') return;
  if (!options?.force && hasActiveInlineEditor()) return;
  const view = piState.currentView;
  if (!view) return;
  if (options?.synced && piState.pendingEditReload === piEnv.getSessionId()) {
    piState.pendingEditReload = undefined;
  }
  piState.currentKey = JSON.stringify([view.state, view.snapshotId, view.instances, view.error]);
  preserveContentViews(() => drawPiCurrent(view));
}

export function drawPiCurrent(result: PiCurrentView): void {
  appendState.generation++;
  const sessionId = piEnv.getSessionId();
  const build = node('div', undefined, 'pi-current-view');
  const snapshot = result.state === 'ready' ? piState.currentSnapshot : undefined;
  const editData = getSessionEditData();
  const fallbackMessages =
    !snapshot && editData?.preview.baselineSource === 'latest-request'
      ? (editData.baselineMessages ?? [])
      : [];
  const canEdit = sessionId !== null && (Boolean(snapshot) || fallbackMessages.length > 0);
  const sessionPage = document.getElementById('session-page');
  if (sessionPage) {
    if (canEdit && editData) addClass(sessionPage, 'is-context-editing');
    else removeClass(sessionPage, 'is-context-editing');
  }
  const head = node('div', undefined, 'pi-current-head');
  const refreshBtn = node('button', '刷新当前上下文');
  refreshBtn.type = 'button';
  refreshBtn.addEventListener('click', () => {
    if (hasActiveInlineEditor()) {
      showToast('有未保存的行内编辑，请先保存或取消');
      return;
    }
    clearEditSelection();
    cancelPiCurrent();
    piState.currentKey = '';
    void renderPiCurrent(true);
    if (sessionId !== null) void loadSessionEditState(sessionId, { silent: true });
  });
  head.append(node('h2', '编辑模式 · 当前上下文'), refreshBtn);
  build.append(head);
  if (result.instances.length > 1) {
    const label = node('label', 'Pi 运行实例 ');
    const selectEl = node('select');
    selectEl.setAttribute('aria-label', 'Pi 运行实例');
    const placeholder = node('option', '请选择实例');
    placeholder.value = '';
    selectEl.append(placeholder);
    for (const instance of result.instances) {
      const option = node(
        'option',
        `${instance.instanceId.slice(0, 8)} · 分支 ${instance.branchId ?? '空'}`,
      );
      option.value = instance.instanceId;
      selectEl.append(option);
    }
    selectEl.value = piState.currentInstance ?? '';
    selectEl.addEventListener('change', () => {
      cancelPiCurrent();
      piState.currentInstance = selectEl.value || undefined;
      piState.currentSnapshotId = undefined;
      piState.currentSnapshot = undefined;
      piState.currentKey = '';
      void renderPiCurrent(true);
    });
    label.append(selectEl);
    build.append(label);
  }
  if (!snapshot) {
    el('token-map').replaceChildren();
    if (fallbackMessages.length > 0 && sessionId !== null) {
      setMetaPills([
        ...(editData?.baselineModel
          ? [{ text: editData.baselineModel, tone: 'mono' as const }]
          : []),
        { text: '基于最新捕获请求 + 回复', tone: 'accent' },
      ]);
      build.append(
        node(
          'p',
          '没有找到该会话的 Pi 本地记录；以下基于「最新捕获请求的原始上下文 + 模型回复」展示下一轮预期上下文，可直接进入编辑模式或套用预设。',
          'note',
        ),
      );
      const editHooks = createContextEditRenderHooks(fallbackMessages);
      const panel = buildPiCurrentEditPanel();
      if (panel) build.append(panel);
      tokenState.droppedThinking = {};
      tokenState.backfilledTokens = {};
      tokenState.inferredUserTokens = undefined;
      tokenState.units = {};
      tokenState.imageUnits = {};
      tokenState.unknownImages = [];
      tokenState.unknownReasoning = [];
      tokenState.ready = false;
      tokenState.base = undefined;
      tokenState.baseMeasured = false;
      renderContext(
        build,
        {
          model: editData?.baselineModel,
          messages: fallbackMessages,
          ...(editData?.baselineTools ? { tools: editData.baselineTools } : {}),
        },
        [],
        {
          title: '下一轮预期上下文',
          edit: editHooks,
        },
      );
    } else {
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
    }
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
    const estimate = piState.currentTokens;
    tokenState.droppedThinking = {};
    tokenState.backfilledTokens = {};
    tokenState.inferredUserTokens = undefined;
    tokenState.units = estimate?.units ?? {};
    tokenState.imageUnits = estimate?.imageUnits ?? {};
    tokenState.unknownImages = estimate?.unknownImages ?? [];
    tokenState.unknownReasoning = estimate?.unknownReasoning ?? [];
    tokenState.profile = profileOf(estimate?.scale);
    tokenState.legacy = typeof estimate?.scale === 'number';
    tokenState.ready = estimate !== undefined;
    tokenState.baseMeasured = false;
    piState.inferredUserTokens = {};
    const total = estimate ? estimatedContextTokens(estimate) : undefined;
    tokenState.base =
      tokenState.unknownImages.length || tokenState.unknownReasoning.length ? undefined : total;
    build.append(
      node(
        'p',
        total === undefined
          ? 'Token 估算暂不可用。'
          : `分块估算合计 ${tokenLabel(total)}${tokenState.unknownImages.length || tokenState.unknownReasoning.length ? '（仅含已知部分，未知图片或推理状态不计算占比）' : ' · 占比按当前上下文估算合计计算'}；当前没有实际请求 usage。`,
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
      piEnv.onRenderTokenMap(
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
    const normalizedMsgs = messages.map((m) => object(m) ?? {});
    const editHooks = createContextEditRenderHooks(normalizedMsgs);
    const editPanel = buildPiCurrentEditPanel();
    if (editPanel) build.append(editPanel);
    renderContext(build, { model: snapshot.model?.id, messages, tools }, [], {
      title: '当前上下文',
      contextTotal: total,
      edit: editHooks,
    });
  }
  el('pi-context-bar').hidden = true;
  el('content').replaceChildren(build);
}

export async function renderPiCurrent(force = false): Promise<void> {
  const sessionId = piEnv.getSessionId();
  if (
    sessionId === null ||
    piEnv.isPageSuspended() ||
    document.visibilityState === 'hidden' ||
    piState.currentLoading
  )
    return;
  piState.currentLoading = true;
  const version = piState.currentVersion;
  const controller = newAbortController();
  piState.currentAbort = controller;
  const query = new URLSearchParams({ session: sessionId });
  if (piState.currentInstance) query.set('instance', piState.currentInstance);
  if (piState.currentSnapshotId && piState.currentSnapshot)
    query.set('since', piState.currentSnapshotId);
  if (force) query.set('refresh', '1');
  // Opt in to the bounded payload; older servers ignore the unknown parameter and stay legacy.
  query.set('compact', '1');
  try {
    const result = await api<PiCurrentView>(`/api/pi/current?${query}`, {
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (version !== piState.currentVersion) return;
    piEnv.onClearOperationError('pi-current');
    if (result.state === 'ready' && result.snapshot) {
      const changedSnapshot = piState.currentSnapshotId !== result.snapshotId;
      piState.currentSnapshot = result.snapshot;
      piState.currentTokens = result.tokens;
      piState.currentSnapshotId = result.snapshotId;
      if (changedSnapshot && piEnv.getMode() === 'pi-current') {
        if (isInlineEditing()) {
          // Keep the open editor's DOM and draft untouched until editing ends.
          piState.pendingEditReload = sessionId;
        } else {
          void loadSessionEditState(sessionId, { silent: true });
        }
      }
    } else if (result.state !== 'ready') {
      piState.currentTokens = undefined;
      piState.currentSnapshot = undefined;
      piState.currentSnapshotId = undefined;
    }
    piState.currentView = result;
    piEnv.onApplySessionTitle();
    showPiCurrent(result);
  } catch (error) {
    if (version !== piState.currentVersion || isAbort(error)) return;
    piState.currentView = {
      state: 'error',
      instances: [],
      error: error instanceof Error ? error.message : String(error),
    };
    piState.currentKey = '';
    if (piEnv.getMode() === 'pi-current') {
      showPiCurrent(piState.currentView);
      piEnv.onShowError(error, 'pi-current');
    }
  } finally {
    if (piState.currentAbort === controller) {
      piState.currentAbort = undefined;
      piState.currentLoading = false;
    }
  }
}

// 来源归属与操作贴在上下文区顶部：隐藏会话、清理已消失来源在历史视图和请求视图里都可达，
// 但历史内容本身只在没有选中请求时显示。
export function piSourceBar(source: PiSource, extra: HTMLElement[] = []): HTMLElement {
  const bar = node('div', undefined, 'pi-source-bar');
  bar.append(
    node(
      'span',
      `pi 来源：${source.path ?? source.id}。历史来自 pi，不代表实际发送的完整请求。`,
      'pi-source',
    ),
  );
  if (
    source.conflict ||
    piState.sources.filter((item) => item.sessionId === source.sessionId).length > 1
  )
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
export function renderPiBar(): void {
  const bar = el('pi-context-bar');
  const source = currentPiSource();
  const visible =
    piEnv.getMode() !== 'pi-current' &&
    source !== undefined &&
    !source.hidden &&
    piEnv.getDetail() !== null;
  const key = visible ? JSON.stringify(source) : '';
  const hidden = !visible;
  if (key === piState.barKey && bar.hidden === hidden) return;
  piState.barKey = key;
  bar.hidden = hidden;
  bar.replaceChildren();
  if (visible && source) {
    const history = node('button', '查看 pi 历史');
    history.type = 'button';
    history.addEventListener('click', () => {
      piEnv.onSwitchToHistory();
    });
    bar.append(piSourceBar(source, [history]));
  }
}

export function piActionButton(label: string, source: PiSource, action: string): HTMLButtonElement {
  const button = node('button', label);
  const errorScope = `action:pi:${source.id}:${action}`;
  button.type = 'button';
  button.addEventListener('click', async () => {
    if (piState.pendingActions.has(source.id)) return;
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
    piState.pendingActions.add(source.id);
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
      piEnv.onClearOperationError(errorScope);
      if (action === 'delete-missing' || action === 'hide') {
        piEnv.onInvalidateHomeSnapshot();
        // 清理后该会话已不存在；隐藏后它也不再出现在列表里。留在原地址只会看到空页。
        if (source.sessionId === piEnv.getSessionId()) {
          location.href = '/';
          return;
        }
        if (action === 'delete-missing') await piEnv.onRefresh();
      }
      await refreshPi();
      if (piEnv.getSessionId() === null) await piEnv.onRefresh();
    } catch (error) {
      piEnv.onShowError(error, errorScope, label);
    } finally {
      piState.pendingActions.delete(source.id);
    }
  });
  return button;
}

export function renderPiSync(status: PiSyncStatus | null): void {
  piState.latestSyncStatus = status;
  const panel = el('pi-hidden-sessions');
  panel.replaceChildren();
  const hiddenSources =
    piEnv.getSessionId() === null
      ? piEnv.getHomeHiddenSources()
      : piState.sources.filter((item) => item.hidden);
  panel.hidden = hiddenSources.length === 0;
  const busy = status?.phase === 'scanning' || status?.phase === 'importing';
  const synchronize = async (
    button: HTMLButtonElement,
    body: { mode: 'all' | 'failed'; root?: string; path?: string },
  ) => {
    if (piState.syncStarting || button.disabled) return;
    piState.syncStarting = true;
    button.disabled = true;
    try {
      await api('/api/pi/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      piState.syncActionError = '';
      showToast('已触发历史同步');
      await refreshPi();
    } catch (error) {
      piState.syncActionError = `历史同步失败：${error instanceof Error ? error.message : String(error)}`;
      updatePiSyncError(null);
    } finally {
      piState.syncStarting = false;
      const running =
        piState.latestSyncStatus?.phase === 'scanning' ||
        piState.latestSyncStatus?.phase === 'importing';
      button.disabled = running;
      for (const root of [el('pi-sync'), el('pi-sync-failures')])
        for (const current of root.querySelectorAll<HTMLButtonElement>('button'))
          current.disabled = running;
    }
  };
  const button = node('button', busy ? '同步中…' : '立即同步');
  button.type = 'button';
  button.disabled = piState.syncStarting || busy;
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
    details.open = piState.syncFailuresExpanded;
    details.addEventListener('toggle', () => {
      piState.syncFailuresExpanded = details.open;
    });
    details.append(node('summary', `${failures.length} 个历史来源待处理（展开查看原因）`));
    const retryAll = node('button', '重试失败来源');
    retryAll.type = 'button';
    retryAll.disabled = piState.syncStarting || busy;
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
      retry.disabled = piState.syncStarting || busy;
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
export function piSystemContent(message: Record<string, unknown>): string | string[] {
  const sections = object(message.sections);
  if (!sections) return typeof message.content === 'string' ? message.content : '';
  return Object.values(sections).filter((value): value is string => typeof value === 'string');
}

export function piContent(value: unknown, calls: Map<string, string>): unknown {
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
export function piDisplay(
  message: Record<string, unknown>,
  calls: Map<string, string>,
): Record<string, unknown> {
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

export function piUsageText(usage: Record<string, unknown>): string {
  return piUsageLabels
    .map(([key, label]) => {
      const value = usage[key];
      return `${label} ${typeof value === 'number' ? formatTokens(value) : '—'}`;
    })
    .join(' · ');
}

export function piModelLabel(message: Record<string, unknown>): string | undefined {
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
export function piMetaLines(message: Record<string, unknown>): string[] {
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

export function piMessageView(
  message: Record<string, unknown>,
  index: number,
  calls: Map<string, string>,
  expanded: boolean,
): HTMLElement {
  const excluded =
    message.role === 'assistant' &&
    (message.stopReason === 'error' || message.stopReason === 'aborted');
  const item = renderMessage(piDisplay(message, calls), index, calls, expanded, excluded);
  if (message.role === 'user' && piState.inferredUserTokens[index] !== undefined) {
    item.append(
      node(
        'p',
        `按 pi 历史用量差值反推 ≈${formatTokens(piState.inferredUserTokens[index] ?? 0)} token（请求内容未完全验证）`,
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

export function piGroup(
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
): HTMLDetailsElement {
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

// 汇总行的字段都随新条目变化；用它判断「历史有没有变」，不必比对展开后的整棵投影。
export function piSourceRevision(source: PiSource): string {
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
export function getPiDetail(path: string, revision: string): Promise<PiDetail> {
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
export function cancelPiDetails(keepPath?: string): void {
  for (const [path, entry] of pendingPiDetails) {
    if (path === keepPath) continue;
    entry.controller?.abort();
  }
}

// 历史只在没有选中请求时占据上下文区；选中请求时同一块区域显示请求上下文，两者不并排。
export async function renderPiHistory(): Promise<void> {
  if (piEnv.getMode() === 'pi-current') return;
  const content = el('content');
  const source = currentPiSource();
  const sessionId = piEnv.getSessionId();
  if (sessionId === null || !source || source.hidden) {
    if (piState.detailKey) {
      piState.detailKey = '';
      piState.detailSequence++;
      cancelPiDetails();
    }
    piEnv.onClearOperationError('pi-detail-read');
    if (piState.historyViewLeaf || !piEnv.getDetail()) el('token-map').replaceChildren();
    return;
  }
  const revision = piSourceRevision(source);
  // 冲突状态来自同 sessionId 的来源数量，不在 source 自身字段里，也要进入指纹。
  const peers = piState.sources.filter((item) => item.sessionId === source.sessionId).length;
  const key = [
    revision,
    peers,
    piState.leaf ?? '',
    piState.historyViewLeaf ?? '',
    piState.historyJumpLeaf ?? '',
    source.requestOnly ? piEnv.getCurrentRecords().length : '',
  ].join('|');
  if (key === piState.detailKey) return;
  if (source.requestOnly) {
    piState.detailKey = key;
    piState.detailSequence++;
    cancelPiDetails();
    piEnv.onClearOperationError('pi-detail-read');
    piState.chart = undefined;
    piEnv.onRenderChart();
    if (
      piEnv.getMode() === 'raw' ||
      (!piState.historyViewLeaf && (piEnv.getDetail() !== null || piEnv.getCurrentRecords().length))
    )
      return;
    piEnv.onRenderTabs();
    setMetaText('');
    const items = piEnv.getCurrentRecords();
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
        piState.historyViewLeaf = undefined;
        piState.historyJumpLeaf = undefined;
        piEnv.onSelectRequest(id);
      });
      parts.push(back);
    }
    appendState.generation++;
    el('token-map').replaceChildren();
    content.replaceChildren(...parts);
    return;
  }
  // 被后来的渲染取代时把指纹还回去，否则同一份输入再也不会重试（历史点会永远空着）。
  const abandon = () => {
    if (piState.detailKey === key) piState.detailKey = '';
  };
  const firstRender = piState.detailKey === '';
  const version = ++piState.detailSequence;
  piState.detailKey = key;
  if (firstRender && (piState.historyViewLeaf || piEnv.getDetail() === null))
    el('token-map').replaceChildren(
      node('p', '正在加载历史上下文的 Token 分布…', 'empty is-loading'),
    );
  if (piEnv.getDetail() === null && piEnv.getCurrentRecords().length === 0 && firstRender) {
    content.replaceChildren(node('p', '正在加载历史上下文…', 'empty is-loading'));
    void api<{
      entries: { id: string; type: string; timestamp: string | null; text: string | null }[];
    }>(`/api/pi/sessions/${encodeURIComponent(source.id)}/preview`)
      .then((preview) => {
        if (
          version !== piState.detailSequence ||
          piEnv.getDetail() !== null ||
          piEnv.getCurrentRecords().length ||
          piState.detailKey !== key ||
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
    piState.leaf === undefined
      ? '?compact=1'
      : `?compact=1&leaf=${encodeURIComponent(piState.leaf)}`;
  const detailPath = `/api/pi/sessions/${encodeURIComponent(source.id)}${query}`;
  // 前一次渲染遗留的在途请求已经没用了，先取消，免得占住后端的单并发队列。
  cancelPiDetails(detailPath);
  const result = await getPiDetail(detailPath, revision).catch((error): null => {
    if (version !== piState.detailSequence) return null;
    // 被我们自己取消：把指纹还回去，下一次轮询重新拉取，页面不会停在空白。
    if (isAbort(error)) {
      abandon();
      return null;
    }
    piEnv.onShowError(error, 'pi-detail-read');
    piState.detailKey = '';
    piState.chart = undefined;
    piEnv.onRenderChart();
    if (piState.historyViewLeaf || piEnv.getDetail() === null) el('token-map').replaceChildren();
    if (piEnv.getDetail() !== null || piEnv.getCurrentRecords().length) return null;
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
  if (version !== piState.detailSequence) {
    abandon();
    return;
  }
  const jumpLeaf = piState.historyJumpLeaf;
  const historical = jumpLeaf
    ? await getPiDetail(
        `/api/pi/sessions/${encodeURIComponent(source.id)}?compact=1&leaf=${encodeURIComponent(jumpLeaf)}`,
        revision,
      ).catch((error: unknown) => {
        if (version === piState.detailSequence && jumpLeaf === piState.historyJumpLeaf) {
          abandon();
          if (!isAbort(error)) piEnv.onShowError(error, 'pi-detail-read');
        }
        return null;
      })
    : null;
  if (version !== piState.detailSequence || jumpLeaf !== piState.historyJumpLeaf) {
    abandon();
    return;
  }
  if (!jumpLeaf || historical) piEnv.onClearOperationError('pi-detail-read');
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
  if (chartKey !== piState.chartKey) {
    piState.chartKey = chartKey;
    piState.chart = { sourceId: source.id, items: replies };
    piEnv.onRenderChart();
  }
  if (
    piEnv.getMode() === 'raw' ||
    (!piState.historyViewLeaf && (piEnv.getDetail() !== null || piEnv.getCurrentRecords().length))
  )
    return;
  piEnv.onRenderTabs();
  // 页面每 2 秒轮询一次；指纹没变就不动 DOM。否则折叠状态、展开的块和滚动位置每轮都会被
  // 重置，看起来就是页面在跳动。
  // 先在游离节点里搭好再一次性替换：中间没有「内容已清空、新内容还没到」的高度塌陷。
  const build = node('div', undefined, 'pi-build');
  const leaves = Array.isArray(result.leaves) ? result.leaves : [];
  let selector: HTMLElement[] = [];
  if (leaves.length) {
    const selectEl = node('select');
    selectEl.setAttribute('aria-label', '历史分支');
    for (const leaf of leaves) {
      const option = node('option', leaf);
      option.value = leaf;
      selectEl.append(option);
    }
    selectEl.value = piState.leaf ?? result.selectedLeaf ?? leaves[leaves.length - 1] ?? '';
    selectEl.addEventListener('change', () => {
      piEnv.onStopWaitingForLatest();
      piState.historyViewLeaf = 'current';
      piState.historyJumpLeaf = undefined;
      piState.leaf = selectEl.value;
      piState.chart = undefined;
      piEnv.onRenderChart();
      void renderPiHistory();
    });
    selector = [node('label', '历史分支 '), selectEl];
  }
  build.append(piSourceBar(source, selector));
  if (piState.historyViewLeaf && piState.historyViewLeaf !== 'current') {
    const back = node('button', '返回当前历史');
    back.type = 'button';
    back.addEventListener('click', () => {
      piState.historyViewLeaf = 'current';
      piState.historyJumpLeaf = undefined;
      piState.detailKey = '';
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
  tokenState.units = estimate?.units ?? {};
  tokenState.imageUnits = estimate?.imageUnits ?? {};
  tokenState.unknownImages = estimate?.unknownImages ?? [];
  tokenState.unknownReasoning = estimate?.unknownReasoning ?? [];
  tokenState.legacy = typeof estimate?.scale === 'number';
  tokenState.profile = profileOf(estimate?.scale);
  tokenState.ready =
    Object.keys(tokenState.units).length > 0 || Object.keys(tokenState.imageUnits).length > 0;
  // 历史投影不对应某一次完整请求，不能用某次请求的输入量计算各块占比。
  tokenState.base = undefined;
  tokenState.baseMeasured = false;
  tokenState.droppedThinking = {};
  tokenState.backfilledTokens = {};
  tokenState.inferredUserTokens = undefined;
  clearDiffJumpFocus();
  if (estimate) {
    const tools = tokenState.units.tools ?? 0;
    const estimated = estimate.estimated ?? 0;
    const images = Object.values(tokenState.imageUnits).reduce((sum, count) => sum + count, 0);
    const scaled =
      Math.round(tools * tokenState.profile.tools) +
      Math.round((estimated - tools - images) * tokenState.profile.messages) +
      images;
    const notes = [
      `分块估算合计 ≈${formatTokens(scaled)} token${tokenState.unknownImages.length || tokenState.unknownReasoning.length ? '（仅含已知部分，不含未知图片或推理状态）' : ''}`,
    ];
    if (images) notes.push('图片按 GPT-5.4 规则参考估算');
    if (tokenState.profile.hidden !== null)
      notes.push(`基线估算值 ≈${formatTokens(tokenState.profile.hidden)} token`);
    else notes.push('该后端未标定，按 1:1 计数');
    build.append(
      node('p', `${notes.join(' · ')}；历史投影不对应单次请求，不显示输入占比。`, 'pi-usage'),
    );
  }
  piState.inferredUserTokens = earlierEntries.length ? {} : (result.inferredUserTokens ?? {});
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
    const sourceEntry = object(entry?.sourceEntry);
    if (!Array.isArray(entry?.messages)) continue;
    for (const message of entry.messages) {
      if (object(message))
        sourceIds.push(typeof sourceEntry?.id === 'string' ? sourceEntry.id : undefined);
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
    piEnv.onRenderTokenMap(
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
    const groupKey = groupKeyOf(item);
    if (groupKey !== undefined) previousGroups.set(groupKey, item);
  }
  const fresh = Array.from(build.querySelectorAll<HTMLDetailsElement>('details'));
  for (const item of fresh) {
    if (!groupPopulate.has(item)) continue;
    const groupKey = groupKeyOf(item);
    const before = groupKey === undefined ? undefined : previousGroups.get(groupKey);
    if (!before) continue;
    item.open = before.open;
    if (!before.open) continue;
    groupPopulate.get(item)?.();
    const oldBlocks = Array.from(before.querySelectorAll<HTMLDetailsElement>('details'));
    const newBlocks = Array.from(item.querySelectorAll<HTMLDetailsElement>('details'));
    newBlocks.forEach((blockEl, index) => {
      const old = oldBlocks[index];
      if (old?.className === blockEl.className) blockEl.open = old.open;
    });
  }
  const generation = ++appendState.generation;
  const roundsToAppend = Array.from(context.children, (item) => item as HTMLElement);
  context.replaceChildren();
  content.replaceChildren(...Array.from(build.children));
  appendBatched(context, roundsToAppend, generation);
}

export function updatePiSyncError(status: PiSyncStatus | null): void {
  if (status) {
    piState.syncStatusError =
      status.phase === 'failed' || (status.failed ?? 0) > 0 || status.error
        ? `历史同步失败：${status.error || `${status.failed ?? 0} 个来源未同步`}`
        : '';
  }
  const messages = [piState.syncActionError, piState.syncStatusError, piState.sourcesError].filter(
    Boolean,
  );
  const warning = el('pi-sync-error');
  const nextText = messages.join('\n');
  const nextHidden = messages.length === 0;
  if (warning.textContent !== nextText) warning.textContent = nextText;
  if (warning.hidden !== nextHidden) warning.hidden = nextHidden;
}

let piRefreshSequence = 0;

export async function refreshPi(): Promise<void> {
  const seq = ++piRefreshSequence;
  const sessionId = piEnv.getSessionId();
  if (!el('pi-sync').children.length) renderPiSync(null);
  let historyStarted = false;
  // 已加载的来源继续显示；后台轮询不再插入初次加载提示，避免页面每两秒跳动。
  if (sessionId !== null && !piState.sourcesAvailable && !piState.sourcesError)
    piState.sourcesError = '正在加载历史来源，列表尚未完整。';
  updatePiSyncError(null);
  const sourcesRequest = (async () => {
    if (sessionId === null) return piState.sources;
    const selected = await api<{ sources: PiSource[] }>(
      `/api/pi/sessions?session=${encodeURIComponent(sessionId)}`,
    );
    if (!Array.isArray(selected.sources)) throw new Error('Invalid session sources');
    if (seq !== piRefreshSequence) return selected.sources;
    piState.sources = [...selected.sources];
    piState.sourcesAvailable = true;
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
      if (sessionId === null || piState.sourcesAvailable) piState.sourcesError = '';
      piEnv.onClearOperationError('pi-sources-read');
      updatePiSyncError(null);
    },
    (error: unknown) => {
      if (seq !== piRefreshSequence) return;
      piState.sourcesError = 'pi 历史来源读取失败；现有请求仍可查看。';
      piEnv.onShowError(error, 'pi-sources-read');
      updatePiSyncError(null);
    },
  );
  const syncRequest = api<PiSyncStatus>('/api/pi/sync');
  if (sessionId === null) piEnv.onRefreshHomeCosts();
  void syncRequest.then(
    (status) => {
      if (seq !== piRefreshSequence) return;
      piEnv.onClearOperationError('pi-sync-read');
      updatePiSyncError(status);
    },
    (error: unknown) => {
      if (seq !== piRefreshSequence) return;
      piState.syncStatusError = '历史同步状态读取失败。';
      piEnv.onShowError(error, 'pi-sync-read');
      updatePiSyncError(null);
    },
  );
  const [sourcesResult, syncResult] = await Promise.allSettled([sourcesRequest, syncRequest]);
  if (seq !== piRefreshSequence) return;
  const previousCosts = piEnv.getHomeCostSnapshotKey();
  const previous = `${piState.sourcesAvailable}:${piState.listKey}`;
  if (
    sessionId !== null &&
    sourcesResult.status === 'fulfilled' &&
    Array.isArray(sourcesResult.value)
  ) {
    piState.sources = sourcesResult.value;
    piState.sourcesAvailable = true;
    piState.listKey = JSON.stringify(piState.sources);
  }
  // 同步状态没变就不重建面板：按钮和已隐藏行每 2 秒重来一次会让页面闪动。
  const status = syncResult.status === 'fulfilled' ? syncResult.value : null;
  const syncKey = JSON.stringify([
    status,
    piState.sources
      .filter((item) => item.hidden)
      .map((item) => [item.id, item.hiddenBaselineEstablished]),
  ]);
  if (syncKey !== piState.syncKey) {
    piState.syncKey = syncKey;
    renderPiSync(status);
  }
  if (
    previous !== `${piState.sourcesAvailable}:${piState.listKey}` ||
    previousCosts !== piEnv.getHomeCostSnapshotKey()
  ) {
    if (sessionId === null) piEnv.onRenderHomeOverview();
    else piEnv.onRenderList();
  }
  if (sessionId === null) piEnv.onRefreshSessionTimes();
  renderPiBar();
  if (sessionId !== null && !historyStarted) await renderPiHistory();
}
