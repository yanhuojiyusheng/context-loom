import { object } from './protocol.ts';

export type EditApplyMode = 'manual' | 'auto';
export type PiWritebackMode = 'export-branch' | 'append-edit';

export const CROSS_ENV_ROOT_AGENTS = ['codex', 'antigravity', 'pi', 'dsh', 'openclaw'] as const;
export type CrossEnvRootAgent = (typeof CROSS_ENV_ROOT_AGENTS)[number];
export type CrossEnvExtraRoots = Partial<Record<CrossEnvRootAgent, string[]>>;

const CROSS_ENV_ROOT_AGENT_SET = new Set<string>(CROSS_ENV_ROOT_AGENTS);
const MAX_CROSS_ENV_ROOTS_PER_AGENT = 32;
const MAX_CROSS_ENV_ROOT_LENGTH = 1024;
const ABSOLUTE_ROOT_RE = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u;

function isValidAbsoluteRootPath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_CROSS_ENV_ROOT_LENGTH &&
    !value.includes('\0') &&
    ABSOLUTE_ROOT_RE.test(value)
  );
}

function normalizeCrossEnvExtraRoots(raw: unknown): CrossEnvExtraRoots {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const out: CrossEnvExtraRoots = {};
  for (const agent of CROSS_ENV_ROOT_AGENTS) {
    const entries = record[agent];
    if (!Array.isArray(entries)) continue;
    const seen = new Set<string>();
    const list: string[] = [];
    for (const entry of entries) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (!isValidAbsoluteRootPath(trimmed)) continue;
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      list.push(trimmed);
      if (list.length >= MAX_CROSS_ENV_ROOTS_PER_AGENT) break;
    }
    if (list.length > 0) out[agent] = list;
  }
  return out;
}

export interface LoomSettings {
  edit: {
    defaultApplyMode: EditApplyMode;
    toolPlaceholderTemplate: string;
  };
  pi: {
    writebackEnabled: boolean;
    writebackMode: PiWritebackMode;
  };
  crossEnv: {
    extraRoots: CrossEnvExtraRoots;
  };
}

export const defaultToolPlaceholderTemplate =
  '[Tool output omitted by Context Loom: {name}, ~{tokens} tokens]';

export function defaultLoomSettings(): LoomSettings {
  return {
    edit: {
      defaultApplyMode: 'manual',
      toolPlaceholderTemplate: defaultToolPlaceholderTemplate,
    },
    pi: {
      writebackEnabled: false,
      writebackMode: 'export-branch',
    },
    crossEnv: {
      extraRoots: {},
    },
  };
}

export function normalizeLoomSettings(raw: Record<string, unknown>): LoomSettings {
  const defaults = defaultLoomSettings();
  const applyMode = raw['edit.defaultApplyMode'];
  const placeholder = raw['edit.toolPlaceholderTemplate'];
  const writebackEnabled = raw['pi.writebackEnabled'];
  const writebackMode = raw['pi.writebackMode'];
  const extraRoots = normalizeCrossEnvExtraRoots(raw['crossEnv.extraRoots']);
  return {
    edit: {
      defaultApplyMode:
        applyMode === 'auto' || applyMode === 'manual' ? applyMode : defaults.edit.defaultApplyMode,
      toolPlaceholderTemplate:
        typeof placeholder === 'string' &&
        placeholder.trim().length > 0 &&
        placeholder.length <= 500
          ? placeholder
          : defaults.edit.toolPlaceholderTemplate,
    },
    pi: {
      writebackEnabled: writebackEnabled === true,
      writebackMode:
        writebackMode === 'append-edit' || writebackMode === 'export-branch'
          ? writebackMode
          : defaults.pi.writebackMode,
    },
    crossEnv: {
      extraRoots,
    },
  };
}

