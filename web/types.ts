export type KnownAgentId =
  | 'pi'
  | 'dsh'
  | 'hermes'
  | 'claude-code'
  | 'codex'
  | 'opencode'
  | 'openclaw'
  | 'antigravity'
  | 'gemini-cli';

export interface Summary {
  id: string;
  sessionId: string;
  branchId?: string | null;
  historyParentId?: string | null;
  historyEntryId?: string;
  history?: boolean;
  createdAt: string;
  model?: string;
  responseModel?: string | null;
  complete: boolean;
  client?: KnownAgentId;
  cwd?: string | null;
  purpose?: string;
  origin?: 'subagent' | 'side' | 'rewind';
  parentSession?: string | null;
  source?:
    | 'pi-history'
    | 'pi-offline'
    | 'dsh-history'
    | 'hermes-sdk'
    | 'openclaw-plugin'
    | `${KnownAgentId}-history`;
  piCapture?: 'memory' | 'standalone';
  state?: 'in_progress' | 'complete' | 'interrupted' | 'error';
  usage?: unknown;
  cost?: { amount?: number } | null;
  responseId?: string | null;
  sessionName?: string | null;
  firstUser?: string | null;
  // pi-goal 的完成审核：按提示词里的 goal id 归属的会话。
  question?: { goalId: string; objective: string | null } | null;
  contextEdit?: AppliedContextEditSummary;
}

export type CrossEnvAgentId = 'codex' | 'antigravity' | 'pi' | 'dsh' | 'openclaw';

export interface LoomSettings {
  edit: {
    defaultApplyMode: 'manual' | 'auto';
    toolPlaceholderTemplate: string;
  };
  pi: {
    writebackEnabled: boolean;
    writebackMode: 'export-branch' | 'append-edit';
  };
  crossEnv?: {
    extraRoots: Partial<Record<CrossEnvAgentId, string[]>>;
  };
}

export interface LoomSettingsStorageInfo {
  databaseBytes: number;
  walBytes: number;
  backupBytes: number;
  logBytes: number;
  otherBytes: number;
  totalBytes: number;
  backupCount: number;
  reclaimableBytes?: number;
  autoVacuum?: number;
}

export interface LoomSettingsResponse {
  settings: LoomSettings;
  info?: {
    version?: string;
    pid?: number;
    dataDir: string;
    diagnosticLog?: string;
    piRoots: string[];
    dshRoots?: string[];
    agentRoots?: Record<string, string[]>;
    proxyBase: string;
    storage?: LoomSettingsStorageInfo;
  };
}

export type AgentId = 'pi' | 'dsh' | 'hermes' | 'opencode' | 'codex' | 'openclaw' | 'antigravity';

export type AgentConnectionKind =
  | 'managed-shim'
  | 'pi-package'
  | 'dsh-bundle'
  | 'hermes-plugin'
  | 'opencode-plugin'
  | 'openclaw-plugin'
  | 'antigravity-plugin'
  | 'codex-config'
  | 'unmanaged-file'
  | 'none';

export interface DshProfileIntegrationStatus {
  name: string;
  dir: string;
  initialized: boolean;
  connected: boolean;
  installedDependency: boolean;
  desktopManaged?: boolean;
  dependencySpec?: string;
}

export interface HermesIntegrationDetails {
  paired: boolean;
  pairCommand: string;
  contextEditEnabled: boolean;
}

export interface ExternalLoopbackProxyInfo {
  url: string;
  host: string;
  source: 'openai-base-url' | 'model-provider';
  providerId?: string;
}

export interface AgentIntegrationStatus {
  id: AgentId;
  name: string;
  installed: boolean;
  binaryPath: string | null;
  configDir: string;
  configDirExists: boolean;
  connected: boolean;
  connectionKind: AgentConnectionKind;
  canToggle: boolean;
  note?: string;
  installCommand: string;
  uninstallCommand: string;
  profiles?: DshProfileIntegrationStatus[];
  hermes?: HermesIntegrationDetails;
  externalProxy?: ExternalLoopbackProxyInfo;
}

export interface AgentsResponse {
  agents: AgentIntegrationStatus[];
  detectedAt: string;
}

export interface ToggleAgentResponse {
  agent: AgentIntegrationStatus;
  agents?: AgentIntegrationStatus[];
  message: string;
  detectedAt?: string;
}

