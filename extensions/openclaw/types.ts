export interface OpenClawPluginLogger {
  debug?: (message: string) => void;
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
}

export interface OpenClawHookContext {
  runId?: string;
  jobId?: string;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  workspaceDir?: string;
  modelProviderId?: string;
  modelId?: string;
  agentHarnessId?: string;
  channel?: string;
  channelId?: string;
  trigger?: string;
  contextTokenBudget?: number;
  incognito?: boolean;
}

export interface OpenClawBeforeModelRequestEvent {
  runtime?: string;
  requestKind?: string;
  payload?: unknown;
  provider?: string;
  model?: string;
  messages?: unknown[];
  incognito?: boolean;
}

export interface OpenClawBeforeModelRequestResult {
  payload?: unknown;
}

export interface OpenClawLlmInputEvent {
  runId: string;
  sessionId: string;
  provider: string;
  model: string;
  systemPrompt?: string;
  prompt: string;
  historyMessages: unknown[];
  imagesCount?: number;
  tools?: unknown[];
}

export interface OpenClawUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  total?: number;
  [key: string]: unknown;
}

export interface OpenClawLlmOutputEvent {
  runId: string;
  sessionId: string;
  provider: string;
  model: string;
  resolvedRef?: string;
  harnessId?: string;
  prompt?: string;
  assistantTexts: string[];
  lastAssistant?: unknown;
  usage?: OpenClawUsage;
  contextTokenBudget?: number;
}

export interface OpenClawModelCallStartedEvent {
  runId: string;
  callId: string;
  sessionKey?: string;
  sessionId?: string;
  provider: string;
  model: string;
  api?: string;
  transport?: string;
}

export interface OpenClawModelCallEndedEvent extends OpenClawModelCallStartedEvent {
  durationMs: number;
  outcome: 'completed' | 'error';
  errorCategory?: string;
  failureKind?: 'aborted' | 'connection_closed' | 'connection_reset' | 'terminated' | 'timeout';
  requestPayloadBytes?: number;
  responseStreamBytes?: number;
  timeToFirstByteMs?: number;
  upstreamRequestIdHash?: string;
}

export interface OpenClawSubagentSpawnedEvent {
  childSessionKey?: string;
  childSessionId?: string;
  parentSessionKey?: string;
  parentSessionId?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  label?: string;
}

export interface OpenClawSubagentEndedEvent {
  childSessionKey?: string;
  childSessionId?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
}

export interface OpenClawCommandContext {
  senderId?: string;
  channel?: string;
  args?: string;
  commandBody?: string;
}

export interface OpenClawCommandResult {
  text: string;
}

export interface OpenClawCommandDefinition {
  name: string;
  description: string;
  acceptsArgs?: boolean;
  requireAuth?: boolean;
  handler: (ctx: OpenClawCommandContext) => OpenClawCommandResult | Promise<OpenClawCommandResult>;
}

export interface OpenClawPluginApi {
  id?: string;
  pluginConfig?: Record<string, unknown>;
  config?: Record<string, unknown>;
  logger?: OpenClawPluginLogger;
  on: (
    hookName: string,
    handler: (event: unknown, ctx?: OpenClawHookContext) => unknown,
    opts?: { priority?: number; timeoutMs?: number },
  ) => void;
  registerCommand?: (command: OpenClawCommandDefinition) => void;
}

export interface OpenClawPluginEntry {
  id: string;
  name: string;
  description: string;
  configSchema: {
    jsonSchema: Record<string, unknown>;
  };
  register: (api: OpenClawPluginApi) => void;
}