export function validateLoomSettingsPatch(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('Expected a settings object');
  const body = input as Record<string, unknown>;
  const updates: Record<string, unknown> = {};
  if ('edit' in body) {
    if (!body.edit || typeof body.edit !== 'object' || Array.isArray(body.edit))
      throw new Error('Invalid edit settings');
    const edit = body.edit as Record<string, unknown>;
    if ('defaultApplyMode' in edit) {
      if (edit.defaultApplyMode !== 'manual' && edit.defaultApplyMode !== 'auto')
        throw new Error('edit.defaultApplyMode must be "manual" or "auto"');
      updates['edit.defaultApplyMode'] = edit.defaultApplyMode;
    }
    if ('toolPlaceholderTemplate' in edit) {
      if (
        typeof edit.toolPlaceholderTemplate !== 'string' ||
        edit.toolPlaceholderTemplate.trim().length === 0 ||
        edit.toolPlaceholderTemplate.length > 500
      )
        throw new Error('edit.toolPlaceholderTemplate must be a non-empty string (<= 500 chars)');
      updates['edit.toolPlaceholderTemplate'] = edit.toolPlaceholderTemplate;
    }
  }
  if ('pi' in body) {
    if (!body.pi || typeof body.pi !== 'object' || Array.isArray(body.pi))
      throw new Error('Invalid pi settings');
    const pi = body.pi as Record<string, unknown>;
    if ('writebackEnabled' in pi) {
      if (typeof pi.writebackEnabled !== 'boolean')
        throw new Error('pi.writebackEnabled must be a boolean');
      updates['pi.writebackEnabled'] = pi.writebackEnabled;
    }
    if ('writebackMode' in pi) {
      if (pi.writebackMode !== 'export-branch' && pi.writebackMode !== 'append-edit')
        throw new Error('pi.writebackMode must be "export-branch" or "append-edit"');
      updates['pi.writebackMode'] = pi.writebackMode;
    }
  }
  if ('crossEnv' in body) {
    if (!body.crossEnv || typeof body.crossEnv !== 'object' || Array.isArray(body.crossEnv))
      throw new Error('Invalid crossEnv settings');
    const crossEnv = body.crossEnv as Record<string, unknown>;
    if ('extraRoots' in crossEnv) {
      if (
        !crossEnv.extraRoots ||
        typeof crossEnv.extraRoots !== 'object' ||
        Array.isArray(crossEnv.extraRoots)
      ) {
        throw new Error('crossEnv.extraRoots must be an object');
      }
      const rawMap = crossEnv.extraRoots as Record<string, unknown>;
      const normalized: CrossEnvExtraRoots = {};
      for (const [key, value] of Object.entries(rawMap)) {
        if (!CROSS_ENV_ROOT_AGENT_SET.has(key)) {
          throw new Error(`Invalid crossEnv.extraRoots agent: ${key}`);
        }
        if (!Array.isArray(value)) {
          throw new Error(`crossEnv.extraRoots.${key} must be an array of paths`);
        }
        if (value.length > MAX_CROSS_ENV_ROOTS_PER_AGENT) {
          throw new Error(
            `crossEnv.extraRoots.${key} exceeds maximum of ${MAX_CROSS_ENV_ROOTS_PER_AGENT} roots`,
          );
        }
        const seen = new Set<string>();
        const list: string[] = [];
        for (const item of value) {
          if (typeof item !== 'string') {
            throw new Error(`crossEnv.extraRoots.${key} entries must be strings`);
          }
          const trimmed = item.trim();
          if (!isValidAbsoluteRootPath(trimmed)) {
            throw new Error(`crossEnv.extraRoots.${key} contains an invalid path: ${item}`);
          }
          if (!seen.has(trimmed)) {
            seen.add(trimmed);
            list.push(trimmed);
          }
        }
        if (list.length > 0) {
          normalized[key as CrossEnvRootAgent] = list;
        }
      }
      updates['crossEnv.extraRoots'] = normalized;
    }
  }
  return updates;
}

export type ContextBaseline = 'pi-current' | 'latest-request';