export type PeerEnvironmentKind = 'windows' | 'wsl';
export type PeerAgentLiveKind = 'managed' | 'unmanaged' | 'none';

export interface PeerAgentStatus {
  id: CrossEnvAgentId;
  name: string;
  installed: boolean;
  configDir: string;
  sessionRoots: string[];
  existingSessionRoots: string[];
  canHistorySync: boolean;
  historySyncEnabled: boolean;
  canLiveConnect: boolean;
  liveConnected: boolean;
  liveConnectionKind: PeerAgentLiveKind;
  liveNote?: string;
  externalProxy?: ExternalLoopbackProxyInfo;
}

export interface PeerEnvironmentStatus {
  id: string;
  kind: PeerEnvironmentKind;
  label: string;
  distro?: string;
  username: string;
  homeDir: string;
  agents: PeerAgentStatus[];
}

export interface CrossEnvDetectionResult {
  hostKind: 'wsl' | 'windows' | 'other';
  hostDistro?: string;
  supported: boolean;
  environments: PeerEnvironmentStatus[];
  detectedAt: string;
  note?: string;
}

export interface ToggleCrossEnvResponse {
  result: CrossEnvDetectionResult;
  settings: LoomSettings;
  message: string;
}

export type ContextAnchor =
  | { kind: 'system' }
  | { kind: 'tool_result'; callId: string; toolName?: string }
  | { kind: 'tool_call'; callId: string; toolName?: string; block?: boolean }
  | {
      kind: 'message';
      role: string;
      contentHash: string;
      occurrence: number;
      piEntryId?: string;
    };

export type ContextEditOp =
  | { id: string; op: 'delete'; anchor: ContextAnchor }
  | { id: string; op: 'placeholder'; anchor: ContextAnchor; text?: string }
  | { id: string; op: 'replace_text'; anchor: ContextAnchor; text: string; partIndex?: number }
  | { id: string; op: 'strip_reasoning'; anchor: ContextAnchor }
  | { id: string; op: 'keep'; anchor: ContextAnchor }
  | {
      id: string;
      op: 'insert_after';
      anchor: ContextAnchor | { kind: 'tail' };
      role: 'user' | 'assistant' | 'system';
      text: string;
    };

export interface ContextPresetRule {
  kind: 'placeholder_old_tool_outputs' | 'strip_old_reasoning';
  keepRecentTurns: number;
  minTokens?: number;
  placeholderTemplate?: string;
}

export interface ContextPreset {
  id: string;
  name: string;
  description: string;
  builtin: boolean;
  rules: ContextPresetRule[];
  createdAt: string;
  updatedAt: string;
}

export interface ContextEditPlan {
  ops: ContextEditOp[];
  presetIds: string[];
  baselineSource?: 'pi-current' | 'latest-request';
}

export interface SessionContextEditState {
  sessionId: string;
  enabled: boolean;
  draft: ContextEditPlan;
  active: ContextEditPlan;
  draftRevision: number;
  activeRevision: number;
  updatedAt: string | null;
  appliedAt: string | null;
}

export interface AppliedContextEditSummary {
  appliedRevision: number;
  protocol: 'openai-chat' | 'anthropic' | 'openai-responses' | 'unsupported';
  changed: boolean;
  matchedOps: number;
  unmatchedOps: number;
  deletedCount: number;
  modifiedCount: number;
  placeholderCount: number;
  strippedReasoningCount: number;
  insertedCount: number;
  earliestChangedIndex: number | null;
  presetIds: string[];
  skippedReason?: string;
  error?: string;
}

export interface ContextEditPreviewItem {
  index: number;
  anchor: ContextAnchor;
  role: string;
  toolName?: string;
  callId?: string;
  hasReasoning: boolean;
  hasToolCalls: boolean;
  isToolResult: boolean;
  originalText: string;
  effectiveText: string;
  /** Structured content after block/part-level edits, when the item changed. */
  effectiveContent?: unknown;
  originalTokens: number;
  effectiveTokens: number;
  status:
    | 'unchanged'
    | 'deleted'
    | 'paired-deleted'
    | 'placeholder'
    | 'modified'
    | 'reasoning-stripped';
  opId?: string;
  source?: 'manual' | 'preset';
  pairedWithCallIds?: string[];
  reasoningStripped?: boolean;
  deletedCallIds?: string[];
  textCleared?: boolean;
}

export type CachePaybackStatus =
  | 'no-change'
  | 'no-cache-loss'
  | 'instant-gain'
  | 'payback'
  | 'never';

export interface ContextCacheImpact {
  status: CachePaybackStatus;
  preservedPrefixTokens: number;
  invalidatedTokens: number;
  savedTokensPerTurn: number;
  pricingSource: 'model' | 'assumed';
  model: string | null;
  provider: string | null;
  period: string | null;
  rates: {
    input: number;
    cacheRead: number;
    cacheWrite: number;
    rebuild: number;
  } | null;
  rebuildToReadRatio: number;
  cacheMissPenaltyUsd: number | null;
  nextTurnNetExtraUsd: number | null;
  savingPerTurnUsd: number | null;
  nextTurnExtraCacheReadEqTokens: number;
  breakEvenTurns: number | null;
}

export interface ContextEditPreviewResult {
  baselineSource: 'pi-current' | 'latest-request' | 'none';
  baselineRecordId?: string;
  totalOriginalTokens: number;
  totalEffectiveTokens: number;
  tokenDelta: number;
  earliestChangedIndex: number | null;
  changedCount: number;
  deletedCount: number;
  modifiedCount: number;
  placeholderCount: number;
  strippedReasoningCount: number;
  unmatchedOps: number;
  protocolUncertain?: boolean;
  cacheImpact?: ContextCacheImpact;
  items: ContextEditPreviewItem[];
}

export interface SessionContextEditResponse {
  state: SessionContextEditState;
  settings: LoomSettings;
  presets: ContextPreset[];
  preview: ContextEditPreviewResult;
  baselineMessages?: Record<string, unknown>[];
  baselineModel?: string;
  baselineTools?: unknown[];
}

export type BlockSelectUnit =
  | { id: string; kind: 'message'; messageIndex: number; label: string; tokens: number }
  | { id: string; kind: 'thinking'; messageIndex: number; label: string; tokens: number }
  | { id: string; kind: 'text'; messageIndex: number; label: string; tokens: number }
  | {
      id: string;
      kind: 'call';
      messageIndex: number;
      callId: string;
      label: string;
      tokens: number;
    }
  | {
      id: string;
      kind: 'system_section';
      messageIndex: number;
      start: number;
      end: number;
      label: string;
      tokens: number;
    };

export type ContextEditCardAction =
  | { kind: 'revert_message'; messageIndex: number }
  | { kind: 'revert_round'; messageIndexes: number[] }
  | { kind: 'revert_thinking'; messageIndex: number }
  | { kind: 'revert_call'; messageIndex: number; callId: string }
  | { kind: 'revert_text'; messageIndex: number; partIndex?: number }
  | { kind: 'replace_text'; messageIndex: number; text: string; partIndex?: number }
  | { kind: 'placeholder'; messageIndex: number; text: string }
  | { kind: 'replace_section'; messageIndex: number; start: number; end: number; text: string };

export interface ContextEditRenderHooks {
  active: boolean;
  previewOnly: boolean;
  itemsByIndex: Map<number, ContextEditPreviewItem>;
  draftOps: readonly ContextEditOp[];
  isUnitSelected: (unitId: string) => boolean;
  toggleUnits: (units: BlockSelectUnit[], select: boolean) => void;
  registerCheckbox: (unitIds: string[], checkbox: HTMLInputElement, host?: HTMLElement) => void;
  setInlineEditing: (editing: boolean) => void;
  estimateInlineCacheHint?: (
    messageIndex: number,
    nextText: string,
    sectionRange?: { start: number; end: number },
  ) => string;
  onAction: (action: ContextEditCardAction) => Promise<boolean>;
}

export interface RequestEditDiffResponse {
  changed: boolean;
  changes: RequestTextChange[];
  contextEdit: AppliedContextEditSummary | null;
}

export interface AgentSessionModelSummary {
  model: string;
  provider: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  calls: number | null;
  cost: number | null;
  updatedAt: string | null;
}

export interface AgentSessionUsageSummary {
  agent: KnownAgentId;
  sourceId: string;
  backend: string;
  replies: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  cacheHitRate: number | null;
  cost: { amount: number; covered: number; count: number };
  models: AgentSessionModelSummary[];
}