export type ContextAnchor =
  | { kind: 'system'; baseline?: ContextBaseline }
  | { kind: 'tool_result'; callId: string; toolName?: string; baseline?: ContextBaseline }
  | {
      kind: 'tool_call';
      callId: string;
      toolName?: string;
      block?: boolean;
      baseline?: ContextBaseline;
    }
  | {
      kind: 'message';
      role: string;
      contentHash: string;
      occurrence: number;
      piEntryId?: string;
      baseline?: ContextBaseline;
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
  /** Actual baseline source this plan's legacy anchors were created/previewed against. */
  baselineSource?: ContextBaseline;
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
  /** Unchanged prefix tokens before the earliest modification point. */
  preservedPrefixTokens: number;
  /** Remaining tokens at/after the modification point that miss prompt cache on the next request. */
  invalidatedTokens: number;
  /** Net token reduction per subsequent request (>0 saves tokens, <0 grows context). */
  savedTokensPerTurn: number;
  pricingSource: 'model' | 'assumed';
  model: string | null;
  provider: string | null;
  period: string | null;
  /** USD per 1M tokens when matched in official price catalog; null when using assumed discount. */
  rates: {
    input: number;
    cacheRead: number;
    cacheWrite: number;
    rebuild: number;
  } | null;
  /** Ratio of cache-miss/rebuild rate to cache-read rate (e.g. 12.5 for Anthropic, 10 assumed). */
  rebuildToReadRatio: number;
  /** Extra USD paid on the next request purely for re-processing/re-writing invalidated cache. */
  cacheMissPenaltyUsd: number | null;
  /** Net extra USD on the very next request (penalty minus Turn 1 savings; negative means immediate saving). */
  nextTurnNetExtraUsd: number | null;
  /** USD saved on every subsequent cached request after the new prefix is warmed. */
  savingPerTurnUsd: number | null;
  /** Equivalent cache-read tokens of net extra cost on the next request (helpful when price is unknown). */
  nextTurnExtraCacheReadEqTokens: number;
  /**
   * Subsequent requests (including the next cache-rebuild request) needed to break even cumulatively:
   * - 0: zero cache loss, saves immediately
   * - 1: minor cache loss already offset on the very next request
   * - >= 2: breaks even after N subsequent requests
   * - null: no change or net context did not shrink (cannot earn back via subsequent turns)
   */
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
  cacheImpact: ContextCacheImpact;
  items: ContextEditPreviewItem[];
}

export interface ContextRewriteResult {
  payload: Record<string, unknown>;
  changed: boolean;
  summary: AppliedContextEditSummary;
}

export function emptyContextEditPlan(): ContextEditPlan {
  return { ops: [], presetIds: [] };
}

export function defaultSessionContextEditState(sessionId: string): SessionContextEditState {
  return {
    sessionId,
    enabled: false,
    draft: emptyContextEditPlan(),
    active: emptyContextEditPlan(),
    draftRevision: 0,
    activeRevision: 0,
    updatedAt: null,
    appliedAt: null,
  };
}

export function builtinContextPresets(): ContextPreset[] {
  const epoch = '2026-01-01T00:00:00.000Z';
  return [
    {
      id: 'builtin-slim-old-tools',
      name: 'Slim old tool outputs',
      description:
        'Replace tool outputs older than the last 2 turns and over 1,000 tokens with a short placeholder, preserving the call/result skeleton.',
      builtin: true,
      rules: [
        {
          kind: 'placeholder_old_tool_outputs',
          keepRecentTurns: 2,
          minTokens: 1000,
        },
      ],
      createdAt: epoch,
      updatedAt: epoch,
    },
    {
      id: 'builtin-strip-old-reasoning',
      name: 'Strip old reasoning blocks',
      description:
        'Remove assistant reasoning outside the most recent turn while keeping message text and tool calls.',
      builtin: true,
      rules: [
        {
          kind: 'strip_old_reasoning',
          keepRecentTurns: 1,
        },
      ],
      createdAt: epoch,
      updatedAt: epoch,
    },
  ];
}

export function anchorKey(anchor: ContextAnchor | { kind: 'tail' }): string {
  switch (anchor.kind) {
    case 'system':
      return 'system';
    case 'tail':
      return 'tail';
    case 'tool_result':
      return `tool_result:${anchor.callId}`;
    case 'tool_call':
      return `tool_call:${anchor.callId}${anchor.block ? ':block' : ''}`;
    case 'message':
      return `message:${anchor.role}:${anchor.contentHash}:${anchor.occurrence}`;
  }
}

function validateAnchor(value: unknown): ContextAnchor {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid edit anchor');
  const raw = value as Record<string, unknown>;
  const baseline: { baseline?: ContextBaseline } =
    raw.baseline === 'pi-current' || raw.baseline === 'latest-request'
      ? { baseline: raw.baseline }
      : {};
  if (raw.kind === 'system') return { kind: 'system', ...baseline };
  if (raw.kind === 'tool_result' || raw.kind === 'tool_call') {
    if (typeof raw.callId !== 'string' || !raw.callId || raw.callId.length > 512)
      throw new Error(`Invalid ${raw.kind} callId`);
    return {
      kind: raw.kind,
      callId: raw.callId,
      ...(typeof raw.toolName === 'string' && raw.toolName
        ? { toolName: raw.toolName.slice(0, 200) }
        : {}),
      ...(raw.kind === 'tool_call' && raw.block === true ? { block: true } : {}),
      ...baseline,
    };
  }
  if (raw.kind === 'message') {
    if (
      typeof raw.role !== 'string' ||
      !raw.role ||
      raw.role.length > 64 ||
      typeof raw.contentHash !== 'string' ||
      !/^[0-9a-f]{8,64}$/i.test(raw.contentHash) ||
      typeof raw.occurrence !== 'number' ||
      !Number.isSafeInteger(raw.occurrence) ||
      raw.occurrence < 0
    )
      throw new Error('Invalid message anchor');
    return {
      kind: 'message',
      role: raw.role,
      contentHash: raw.contentHash.toLowerCase(),
      occurrence: raw.occurrence,
      ...(typeof raw.piEntryId === 'string' && raw.piEntryId
        ? { piEntryId: raw.piEntryId.slice(0, 256) }
        : {}),
      ...baseline,
    };
  }
  throw new Error('Unsupported anchor kind');
}