export interface HomeWorkspaceSummary {
  cwd: string | null;
  count: number;
  updated: string | null;
}

export interface HomeSessionRow {
  key: string;
  sessionId: string;
  sourceId: string | null;
  conflict: boolean;
  cwd?: string | null;
  sessionName: string | null;
  firstUser: string | null;
  question: Summary['question'];
  client?: Summary['client'];
  origin?: Summary['origin'];
  parentSession?: Summary['parentSession'];
  piCapture?: Summary['piCapture'];
  requests: number;
  interrupted: number;
  tokens: number | null;
  tokenCount: number;
  model: string | null;
  updated: string | null;
  cost: { amount: number; covered: number; count: number };
  source?: PiSource;
  agentSource?: {
    agent: KnownAgentId;
    id: string;
    path: string;
    dir: string;
    root: string;
    backend: string;
    artifactKind: 'file' | 'dir';
    status: string;
    replies: number;
    truncated?: boolean;
  };
  dshSource?: {
    id: string;
    path: string;
    dir: string;
    root: string;
    backend: 'jsonl' | 'sqlite';
    status: string;
    replies: number;
    truncated?: boolean;
  };
  loomDeleted?: boolean;
  trashKind?: 'loom' | 'pi' | 'dsh' | 'agent';
  deletedAt?: string;
  expiresAt?: string;
  piFileArchived?: {
    archiveName: string;
    sha256: string;
    originalBytes: number;
    compressedBytes: number;
  };
  dshFileArchived?: {
    archiveName: string;
    sha256: string;
    fileCount: number;
    originalBytes: number;
    compressedBytes: number;
  };
  localFileArchived?: {
    kind: 'file' | 'dir' | 'deferred';
    archiveName: string;
    sha256: string;
    fileCount: number;
    originalBytes: number;
    compressedBytes: number;
  };
  workspaceStatus?: 'missing' | 'temporary';
  env?: SessionEnvironmentKind;
  envDistro?: string;
}

export interface BackendProfile {
  // 基线估算值：只含一句「hi」的请求也要付这么多，和请求内容无关；null = 未实测。
  hidden: number | null;
  // 本地计数 → 该后端口径的系数，消息与工具定义分别标定。
  messages: number;
  tools: number;
}

export interface TokenEstimate {
  // 真实后端模型（来自响应），token 估算强依赖它。
  backend: string | null;
  // 新服务返回 { hidden, messages, tools }；旧服务返回一个数（所有块同乘），重启服务后才会变。
  scale: BackendProfile | number;
  units: Record<string, number>;
  imageUnits?: Record<string, number>;
  unknownImages?: string[];
  unknownReasoning?: string[];
  estimated: number;
  // 补显示的思考的本地估算 token（按消息下标）：它们没随请求发出，不在 units 里。
  backfilled?: Record<number, number>;
}

export interface Detail extends Summary {
  messageOrigins?: Record<number, { role: string; customType?: string }>;
  requestBodyBytes?: number;
  requestProtocol?: 'responses' | 'anthropic' | 'google-interactions';
  status: number;
  branchId: string | null;
  error: string | null;
  request: { model?: string; messages: Record<string, unknown>[]; tools?: unknown };
  forwardedRequest: unknown;
  // 流式读取时，逐字节相同的转发体不再下发；这里用它把 request 直接当作转发体。
  forwardedSame?: boolean;
  response: { complete: boolean; messages: Record<string, unknown>[]; raw: string; usage: unknown };
  inferredUserTokens?: { index: number; tokens: number };
  tokens?: TokenEstimate;
  // pi 侧有、这次请求没带的思考：按请求里的消息下标给出，来源见 piThinkingSource。
  piThinking?: Record<string, string>;
  piThinkingSource?: 'pi-request' | 'pi-history';
  piMessages?: { captured: number; sent: number };
  // 扩展在 bili 改写前送来、并被这条记录认领的 pi 原始请求。
  piRequest?: string | null;
}

export interface PiSource {
  id: string;
  sessionId: string;
  path?: string;
  cwd?: string | null;
  status?: string;
  hidden?: boolean;
  hiddenBaselineEstablished?: boolean;
  conflict?: boolean;
  requestOnly?: number | boolean;
  temporaryWorkspace?: number;
  // 当前 generation 的文件偏移：追加条目时会变，用它判断历史有没有更新。
  activeGeneration?: string | number | null;
  activeOffset?: number | null;
  // 由服务端从导入的 pi 条目汇总；历史会话没有 Loom 请求记录也能显示标题与用量。
  sessionName?: string | null;
  firstUser?: string | null;
  lastModel?: string | null;
  updatedAt?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  cachePairedInputTokens?: number | null;
  cachePairedReadTokens?: number | null;
  totalTokens?: number | null;
  replies?: number | null;
  parentPath?: string | null;
  parentAvailable?: number | boolean | null;
  inheritedTokens?: number | null;
  inheritedReplies?: number | null;
  inheritedTokenReplies?: number | null;
  tokenReplies?: number | null;
  sessionCosts?: { amount: number; covered: number; count: number };
  cloneCosts?: {
    inherited: { amount: number; covered: number; count: number };
    current: { amount: number; covered: number; count: number };
  };
}

export interface PiDetail {
  inferredUserTokens?: Record<string, number>;
  tools?: unknown[];
  leaves?: string[];
  selectedLeaf?: string;
  projection?: {
    messages?: unknown[];
    diagnostics?: unknown[];
    path?: unknown[];
    projectedEntries?: unknown[];
  };
  // 历史没有 Loom 请求记录可算 token，服务端按与请求相同的方式对投影消息做本地估算。
  tokens?: {
    units?: Record<string, number>;
    imageUnits?: Record<string, number>;
    unknownImages?: string[];
    unknownReasoning?: string[];
    scale?: unknown;
    estimated?: number;
  };
}

export interface PiCurrentSnapshot {
  messageOrigins?: Record<number, { role: string; customType?: string }>;
  capturedAt: string;
  source?: 'session-file' | 'runtime';
  sourcePath?: string;
  recordedAt?: string;
  partial?: boolean;
  branchId: string | null;
  contextFormat?: 'request';
  systemPrompt: string;
  messages: unknown[];
  tools: unknown[];
  model: { provider: string | null; id: string | null; api: string | null } | null;
  thinkingLevel: string | null;
  busy?: boolean;
  sessionName?: string;
  omitted?: { images: number; bytes: number };
}

export interface PiCurrentView {
  state: 'offline' | 'waiting' | 'conflict' | 'unsupported' | 'ready' | 'error';
  instances: { instanceId: string; branchId: string | null }[];
  instanceId?: string;
  snapshotId?: string;
  snapshot?: PiCurrentSnapshot;
  tokens?: TokenEstimate;
  error?: string;
  unchanged?: boolean;
}

export interface PiSyncStatus {
  phase?: string;
  completed?: number;
  total?: number;
  failed?: number;
  error?: string | null;
  failures?: {
    root: string;
    path?: string;
    error?: string;
    status?: 'failed' | 'pending' | 'retrying';
    failedAt?: string;
    lastAttemptAt?: string;
  }[];
  dsh?: PiSyncStatus;
  agents?: Record<string, PiSyncStatus>;
}

export type MetaTone = 'ok' | 'warn' | 'danger' | 'mono' | 'muted' | 'accent';
export type HomeView = 'active' | 'trash';
export type HomeSessionAgentFilter = '' | KnownAgentId | 'proxy';
export type SessionEnvironmentKind = 'windows' | 'wsl';
export type HomeSessionEnvFilter = '' | SessionEnvironmentKind;
export type HomeSessionQuickFilter =
  | ''
  | 'duplicates'
  | 'dead_workspace'
  | 'empty_failed'
  | 'subagent'
  | 'stale_30d'
  | 'stale_90d';
export type SessionSort = 'requests' | 'tokens' | 'cost' | 'model' | 'updated';

export interface HomeDuplicateGroup {
  groupKey: string;
  title: string;
  count: number;
  totalRequests: number;
  totalTokens: number;
  totalCost: number;
  costCovered: number;
  latestUpdated: string | null;
  rows: HomeSessionRow[];
}

export interface HomeSelectionEntry {
  key: string;
  sessionId: string;
  sourceId: string | null;
  hasPiHistory: boolean;
  hasDshHistory?: boolean;
  hasHermesHistory?: boolean;
  hasOpenCodeHistory?: boolean;
  hasCodexHistory?: boolean;
  hasOpenClawHistory?: boolean;
  hasAntigravityHistory?: boolean;
}