export function validateContextEditPlan(input: unknown): ContextEditPlan {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('Expected a context edit plan object');
  const raw = input as Record<string, unknown>;
  const rawOps = raw.ops === undefined ? [] : raw.ops;
  const rawPresetIds = raw.presetIds === undefined ? [] : raw.presetIds;
  if (!Array.isArray(rawOps) || rawOps.length > 2000)
    throw new Error('ops must be an array of at most 2000 operations');
  if (!Array.isArray(rawPresetIds) || rawPresetIds.length > 64)
    throw new Error('presetIds must be an array of at most 64 IDs');
  const presetIds: string[] = [];
  for (const id of rawPresetIds) {
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('Invalid preset ID');
    if (!presetIds.includes(id)) presetIds.push(id);
  }
  const baselineSource =
    raw.baselineSource === 'pi-current' || raw.baselineSource === 'latest-request'
      ? raw.baselineSource
      : undefined;
  const ops: ContextEditOp[] = [];
  for (const item of rawOps) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new Error('Invalid edit operation');
    const opObj = item as Record<string, unknown>;
    const id = typeof opObj.id === 'string' && opObj.id.length <= 128 ? opObj.id : '';
    if (!id) throw new Error('Edit operation requires an id');
    const kind = opObj.op;
    if (kind === 'delete' || kind === 'strip_reasoning' || kind === 'keep') {
      ops.push({ id, op: kind, anchor: validateAnchor(opObj.anchor) });
    } else if (kind === 'placeholder') {
      if (opObj.text !== undefined && (typeof opObj.text !== 'string' || opObj.text.length > 4000))
        throw new Error('Invalid placeholder text');
      ops.push({
        id,
        op: 'placeholder',
        anchor: validateAnchor(opObj.anchor),
        ...(opObj.text !== undefined ? { text: opObj.text } : {}),
      });
    } else if (kind === 'replace_text') {
      if (typeof opObj.text !== 'string' || opObj.text.length > 2_000_000)
        throw new Error('Invalid replace_text content');
      if (
        opObj.partIndex !== undefined &&
        (typeof opObj.partIndex !== 'number' ||
          !Number.isSafeInteger(opObj.partIndex) ||
          opObj.partIndex < 0 ||
          opObj.partIndex > 10_000)
      )
        throw new Error('Invalid replace_text partIndex');
      ops.push({
        id,
        op: 'replace_text',
        anchor: validateAnchor(opObj.anchor),
        text: opObj.text,
        ...(opObj.partIndex !== undefined ? { partIndex: opObj.partIndex } : {}),
      });
    } else if (kind === 'insert_after') {
      if (opObj.role !== 'user' && opObj.role !== 'assistant' && opObj.role !== 'system')
        throw new Error('insert_after role must be user, assistant, or system');
      if (typeof opObj.text !== 'string' || opObj.text.length === 0 || opObj.text.length > 500_000)
        throw new Error('Invalid insert_after text');
      const anchorRaw = object(opObj.anchor);
      const anchor =
        anchorRaw.kind === 'tail' ? ({ kind: 'tail' } as const) : validateAnchor(opObj.anchor);
      ops.push({
        id,
        op: 'insert_after',
        anchor,
        role: opObj.role,
        text: opObj.text,
      });
    } else {
      throw new Error(`Unsupported edit operation: ${String(kind)}`);
    }
  }
  const hasEdits = ops.length > 0 || presetIds.length > 0;
  return {
    ops,
    presetIds,
    ...(hasEdits && baselineSource ? { baselineSource } : {}),
  };
}