export type HomeSessionDeleteKind = 'all' | 'loom' | 'pi';

export interface ConfirmDialogOption {
  id: string;
  label: string;
  count?: number | null;
  checked: boolean;
}

export interface ConfirmDialogExtraOption {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onToggle(checked: boolean): void;
}

export interface ConfirmDialogStep {
  title: string;
  message: string;
  details?: string[];
  optionsTitle?: string;
  options?: ConfirmDialogOption[];
  onOptionToggle?: (id: string, checked: boolean) => void;
  extraOption?: ConfirmDialogExtraOption;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmDisabled?: boolean;
  tone?: 'primary' | 'danger';
}

export type ConfirmDialogStepInput = ConfirmDialogStep | (() => ConfirmDialogStep);

export interface ContentViewState {
  open: boolean;
  raw?: boolean;
  wrapped?: boolean;
  foldedLines?: number[] | undefined;
}

export interface ContentViewControl {
  key: string;
  read(): Partial<ContentViewState>;
  restore(state: ContentViewState): void;
}

export interface ContentViews {
  states: Map<string, ContentViewState>;
  restored: WeakSet<HTMLElement>;
}

export type JsonWrapState = {
  wrapped: boolean;
  foldedLines?: number[] | undefined;
};

export interface CacheStats {
  input: number | undefined;
  output: number | undefined;
  cached: number | undefined;
  // Percentage 0–100 when the upstream reported both input and cache tokens.
  rate: number | undefined;
}

export type RequestTextChange = {
  path: string;
  kind: 'edit' | 'append';
  before?: string;
  after?: string;
  prefix?: string;
  suffix?: string;
  range?: { start: number; end: number };
};

export type RequestComparison =
  | {
      status: 'compared';
      previousId?: string;
      previousCreatedAt: string;
      changes: RequestTextChange[];
      contextChanges?: RequestTextChange[];
    }
  | { status: 'no-previous' | 'not-captured' | 'previous-not-captured' };

export type ContextDiffIndex = {
  status: RequestComparison['status'] | 'loading';
  toolsHasEdit: boolean;
  toolsWholeChanges: RequestTextChange[];
  toolEdits: Map<number, RequestTextChange[]>;
  appendedMessages: Set<number>;
  messageAppends: Set<number>;
  editedMessages: Set<number>;
  messageEdits: Map<number, RequestTextChange[]>;
  deletedMessages: { index: number; change: RequestTextChange }[];
  pathChanges: Map<string, RequestTextChange[]>;
  allChanges: RequestTextChange[];
};

export type BlockDiffInfo = {
  textChanges: RequestTextChange[];
  extraChanges: RequestTextChange[];
  addedWhole?: boolean;
};

export type TokenMapKind =
  | 'system'
  | 'tools'
  | 'thinking'
  | 'output'
  | 'calls'
  | 'results'
  | 'user'
  | 'plugins'
  | 'unknown'
  | 'unattributed';

export interface TokenMapBlock {
  key: string;
  kind: TokenMapKind;
  label: string;
  tokens: number;
  order: number;
  values: Map<string, unknown>;
  tokensByValue: Map<string, number>;
}

export type RequestComparisonState = {
  id: string;
  block: HTMLDetailsElement;
  body: HTMLElement;
  state: 'idle' | 'loading' | 'loaded' | 'error';
  abort?: AbortController | undefined;
  result?: RequestComparison;
  diff?: ContextDiffIndex;
};

export type DiffJumpTarget =
  | { kind: 'tools' }
  | { kind: 'tool'; toolIndex: number }
  | { kind: 'message'; messageIndex: number; groupKey?: string }
  | { kind: 'deleted'; deletedIndex: number; groupKey?: string };

export interface ModelUsage {
  day: string;
  provider?: string;
  model: string;
  tokens: number;
  tokenCount: number;
  amount: number;
  costCount: number;
  count: number;
}

export interface HomeCostTotal {
  amount: number;
  covered: number;
  count: number;
  cwd?: string | null;
  agent?: KnownAgentId | 'proxy';
  modelUsage?: ModelUsage[];
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  pairedInputTokens?: number;
  inputCount?: number;
  outputCount?: number;
  totalCount?: number;
  cachedCount?: number;
}
