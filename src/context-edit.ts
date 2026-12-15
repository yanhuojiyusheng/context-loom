import { createHash } from 'node:crypto';
import { resolveEffectiveRates } from './cost.ts';
import { isGoogleInteractionsRequest } from './google-interactions.ts';
import { object } from './protocol.ts';
import { countTokens } from './tokens.ts';

export type EditApplyMode = 'manual' | 'auto';
export type PiWritebackMode = 'export-branch' | 'append-edit';

export interface LoomSettings {
  edit: {
    defaultApplyMode: EditApplyMode;
    toolPlaceholderTemplate: string;
  };
  pi: {
    writebackEnabled: boolean;
    writebackMode: PiWritebackMode;
  };
}

export const defaultToolPlaceholderTemplate =
  '[已由 Context Loom 省略工具输出：{name}，约 {tokens} tokens]';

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
  };
}

export function normalizeLoomSettings(raw: Record<string, unknown>): LoomSettings {
  const defaults = defaultLoomSettings();
  const applyMode = raw['edit.defaultApplyMode'];
  const placeholder = raw['edit.toolPlaceholderTemplate'];
  const writebackEnabled = raw['pi.writebackEnabled'];
  const writebackMode = raw['pi.writebackMode'];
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
  return updates;
}

export type ContextAnchor =
  | { kind: 'system' }
  | { kind: 'tool_result'; callId: string; toolName?: string }
  | { kind: 'tool_call'; callId: string; toolName?: string }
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
  | { id: string; op: 'replace_text'; anchor: ContextAnchor; text: string }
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
      name: '瘦身旧工具输出',
      description: '将早于最近 2 轮且超过 1,000 tokens 的工具输出替换为简短占位，保留配对骨架。',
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
      name: '剥离历史思考块',
      description: '移除除最近 1 轮外的所有助手思考过程，保留正文与工具调用。',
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
      return `tool_call:${anchor.callId}`;
    case 'message':
      return `message:${anchor.role}:${anchor.contentHash}:${anchor.occurrence}`;
  }
}

export function hashCanonicalText(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
}

function approxTokens(text: string): number {
  if (!text) return 0;
  // Bound tokenization cost on very large tool outputs on the proxy hot path.
  if (text.length > 200_000) return Math.ceil(text.length / 4);
  return countTokens(text);
}

export function formatPlaceholderText(
  template: string,
  info: { name?: string | undefined; tokens: number },
): string {
  const name = info.name?.trim() || 'tool';
  return template
    .replaceAll('{name}', name)
    .replaceAll('{tokens}', info.tokens.toLocaleString('en-US'));
}

function validateAnchor(value: unknown): ContextAnchor {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid edit anchor');
  const raw = value as Record<string, unknown>;
  if (raw.kind === 'system') return { kind: 'system' };
  if (raw.kind === 'tool_result' || raw.kind === 'tool_call') {
    if (typeof raw.callId !== 'string' || !raw.callId || raw.callId.length > 512)
      throw new Error(`Invalid ${raw.kind} callId`);
    return {
      kind: raw.kind,
      callId: raw.callId,
      ...(typeof raw.toolName === 'string' && raw.toolName
        ? { toolName: raw.toolName.slice(0, 200) }
        : {}),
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
      ops.push({
        id,
        op: 'replace_text',
        anchor: validateAnchor(opObj.anchor),
        text: opObj.text,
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
  return { ops, presetIds };
}

/** Extract visible text from a message content value across OpenAI/Anthropic/Responses formats. */
export function extractVisibleText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
      continue;
    }
    const part = object(item);
    const type = String(part.type ?? '');
    if (
      (type === 'text' || type === 'input_text' || type === 'output_text') &&
      typeof part.text === 'string'
    ) {
      parts.push(part.text);
    } else if (type === 'tool_result') {
      const inner = extractVisibleText(part.content);
      if (inner) parts.push(inner);
    }
  }
  return parts.join('\n');
}

function extractReasoningText(message: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ['reasoning', 'reasoning_content']) {
    if (typeof message[key] === 'string' && message[key]) parts.push(String(message[key]));
  }
  if (Array.isArray(message.reasoning_details)) {
    for (const item of message.reasoning_details) {
      const entry = object(item);
      if (typeof entry.text === 'string' && entry.text) parts.push(entry.text);
      else if (typeof entry.summary === 'string' && entry.summary) parts.push(entry.summary);
    }
  }
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      const entry = object(block);
      if (entry.type === 'thinking' && typeof entry.thinking === 'string' && entry.thinking)
        parts.push(entry.thinking);
    }
  }
  return parts.join('\n');
}

function hasReasoningBlock(message: Record<string, unknown>): boolean {
  if (typeof message.reasoning === 'string' && message.reasoning.length > 0) return true;
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0)
    return true;
  if (Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0) return true;
  if (Array.isArray(message.content)) {
    return message.content.some((block) => {
      const type = object(block).type;
      return type === 'thinking' || type === 'redacted_thinking';
    });
  }
  return false;
}

function extractToolCallIds(message: Record<string, unknown>): { id: string; name?: string }[] {
  const result: { id: string; name?: string }[] = [];
  if (Array.isArray(message.tool_calls)) {
    for (const item of message.tool_calls) {
      const call = object(item);
      if (typeof call.id === 'string' && call.id) {
        const fn = object(call.function);
        result.push({
          id: call.id,
          ...(typeof fn.name === 'string' && fn.name ? { name: fn.name } : {}),
        });
      }
    }
  }
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      const entry = object(block);
      if (entry.type === 'tool_use' && typeof entry.id === 'string' && entry.id) {
        result.push({
          id: entry.id,
          ...(typeof entry.name === 'string' && entry.name ? { name: entry.name } : {}),
        });
      }
    }
  }
  return result;
}

function canonicalMessageAnchor(
  message: Record<string, unknown>,
  isLeadingSystem: boolean,
  seen: Map<string, number>,
  toolNameByCallId: Map<string, string>,
): ContextAnchor {
  const role = String(message.role ?? 'assistant');
  if (isLeadingSystem && (role === 'system' || role === 'developer')) return { kind: 'system' };
  if (role === 'tool' && typeof message.tool_call_id === 'string' && message.tool_call_id) {
    const toolName =
      (typeof message.name === 'string' && message.name) ||
      toolNameByCallId.get(message.tool_call_id);
    return {
      kind: 'tool_result',
      callId: message.tool_call_id,
      ...(toolName ? { toolName } : {}),
    };
  }
  // Anthropic-normalized canonical messages may still contain single tool_result blocks in user role.
  if (role === 'user' && Array.isArray(message.content)) {
    const toolResults = message.content.filter((b) => object(b).type === 'tool_result');
    if (toolResults.length === 1 && message.content.length === 1) {
      const only = object(toolResults[0]);
      if (typeof only.tool_use_id === 'string' && only.tool_use_id) {
        const toolName = toolNameByCallId.get(only.tool_use_id);
        return {
          kind: 'tool_result',
          callId: only.tool_use_id,
          ...(toolName ? { toolName } : {}),
        };
      }
    }
  }
  const text = extractVisibleText(message.content);
  const calls = extractToolCallIds(message);
  if (!text.trim() && calls.length > 0 && calls[0]) {
    return {
      kind: 'tool_call',
      callId: calls[0].id,
      ...(calls[0].name ? { toolName: calls[0].name } : {}),
    };
  }
  const contentHash = hashCanonicalText(text || extractReasoningText(message));
  const key = `${role}:${contentHash}`;
  const occurrence = seen.get(key) ?? 0;
  seen.set(key, occurrence + 1);
  return { kind: 'message', role, contentHash, occurrence };
}

function replaceTextInContent(content: unknown, newText: string, textPartType = 'text'): unknown {
  if (typeof content === 'string' || content == null) return newText;
  if (!Array.isArray(content)) return newText;
  const preserved: unknown[] = [];
  let replaced = false;
  for (const item of content) {
    const part = object(item);
    const type = String(part.type ?? '');
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (!replaced && newText.length > 0) {
        preserved.push({ ...part, text: newText });
      }
      replaced = true;
      continue;
    }
    preserved.push(item);
  }
  if (!replaced && (newText.length > 0 || preserved.length === 0)) {
    preserved.unshift({ type: textPartType, text: newText });
  }
  return preserved;
}

function detectProtocol(
  payload: Record<string, unknown>,
): 'openai-chat' | 'anthropic' | 'openai-responses' | 'unsupported' {
  if (isGoogleInteractionsRequest(payload)) return 'unsupported';
  if (
    !Array.isArray(payload.messages) &&
    (Array.isArray(payload.input) || typeof payload.input === 'string')
  ) {
    return 'openai-responses';
  }
  if (!Array.isArray(payload.messages)) return 'unsupported';
  const hasAnthropicShape =
    Object.hasOwn(payload, 'system') ||
    (Array.isArray(payload.tools) &&
      payload.tools.some((t) => Object.hasOwn(object(t), 'input_schema'))) ||
    payload.messages.some((m) => {
      const content = object(m).content;
      return (
        Array.isArray(content) &&
        content.some((b) => {
          const type = object(b).type;
          return (
            type === 'tool_use' ||
            type === 'tool_result' ||
            type === 'thinking' ||
            type === 'redacted_thinking'
          );
        })
      );
    });
  return hasAnthropicShape ? 'anthropic' : 'openai-chat';
}

function resolveActiveRules(
  plan: ContextEditPlan,
  presets: readonly ContextPreset[],
): ContextPresetRule[] {
  if (!plan.presetIds.length) return [];
  const byId = new Map(presets.map((p) => [p.id, p]));
  const rules: ContextPresetRule[] = [];
  for (const id of plan.presetIds) {
    const preset = byId.get(id);
    if (preset) rules.push(...preset.rules);
  }
  return rules;
}

function indexManualOps(ops: readonly ContextEditOp[]) {
  const byAnchor = new Map<string, ContextEditOp[]>();
  const inserts = new Map<string, Extract<ContextEditOp, { op: 'insert_after' }>[]>();
  for (const op of ops) {
    if (op.op === 'insert_after') {
      const k = anchorKey(op.anchor);
      const list = inserts.get(k) ?? [];
      list.push(op);
      inserts.set(k, list);
      continue;
    }
    const k = anchorKey(op.anchor);
    const list = byAnchor.get(k) ?? [];
    list.push(op);
    byAnchor.set(k, list);
  }
  return { byAnchor, inserts };
}

/** Count logical user-turn index (0-based from start; -1 before first user message). */
function computeTurnNumbers(roles: readonly string[]): { turnOf: number[]; totalTurns: number } {
  const turnOf: number[] = [];
  let turn = -1;
  for (const role of roles) {
    if (role === 'user') turn++;
    turnOf.push(turn);
  }
  return { turnOf, totalTurns: turn + 1 };
}

/**
 * Preview how a ContextEditPlan + presets apply to canonical messages (from Pi Current or a
 * normalized request) without mutating the input array.
 */
export function previewContextEdit(
  canonicalMessages: readonly Record<string, unknown>[],
  plan: ContextEditPlan,
  options: {
    settings?: LoomSettings;
    presets?: readonly ContextPreset[];
    baselineSource: 'pi-current' | 'latest-request' | 'none';
    baselineRecordId?: string;
    modelCandidates?: readonly (string | null | undefined)[];
    timestamp?: string;
  },
): ContextEditPreviewResult {
  const settings = options.settings ?? defaultLoomSettings();
  const presets = options.presets ?? builtinContextPresets();
  const rules = resolveActiveRules(plan, presets);
  const { byAnchor, inserts } = indexManualOps(plan.ops);

  const toolNameByCallId = new Map<string, string>();
  for (const msg of canonicalMessages) {
    for (const call of extractToolCallIds(msg)) {
      if (call.name) toolNameByCallId.set(call.id, call.name);
    }
  }

  const seen = new Map<string, number>();
  let leadingSystem = true;
  const roles: string[] = [];
  const anchors: ContextAnchor[] = [];
  for (const msg of canonicalMessages) {
    const role = String(msg.role ?? 'assistant');
    if (leadingSystem && role !== 'system' && role !== 'developer') leadingSystem = false;
    const isRealUser =
      role === 'user' &&
      !(
        Array.isArray(msg.content) &&
        msg.content.length > 0 &&
        msg.content.every((b) => object(b).type === 'tool_result')
      );
    roles.push(isRealUser ? 'user' : role);
    anchors.push(canonicalMessageAnchor(msg, leadingSystem, seen, toolNameByCallId));
  }
  const { turnOf, totalTurns } = computeTurnNumbers(roles);

  const matchedOpIds = new Set<string>();
  const pairedDeleteCallIds = new Set<string>();
  const deletedCallsByMsg = new Map<number, Set<string>>();
  const reasoningStrippedByMsg = new Set<number>();
  const itemActions: Array<{
    status: ContextEditPreviewItem['status'];
    opId?: string;
    source?: 'manual' | 'preset';
    effectiveText?: string;
    kept?: boolean;
  }> = canonicalMessages.map(() => ({ status: 'unchanged' }));

  // Pass 1: apply presets (if not exempted by a manual `keep` op).
  for (let i = 0; i < canonicalMessages.length; i++) {
    const msg = canonicalMessages[i] as Record<string, unknown>;
    const anchor = anchors[i] as ContextAnchor;
    const key = anchorKey(anchor);
    const manualList = byAnchor.get(key) ?? [];
    if (manualList.some((op) => op.op === 'keep')) {
      for (const op of manualList) if (op.op === 'keep') matchedOpIds.add(op.id);
      itemActions[i] = { status: 'unchanged', kept: true };
      continue;
    }
    const turn = turnOf[i] ?? -1;
    const ageFromLatestTurn = turn < 0 ? 0 : totalTurns - 1 - turn;
    for (const rule of rules) {
      if (
        rule.kind === 'placeholder_old_tool_outputs' &&
        anchor.kind === 'tool_result' &&
        ageFromLatestTurn >= rule.keepRecentTurns
      ) {
        const text = extractVisibleText(msg.content);
        const tokens = approxTokens(text);
        if (tokens >= (rule.minTokens ?? 1000)) {
          const tpl = rule.placeholderTemplate || settings.edit.toolPlaceholderTemplate;
          itemActions[i] = {
            status: 'placeholder',
            source: 'preset',
            effectiveText: formatPlaceholderText(tpl, { name: anchor.toolName, tokens }),
          };
        }
      } else if (
        rule.kind === 'strip_old_reasoning' &&
        hasReasoningBlock(msg) &&
        ageFromLatestTurn >= rule.keepRecentTurns
      ) {
        reasoningStrippedByMsg.add(i);
        if (itemActions[i]?.status === 'unchanged') {
          itemActions[i] = {
            status: 'reasoning-stripped',
            source: 'preset',
          };
        }
      }
    }
  }

  // Pass 2: manual ops override presets (supporting both whole-message and sub-block ops).
  for (let i = 0; i < canonicalMessages.length; i++) {
    const msg = canonicalMessages[i] as Record<string, unknown>;
    const anchor = anchors[i] as ContextAnchor;
    const calls = extractToolCallIds(msg);
    const manualList = byAnchor.get(anchorKey(anchor)) ?? [];
    for (const op of manualList) {
      matchedOpIds.add(op.id);
      if (op.op === 'keep') {
        reasoningStrippedByMsg.delete(i);
        itemActions[i] = { status: 'unchanged', opId: op.id, source: 'manual', kept: true };
      } else if (op.op === 'delete') {
        itemActions[i] = { status: 'deleted', opId: op.id, source: 'manual', effectiveText: '' };
        if (anchor.kind === 'tool_result') pairedDeleteCallIds.add(anchor.callId);
        for (const call of calls) pairedDeleteCallIds.add(call.id);
      } else if (op.op === 'placeholder') {
        const origText = extractVisibleText(msg.content);
        const tokens = approxTokens(origText);
        const text =
          op.text !== undefined
            ? op.text
            : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                name: anchor.kind === 'tool_result' ? anchor.toolName : undefined,
                tokens,
              });
        itemActions[i] = {
          status: 'placeholder',
          opId: op.id,
          source: 'manual',
          effectiveText: text,
        };
      } else if (op.op === 'replace_text') {
        itemActions[i] = {
          status: 'modified',
          opId: op.id,
          source: 'manual',
          effectiveText: op.text,
        };
      } else if (op.op === 'strip_reasoning') {
        reasoningStrippedByMsg.add(i);
        if (itemActions[i]?.status === 'unchanged') {
          itemActions[i] = { status: 'reasoning-stripped', opId: op.id, source: 'manual' };
        }
      }
    }
    // Check sub-block tool_call deletions on messages whose message anchor is text-based.
    if (itemActions[i]?.status !== 'deleted' && calls.length > 0) {
      for (const call of calls) {
        const callAnchor: ContextAnchor = { kind: 'tool_call', callId: call.id };
        if (anchorKey(callAnchor) === anchorKey(anchor)) continue;
        const callOps = byAnchor.get(anchorKey(callAnchor)) ?? [];
        for (const op of callOps) {
          if (op.op === 'delete') {
            matchedOpIds.add(op.id);
            pairedDeleteCallIds.add(call.id);
            let set = deletedCallsByMsg.get(i);
            if (!set) {
              set = new Set();
              deletedCallsByMsg.set(i, set);
            }
            set.add(call.id);
          }
        }
      }
    }
  }

  // Pass 3: propagate paired tool_call <-> tool_result deletions for preview accuracy.
  if (pairedDeleteCallIds.size > 0) {
    for (let i = 0; i < canonicalMessages.length; i++) {
      const act = itemActions[i];
      if (!act || act.status === 'deleted') continue;
      const msg = canonicalMessages[i] as Record<string, unknown>;
      const anchor = anchors[i] as ContextAnchor;
      if (anchor.kind === 'tool_result' && pairedDeleteCallIds.has(anchor.callId)) {
        itemActions[i] = { status: 'paired-deleted', source: 'manual', effectiveText: '' };
      } else {
        const calls = extractToolCallIds(msg);
        const droppedHere = calls.filter((c) => pairedDeleteCallIds.has(c.id));
        if (droppedHere.length > 0) {
          let set = deletedCallsByMsg.get(i);
          if (!set) {
            set = new Set();
            deletedCallsByMsg.set(i, set);
          }
          for (const c of droppedHere) set.add(c.id);
          const effectiveTextNow =
            act.status === 'modified' ? (act.effectiveText ?? '') : extractVisibleText(msg.content);
          if (droppedHere.length === calls.length && !effectiveTextNow.trim()) {
            itemActions[i] = { status: 'paired-deleted', source: 'manual', effectiveText: '' };
          }
        }
      }
    }
  }

  let totalOriginalTokens = 0;
  let totalEffectiveTokens = 0;
  let earliestChangedIndex: number | null = null;
  let deletedCount = 0;
  let modifiedCount = 0;
  let placeholderCount = 0;
  let strippedReasoningCount = 0;

  const items: ContextEditPreviewItem[] = canonicalMessages.map((msg, i) => {
    const anchor = anchors[i] as ContextAnchor;
    const act = itemActions[i] ?? { status: 'unchanged' as const };
    const origText = extractVisibleText(msg.content);
    const reasoningText = extractReasoningText(msg);
    const calls = extractToolCallIds(msg);
    const deletedCallsSet = deletedCallsByMsg.get(i);
    const deletedCallIds = deletedCallsSet ? [...deletedCallsSet] : [];
    const strippedReasoning = reasoningStrippedByMsg.has(i);
    const rawToolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const callTokens = calls.length
      ? approxTokens(JSON.stringify(rawToolCalls.length ? rawToolCalls : calls))
      : 0;
    const remainingCallTokens =
      deletedCallIds.length === 0
        ? callTokens
        : deletedCallIds.length >= calls.length
          ? 0
          : approxTokens(
              JSON.stringify(
                rawToolCalls.length
                  ? rawToolCalls.filter((c) => !deletedCallsSet?.has(String(object(c).id ?? '')))
                  : calls.filter((c) => !deletedCallsSet?.has(c.id)),
              ),
            );
    const textTokens = approxTokens(origText);
    const reasoningTokens = approxTokens(reasoningText);
    const originalTokens = textTokens + reasoningTokens + callTokens;
    let effectiveText = origText;
    let effectiveTokens = originalTokens;
    let effectiveStatus = act.status;
    const textCleared =
      act.status === 'modified' && origText.trim().length > 0 && !(act.effectiveText ?? '').trim();

    if (act.status === 'deleted' || act.status === 'paired-deleted') {
      effectiveText = '';
      effectiveTokens = 0;
      deletedCount++;
    } else if (act.status === 'placeholder') {
      effectiveText = act.effectiveText ?? '';
      effectiveTokens = approxTokens(effectiveText);
      placeholderCount++;
    } else if (act.status === 'modified') {
      effectiveText = act.effectiveText ?? '';
      effectiveTokens =
        approxTokens(effectiveText) +
        (strippedReasoning ? 0 : reasoningTokens) +
        remainingCallTokens;
      modifiedCount++;
      if (strippedReasoning) strippedReasoningCount++;
    } else if (
      act.status === 'reasoning-stripped' ||
      strippedReasoning ||
      deletedCallIds.length > 0
    ) {
      effectiveTokens =
        textTokens + (strippedReasoning ? 0 : reasoningTokens) + remainingCallTokens;
      if (strippedReasoning) strippedReasoningCount++;
      if (deletedCallIds.length > 0 && effectiveStatus === 'unchanged') {
        effectiveStatus = 'modified';
        modifiedCount++;
      }
    }

    if (effectiveStatus !== 'unchanged' && earliestChangedIndex === null) {
      earliestChangedIndex = i;
    }
    totalOriginalTokens += originalTokens;
    totalEffectiveTokens += effectiveTokens;

    return {
      index: i,
      anchor,
      role: String(msg.role ?? 'assistant'),
      ...(anchor.kind === 'tool_result' || anchor.kind === 'tool_call'
        ? { callId: anchor.callId, ...(anchor.toolName ? { toolName: anchor.toolName } : {}) }
        : {}),
      hasReasoning: hasReasoningBlock(msg),
      hasToolCalls: calls.length > 0,
      isToolResult: anchor.kind === 'tool_result',
      originalText: origText,
      effectiveText,
      originalTokens,
      effectiveTokens,
      status: effectiveStatus,
      ...(act.opId ? { opId: act.opId } : {}),
      ...(act.source ? { source: act.source } : {}),
      ...(calls.length ? { pairedWithCallIds: calls.map((c) => c.id) } : {}),
      ...(strippedReasoning ? { reasoningStripped: true } : {}),
      ...(deletedCallIds.length ? { deletedCallIds } : {}),
      ...(textCleared ? { textCleared: true } : {}),
    };
  });

  let insertedTotalTokens = 0;
  let insertedInvalidatedTokens = 0;
  let earliestInsertBreak: number | null = null;
  for (let i = 0; i < anchors.length; i++) {
    const afterList = inserts.get(anchorKey(anchors[i] as ContextAnchor));
    if (!afterList) continue;
    for (const ins of afterList) {
      const tok = approxTokens(ins.text);
      insertedTotalTokens += tok;
      if (i + 1 < anchors.length) {
        if (earliestInsertBreak === null || i + 1 < earliestInsertBreak) {
          earliestInsertBreak = i + 1;
        }
        insertedInvalidatedTokens += tok;
      }
    }
  }
  for (const ins of inserts.get('tail') ?? []) {
    insertedTotalTokens += approxTokens(ins.text);
  }
  totalEffectiveTokens += insertedTotalTokens;
  if (
    earliestInsertBreak !== null &&
    (earliestChangedIndex === null || earliestInsertBreak < earliestChangedIndex)
  ) {
    earliestChangedIndex = earliestInsertBreak;
  }

  const cacheImpact = computeCacheImpact({
    items,
    totalOriginalTokens,
    totalEffectiveTokens,
    earliestChangedIndex,
    insertedInvalidatedTokens,
    insertedTotalTokens,
    modelCandidates: options.modelCandidates,
    timestamp: options.timestamp,
  });

  const nonInsertOps = plan.ops.filter((op) => op.op !== 'insert_after');
  const unmatchedOps = nonInsertOps.filter((op) => !matchedOpIds.has(op.id)).length;
  const changedCount = deletedCount + modifiedCount + placeholderCount + strippedReasoningCount;

  return {
    baselineSource: options.baselineSource,
    ...(options.baselineRecordId ? { baselineRecordId: options.baselineRecordId } : {}),
    totalOriginalTokens,
    totalEffectiveTokens,
    tokenDelta: totalEffectiveTokens - totalOriginalTokens,
    earliestChangedIndex,
    changedCount,
    deletedCount,
    modifiedCount,
    placeholderCount,
    strippedReasoningCount,
    unmatchedOps,
    cacheImpact,
    items,
  };
}

const DEFAULT_ASSUMED_CACHE_RATIO = 10;

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/**
 * Estimate prompt-cache invalidation penalty on the next request and how many subsequent requests
 * are needed for per-turn token savings to earn back that penalty.
 */
export function computeCacheImpact(input: {
  items: readonly ContextEditPreviewItem[];
  totalOriginalTokens: number;
  totalEffectiveTokens: number;
  earliestChangedIndex: number | null;
  insertedInvalidatedTokens?: number;
  insertedTotalTokens?: number;
  modelCandidates?: readonly (string | null | undefined)[] | undefined;
  timestamp?: string | undefined;
}): ContextCacheImpact {
  const {
    items,
    totalOriginalTokens,
    totalEffectiveTokens,
    earliestChangedIndex,
    insertedInvalidatedTokens = 0,
    insertedTotalTokens = 0,
    modelCandidates,
    timestamp = new Date().toISOString(),
  } = input;

  let resolved: ReturnType<typeof resolveEffectiveRates> = null;
  let fallbackModel: string | null = null;
  if (modelCandidates) {
    const seenModels = new Set<string>();
    for (const raw of modelCandidates) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed || seenModels.has(trimmed)) continue;
      seenModels.add(trimmed);
      if (!fallbackModel) fallbackModel = trimmed;
      const candidate = resolveEffectiveRates(trimmed, timestamp, totalOriginalTokens);
      if (candidate) {
        resolved = candidate;
        break;
      }
    }
  }

  const pricingSource: 'model' | 'assumed' = resolved ? 'model' : 'assumed';
  const model = resolved ? resolved.model : fallbackModel;
  const provider = resolved ? resolved.provider : null;
  const period = resolved ? resolved.period : null;

  const modelInputRate = resolved ? resolved.rates.input : null;
  const modelCacheReadRate = resolved ? resolved.rates.cacheRead : null;
  const modelCacheWriteRate = resolved ? resolved.rates.cacheWrite : null;
  const modelRebuildRate =
    resolved && modelInputRate !== null && modelCacheWriteRate !== null
      ? modelCacheWriteRate > 0
        ? modelCacheWriteRate
        : modelInputRate
      : null;
  const modelSupportsCache =
    modelCacheReadRate !== null &&
    modelRebuildRate !== null &&
    modelCacheReadRate > 0 &&
    modelCacheReadRate < modelRebuildRate;

  const rates =
    resolved &&
    modelInputRate !== null &&
    modelCacheReadRate !== null &&
    modelCacheWriteRate !== null &&
    modelRebuildRate !== null
      ? {
          input: modelInputRate,
          cacheRead: modelCacheReadRate,
          cacheWrite: modelCacheWriteRate,
          rebuild: modelRebuildRate,
        }
      : null;

  const ratio =
    pricingSource === 'model'
      ? modelSupportsCache && modelRebuildRate !== null && modelCacheReadRate !== null
        ? modelRebuildRate / modelCacheReadRate
        : 1
      : DEFAULT_ASSUMED_CACHE_RATIO;

  const hasAnyChange = earliestChangedIndex !== null || insertedTotalTokens > 0;
  if (!hasAnyChange) {
    return {
      status: 'no-change',
      preservedPrefixTokens: totalOriginalTokens,
      invalidatedTokens: 0,
      savedTokensPerTurn: 0,
      pricingSource,
      model,
      provider,
      period,
      rates,
      rebuildToReadRatio: ratio,
      cacheMissPenaltyUsd: pricingSource === 'model' ? 0 : null,
      nextTurnNetExtraUsd: pricingSource === 'model' ? 0 : null,
      savingPerTurnUsd: pricingSource === 'model' ? 0 : null,
      nextTurnExtraCacheReadEqTokens: 0,
      breakEvenTurns: null,
    };
  }

  const savedTokensPerTurn = totalOriginalTokens - totalEffectiveTokens;
  let preservedPrefixTokens = 0;
  let invalidatedTokens = 0;

  if (earliestChangedIndex === null) {
    preservedPrefixTokens = totalOriginalTokens;
    invalidatedTokens = 0;
  } else {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item) continue;
      if (i < earliestChangedIndex) {
        preservedPrefixTokens += item.originalTokens;
      } else if (i === earliestChangedIndex) {
        let samePrefixTok = 0;
        if (
          item.status === 'modified' &&
          !item.reasoningStripped &&
          !(item.deletedCallIds && item.deletedCallIds.length > 0)
        ) {
          const prefixLen = commonPrefixLength(item.originalText, item.effectiveText);
          if (prefixLen > 0) {
            samePrefixTok = Math.min(
              item.originalTokens,
              item.effectiveTokens,
              approxTokens(item.originalText.slice(0, prefixLen)),
            );
          }
        }
        preservedPrefixTokens += samePrefixTok;
        invalidatedTokens += Math.max(0, item.effectiveTokens - samePrefixTok);
      } else {
        invalidatedTokens += item.effectiveTokens;
      }
    }
    invalidatedTokens += insertedInvalidatedTokens;
  }

  // Known model without prompt caching discount: every token bills full input rate each turn.
  if (pricingSource === 'model' && !modelSupportsCache && modelInputRate !== null) {
    const savingPerTurnUsd = (savedTokensPerTurn * modelInputRate) / 1_000_000;
    return {
      status: savedTokensPerTurn > 0 ? 'no-cache-loss' : 'never',
      preservedPrefixTokens: totalOriginalTokens,
      invalidatedTokens: 0,
      savedTokensPerTurn,
      pricingSource,
      model,
      provider,
      period,
      rates,
      rebuildToReadRatio: 1,
      cacheMissPenaltyUsd: 0,
      nextTurnNetExtraUsd: -savingPerTurnUsd,
      savingPerTurnUsd,
      nextTurnExtraCacheReadEqTokens: -savedTokensPerTurn,
      breakEvenTurns: savedTokensPerTurn > 0 ? 0 : null,
    };
  }

  const cacheMissPenaltyUsd =
    rates !== null ? (invalidatedTokens * (rates.rebuild - rates.cacheRead)) / 1_000_000 : null;
  const savingPerTurnUsd =
    rates !== null ? (savedTokensPerTurn * rates.cacheRead) / 1_000_000 : null;
  const nextTurnNetExtraUsd =
    cacheMissPenaltyUsd !== null && savingPerTurnUsd !== null
      ? cacheMissPenaltyUsd - savingPerTurnUsd
      : null;
  const extraReadEqExact = invalidatedTokens * (ratio - 1) - savedTokensPerTurn;
  const nextTurnExtraCacheReadEqTokens = Math.round(extraReadEqExact);

  let status: CachePaybackStatus;
  let breakEvenTurns: number | null;
  if (savedTokensPerTurn <= 0) {
    status = 'never';
    breakEvenTurns = null;
  } else if (invalidatedTokens === 0) {
    status = 'no-cache-loss';
    breakEvenTurns = 0;
  } else if (extraReadEqExact <= 1e-9) {
    status = 'instant-gain';
    breakEvenTurns = 1;
  } else {
    status = 'payback';
    const exactTurns = (invalidatedTokens * (ratio - 1)) / savedTokensPerTurn;
    breakEvenTurns = Math.max(2, Math.ceil(exactTurns - 1e-9));
  }

  return {
    status,
    preservedPrefixTokens,
    invalidatedTokens,
    savedTokensPerTurn,
    pricingSource,
    model,
    provider,
    period,
    rates,
    rebuildToReadRatio: ratio,
    cacheMissPenaltyUsd,
    nextTurnNetExtraUsd,
    savingPerTurnUsd,
    nextTurnExtraCacheReadEqTokens,
    breakEvenTurns,
  };
}

/**
 * Rewrite an outgoing OpenAI Chat Completions, Anthropic Messages, or OpenAI Responses request
 * according to the session's active ContextEditPlan and presets. Never mutates `payload`.
 */
export function rewriteRequestPayload(
  payload: Record<string, unknown>,
  plan: ContextEditPlan,
  options: {
    appliedRevision: number;
    settings?: LoomSettings;
    presets?: readonly ContextPreset[];
  },
): ContextRewriteResult {
  const settings = options.settings ?? defaultLoomSettings();
  const presets = options.presets ?? builtinContextPresets();
  const protocol = detectProtocol(payload);
  const rules = resolveActiveRules(plan, presets);
  const baseSummary: AppliedContextEditSummary = {
    appliedRevision: options.appliedRevision,
    protocol,
    changed: false,
    matchedOps: 0,
    unmatchedOps: 0,
    deletedCount: 0,
    modifiedCount: 0,
    placeholderCount: 0,
    strippedReasoningCount: 0,
    insertedCount: 0,
    earliestChangedIndex: null,
    presetIds: [...plan.presetIds],
  };

  if (plan.ops.length === 0 && rules.length === 0) {
    return { payload, changed: false, summary: baseSummary };
  }
  if (protocol === 'unsupported') {
    return {
      payload,
      changed: false,
      summary: { ...baseSummary, skippedReason: 'Unsupported request protocol' },
    };
  }
  if (
    protocol === 'openai-responses' &&
    typeof payload.previous_response_id === 'string' &&
    payload.previous_response_id
  ) {
    return {
      payload,
      changed: false,
      summary: {
        ...baseSummary,
        skippedReason:
          'Stateful Responses request with previous_response_id cannot rewrite server history',
      },
    };
  }
  if (protocol === 'openai-chat') {
    return rewriteOpenAiChat(payload, plan, rules, settings, baseSummary);
  }
  if (protocol === 'anthropic') {
    return rewriteAnthropic(payload, plan, rules, settings, baseSummary);
  }
  return rewriteOpenAiResponses(payload, plan, rules, settings, baseSummary);
}

function rewriteOpenAiChat(
  payload: Record<string, unknown>,
  plan: ContextEditPlan,
  rules: readonly ContextPresetRule[],
  settings: LoomSettings,
  base: AppliedContextEditSummary,
): ContextRewriteResult {
  const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
  const messages = rawMessages.map((m) => ({ ...object(m) }));
  const { byAnchor, inserts } = indexManualOps(plan.ops);

  const toolNameByCallId = new Map<string, string>();
  for (const msg of messages) {
    for (const call of extractToolCallIds(msg)) {
      if (call.name) toolNameByCallId.set(call.id, call.name);
    }
  }

  const seen = new Map<string, number>();
  let leadingSystem = true;
  const anchors: ContextAnchor[] = [];
  const roles: string[] = [];
  for (const msg of messages) {
    const role = String(msg.role ?? 'assistant');
    if (leadingSystem && role !== 'system' && role !== 'developer') leadingSystem = false;
    roles.push(role);
    anchors.push(canonicalMessageAnchor(msg, leadingSystem, seen, toolNameByCallId));
  }
  const { turnOf, totalTurns } = computeTurnNumbers(roles);

  const matchedOpIds = new Set<string>();
  const deletedIndices = new Set<number>();
  const dropCallIds = new Set<string>();
  let earliestChangedIndex: number | null = null;
  let modifiedCount = 0;
  let placeholderCount = 0;
  let strippedReasoningCount = 0;
  let insertedCount = 0;
  const markChange = (index: number) => {
    if (earliestChangedIndex === null || index < earliestChangedIndex) earliestChangedIndex = index;
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as Record<string, unknown>;
    const anchor = anchors[i] as ContextAnchor;
    const manualList = byAnchor.get(anchorKey(anchor)) ?? [];
    const kept = manualList.some((op) => op.op === 'keep');
    if (kept) {
      for (const op of manualList) if (op.op === 'keep') matchedOpIds.add(op.id);
    }

    // Presets first (unless manually exempted or overridden).
    if (!kept && rules.length > 0) {
      const turn = turnOf[i] ?? -1;
      const age = turn < 0 ? 0 : totalTurns - 1 - turn;
      for (const rule of rules) {
        if (
          rule.kind === 'placeholder_old_tool_outputs' &&
          anchor.kind === 'tool_result' &&
          age >= rule.keepRecentTurns &&
          !manualList.some(
            (op) => op.op === 'delete' || op.op === 'placeholder' || op.op === 'replace_text',
          )
        ) {
          const text = extractVisibleText(msg.content);
          const tokens = approxTokens(text);
          if (tokens >= (rule.minTokens ?? 1000)) {
            const tpl = rule.placeholderTemplate || settings.edit.toolPlaceholderTemplate;
            msg.content = formatPlaceholderText(tpl, { name: anchor.toolName, tokens });
            placeholderCount++;
            markChange(i);
          }
        } else if (
          rule.kind === 'strip_old_reasoning' &&
          hasReasoningBlock(msg) &&
          age >= rule.keepRecentTurns &&
          !manualList.some((op) => op.op === 'delete' || op.op === 'strip_reasoning')
        ) {
          delete msg.reasoning;
          delete msg.reasoning_content;
          delete msg.reasoning_details;
          strippedReasoningCount++;
          markChange(i);
        }
      }
    }

    // Manual ops.
    for (const op of manualList) {
      matchedOpIds.add(op.id);
      if (op.op === 'keep') continue;
      if (op.op === 'delete') {
        deletedIndices.add(i);
        if (anchor.kind === 'tool_result') dropCallIds.add(anchor.callId);
        for (const call of extractToolCallIds(msg)) dropCallIds.add(call.id);
        markChange(i);
      } else if (op.op === 'placeholder') {
        const text = extractVisibleText(msg.content);
        const tokens = approxTokens(text);
        msg.content =
          op.text !== undefined
            ? op.text
            : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                name: anchor.kind === 'tool_result' ? anchor.toolName : undefined,
                tokens,
              });
        placeholderCount++;
        markChange(i);
      } else if (op.op === 'replace_text') {
        msg.content = replaceTextInContent(msg.content, op.text, 'text');
        modifiedCount++;
        markChange(i);
      } else if (op.op === 'strip_reasoning') {
        if (hasReasoningBlock(msg)) {
          delete msg.reasoning;
          delete msg.reasoning_content;
          delete msg.reasoning_details;
          strippedReasoningCount++;
          markChange(i);
        }
      }
    }
    // Sub-block tool_call deletions on assistant messages that also have text.
    if (!deletedIndices.has(i)) {
      for (const call of extractToolCallIds(msg)) {
        const callAnchor: ContextAnchor = { kind: 'tool_call', callId: call.id };
        if (anchorKey(callAnchor) === anchorKey(anchor)) continue;
        for (const op of byAnchor.get(anchorKey(callAnchor)) ?? []) {
          if (op.op === 'delete') {
            matchedOpIds.add(op.id);
            dropCallIds.add(call.id);
            markChange(i);
          }
        }
      }
    }
  }

  // Propagate paired tool_call <-> tool_result deletions so upstream never rejects with 400.
  if (dropCallIds.size > 0) {
    for (let i = 0; i < messages.length; i++) {
      if (deletedIndices.has(i)) continue;
      const msg = messages[i] as Record<string, unknown>;
      const anchor = anchors[i] as ContextAnchor;
      if (anchor.kind === 'tool_result' && dropCallIds.has(anchor.callId)) {
        deletedIndices.add(i);
        markChange(i);
        continue;
      }
      if (Array.isArray(msg.tool_calls)) {
        const remaining = msg.tool_calls.filter(
          (call) => !dropCallIds.has(String(object(call).id ?? '')),
        );
        if (remaining.length !== msg.tool_calls.length) {
          markChange(i);
          if (remaining.length > 0) {
            msg.tool_calls = remaining;
          } else {
            delete msg.tool_calls;
            if (!extractVisibleText(msg.content).trim()) {
              deletedIndices.add(i);
            }
          }
        }
      }
    }
  }

  const nextMessages: Record<string, unknown>[] = [];
  for (let i = 0; i < messages.length; i++) {
    const anchor = anchors[i] as ContextAnchor;
    if (!deletedIndices.has(i)) nextMessages.push(messages[i] as Record<string, unknown>);
    const afterInserts = inserts.get(anchorKey(anchor));
    if (afterInserts) {
      for (const ins of afterInserts) {
        matchedOpIds.add(ins.id);
        nextMessages.push({ role: ins.role, content: ins.text });
        insertedCount++;
        markChange(i);
      }
    }
  }
  const tailInserts = inserts.get('tail');
  if (tailInserts) {
    for (const ins of tailInserts) {
      matchedOpIds.add(ins.id);
      nextMessages.push({ role: ins.role, content: ins.text });
      insertedCount++;
      markChange(messages.length);
    }
  }

  const deletedCount = deletedIndices.size;
  const changed =
    deletedCount > 0 ||
    modifiedCount > 0 ||
    placeholderCount > 0 ||
    strippedReasoningCount > 0 ||
    insertedCount > 0;
  const unmatchedOps = plan.ops.filter((op) => !matchedOpIds.has(op.id)).length;
  const summary: AppliedContextEditSummary = {
    ...base,
    changed,
    matchedOps: matchedOpIds.size,
    unmatchedOps,
    deletedCount,
    modifiedCount,
    placeholderCount,
    strippedReasoningCount,
    insertedCount,
    earliestChangedIndex,
  };
  return {
    payload: changed ? { ...payload, messages: nextMessages } : payload,
    changed,
    summary,
  };
}

function rewriteAnthropic(
  payload: Record<string, unknown>,
  plan: ContextEditPlan,
  rules: readonly ContextPresetRule[],
  settings: LoomSettings,
  base: AppliedContextEditSummary,
): ContextRewriteResult {
  const { byAnchor, inserts } = indexManualOps(plan.ops);
  const matchedOpIds = new Set<string>();
  let earliestChangedIndex: number | null = null;
  let deletedCount = 0;
  let modifiedCount = 0;
  let placeholderCount = 0;
  let strippedReasoningCount = 0;
  let insertedCount = 0;
  const markChange = (index: number) => {
    if (earliestChangedIndex === null || index < earliestChangedIndex) earliestChangedIndex = index;
  };

  let nextSystem = payload.system;
  let systemChanged = false;
  const systemOps = byAnchor.get('system') ?? [];
  for (const op of systemOps) {
    matchedOpIds.add(op.id);
    if (op.op === 'replace_text') {
      nextSystem = replaceTextInContent(payload.system, op.text, 'text');
      systemChanged = true;
      modifiedCount++;
      markChange(0);
    } else if (op.op === 'delete') {
      nextSystem = undefined;
      systemChanged = true;
      deletedCount++;
      markChange(0);
    }
  }

  const rawMessages = Array.isArray(payload.messages) ? payload.messages : [];
  const messages: Record<string, unknown>[] = rawMessages.map((m) => {
    const obj = object(m);
    return {
      ...obj,
      ...(Array.isArray(obj.content)
        ? {
            content: obj.content.map((b) =>
              typeof b === 'object' && b !== null ? { ...object(b) } : b,
            ),
          }
        : {}),
    };
  });

  const toolNameByCallId = new Map<string, string>();
  for (const msg of messages) {
    for (const call of extractToolCallIds(msg)) {
      if (call.name) toolNameByCallId.set(call.id, call.name);
    }
  }

  const seen = new Map<string, number>();
  const msgAnchors: ContextAnchor[] = [];
  const logicalRoles: string[] = [];
  for (const msg of messages) {
    const role = String(msg.role ?? 'assistant');
    const isToolOnlyUser =
      role === 'user' &&
      Array.isArray(msg.content) &&
      msg.content.length > 0 &&
      msg.content.every((b) => object(b).type === 'tool_result');
    logicalRoles.push(isToolOnlyUser ? 'tool' : role);
    msgAnchors.push(canonicalMessageAnchor(msg, false, seen, toolNameByCallId));
  }
  const { turnOf, totalTurns } = computeTurnNumbers(logicalRoles);
  const indexOffset = payload.system !== undefined ? 1 : 0;

  const deletedMessages = new Set<number>();
  const dropCallIds = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as Record<string, unknown>;
    const anchor = msgAnchors[i] as ContextAnchor;
    const turn = turnOf[i] ?? -1;
    const age = turn < 0 ? 0 : totalTurns - 1 - turn;

    // 1. Block-level tool_result handling inside Anthropic user messages.
    if (Array.isArray(msg.content)) {
      const nextBlocks: unknown[] = [];
      let blocksChanged = false;
      for (const block of msg.content) {
        const entry = object(block);
        if (
          entry.type === 'tool_result' &&
          typeof entry.tool_use_id === 'string' &&
          entry.tool_use_id
        ) {
          const callId = entry.tool_use_id;
          const toolName = toolNameByCallId.get(callId);
          const blockAnchor: ContextAnchor = {
            kind: 'tool_result',
            callId,
            ...(toolName ? { toolName } : {}),
          };
          const blockOps = byAnchor.get(anchorKey(blockAnchor)) ?? [];
          const kept = blockOps.some((op) => op.op === 'keep');
          let removed = false;
          let blockHandled = false;
          for (const op of blockOps) {
            matchedOpIds.add(op.id);
            if (op.op === 'keep') {
              blockHandled = true;
            } else if (op.op === 'delete') {
              dropCallIds.add(callId);
              deletedCount++;
              removed = true;
              blocksChanged = true;
              blockHandled = true;
              markChange(i + indexOffset);
            } else if (op.op === 'placeholder') {
              const text = extractVisibleText(entry.content);
              const tokens = approxTokens(text);
              entry.content =
                op.text !== undefined
                  ? op.text
                  : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                      name: toolName,
                      tokens,
                    });
              placeholderCount++;
              blocksChanged = true;
              blockHandled = true;
              markChange(i + indexOffset);
            } else if (op.op === 'replace_text') {
              entry.content = replaceTextInContent(entry.content, op.text, 'text');
              modifiedCount++;
              blocksChanged = true;
              blockHandled = true;
              markChange(i + indexOffset);
            }
          }
          if (!kept && !blockHandled) {
            for (const rule of rules) {
              if (rule.kind === 'placeholder_old_tool_outputs' && age >= rule.keepRecentTurns) {
                const text = extractVisibleText(entry.content);
                const tokens = approxTokens(text);
                if (tokens >= (rule.minTokens ?? 1000)) {
                  const tpl = rule.placeholderTemplate || settings.edit.toolPlaceholderTemplate;
                  entry.content = formatPlaceholderText(tpl, { name: toolName, tokens });
                  placeholderCount++;
                  blocksChanged = true;
                  markChange(i + indexOffset);
                }
              }
            }
          }
          if (!removed) nextBlocks.push(entry);
          continue;
        }
        nextBlocks.push(block);
      }
      if (blocksChanged) {
        msg.content = nextBlocks;
        if (nextBlocks.length === 0) {
          deletedMessages.add(i);
          continue;
        }
      }
    }

    // 2. Message-level ops (skip if anchor was already handled as single tool_result block).
    const manualList = anchor.kind === 'tool_result' ? [] : (byAnchor.get(anchorKey(anchor)) ?? []);
    const kept = manualList.some((op) => op.op === 'keep');
    if (kept) {
      for (const op of manualList) if (op.op === 'keep') matchedOpIds.add(op.id);
    }

    if (!kept) {
      for (const rule of rules) {
        if (
          rule.kind === 'strip_old_reasoning' &&
          hasReasoningBlock(msg) &&
          age >= rule.keepRecentTurns &&
          !manualList.some((op) => op.op === 'delete' || op.op === 'strip_reasoning')
        ) {
          if (Array.isArray(msg.content)) {
            msg.content = msg.content.filter((b) => {
              const type = object(b).type;
              return type !== 'thinking' && type !== 'redacted_thinking';
            });
            strippedReasoningCount++;
            markChange(i + indexOffset);
          }
        }
      }
    }

    for (const op of manualList) {
      matchedOpIds.add(op.id);
      if (op.op === 'keep') continue;
      if (op.op === 'delete') {
        deletedMessages.add(i);
        deletedCount++;
        for (const call of extractToolCallIds(msg)) dropCallIds.add(call.id);
        markChange(i + indexOffset);
      } else if (op.op === 'replace_text') {
        msg.content = replaceTextInContent(msg.content, op.text, 'text');
        modifiedCount++;
        markChange(i + indexOffset);
      } else if (op.op === 'strip_reasoning') {
        if (Array.isArray(msg.content) && hasReasoningBlock(msg)) {
          msg.content = msg.content.filter((b) => {
            const type = object(b).type;
            return type !== 'thinking' && type !== 'redacted_thinking';
          });
          strippedReasoningCount++;
          markChange(i + indexOffset);
        }
      }
    }
    // Sub-block tool_use deletions on assistant messages that also contain text blocks.
    if (!deletedMessages.has(i)) {
      for (const call of extractToolCallIds(msg)) {
        const callAnchor: ContextAnchor = { kind: 'tool_call', callId: call.id };
        if (anchorKey(callAnchor) === anchorKey(anchor)) continue;
        for (const op of byAnchor.get(anchorKey(callAnchor)) ?? []) {
          if (op.op === 'delete') {
            matchedOpIds.add(op.id);
            dropCallIds.add(call.id);
            markChange(i + indexOffset);
          }
        }
      }
    }
  }

  // Paired tool_use <-> tool_result cleanup across Anthropic messages.
  if (dropCallIds.size > 0) {
    for (let i = 0; i < messages.length; i++) {
      if (deletedMessages.has(i)) continue;
      const msg = messages[i] as Record<string, unknown>;
      if (!Array.isArray(msg.content)) continue;
      const before = msg.content.length;
      const remaining = msg.content.filter((b) => {
        const entry = object(b);
        if (entry.type === 'tool_use' && typeof entry.id === 'string' && dropCallIds.has(entry.id))
          return false;
        if (
          entry.type === 'tool_result' &&
          typeof entry.tool_use_id === 'string' &&
          dropCallIds.has(entry.tool_use_id)
        )
          return false;
        return true;
      });
      if (remaining.length !== before) {
        markChange(i + indexOffset);
        if (remaining.length === 0) {
          deletedMessages.add(i);
        } else {
          msg.content = remaining;
        }
      }
    }
  }

  // Build final message list with inserts + Anthropic adjacent same-role merge guard.
  const rawFinal: Record<string, unknown>[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as Record<string, unknown>;
    if (!deletedMessages.has(i)) {
      if (Array.isArray(msg.content) && msg.content.length === 0) {
        // Never emit an empty content array to Anthropic.
        deletedMessages.add(i);
      } else {
        rawFinal.push(msg);
      }
    }
    const afterInserts = inserts.get(anchorKey(msgAnchors[i] as ContextAnchor));
    if (afterInserts) {
      for (const ins of afterInserts) {
        matchedOpIds.add(ins.id);
        rawFinal.push({ role: ins.role === 'system' ? 'user' : ins.role, content: ins.text });
        insertedCount++;
        markChange(i + indexOffset);
      }
    }
  }
  const tailInserts = inserts.get('tail');
  if (tailInserts) {
    for (const ins of tailInserts) {
      matchedOpIds.add(ins.id);
      rawFinal.push({ role: ins.role === 'system' ? 'user' : ins.role, content: ins.text });
      insertedCount++;
      markChange(messages.length + indexOffset);
    }
  }

  // Merge adjacent same-role Anthropic messages (e.g. after deleting an intermediate assistant turn).
  const toBlocks = (content: unknown): unknown[] => {
    if (Array.isArray(content)) return content;
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    return [];
  };
  const mergedFinal: Record<string, unknown>[] = [];
  for (const msg of rawFinal) {
    const prev = mergedFinal.at(-1);
    if (prev && prev.role === msg.role) {
      prev.content = [...toBlocks(prev.content), ...toBlocks(msg.content)];
    } else {
      mergedFinal.push(msg);
    }
  }

  const changed =
    systemChanged ||
    deletedCount > 0 ||
    modifiedCount > 0 ||
    placeholderCount > 0 ||
    strippedReasoningCount > 0 ||
    insertedCount > 0;
  const unmatchedOps = plan.ops.filter((op) => !matchedOpIds.has(op.id)).length;
  const nextPayload: Record<string, unknown> = { ...payload, messages: mergedFinal };
  if (systemChanged) {
    if (nextSystem === undefined) delete nextPayload.system;
    else nextPayload.system = nextSystem;
  }
  return {
    payload: changed ? nextPayload : payload,
    changed,
    summary: {
      ...base,
      changed,
      matchedOps: matchedOpIds.size,
      unmatchedOps,
      deletedCount,
      modifiedCount,
      placeholderCount,
      strippedReasoningCount,
      insertedCount,
      earliestChangedIndex,
    },
  };
}

function rewriteOpenAiResponses(
  payload: Record<string, unknown>,
  plan: ContextEditPlan,
  rules: readonly ContextPresetRule[],
  settings: LoomSettings,
  base: AppliedContextEditSummary,
): ContextRewriteResult {
  const { byAnchor, inserts } = indexManualOps(plan.ops);
  const matchedOpIds = new Set<string>();
  let earliestChangedIndex: number | null = null;
  let deletedCount = 0;
  let modifiedCount = 0;
  let placeholderCount = 0;
  let strippedReasoningCount = 0;
  let insertedCount = 0;
  const markChange = (index: number) => {
    if (earliestChangedIndex === null || index < earliestChangedIndex) earliestChangedIndex = index;
  };

  let nextInstructions = payload.instructions;
  let instructionsChanged = false;
  for (const op of byAnchor.get('system') ?? []) {
    matchedOpIds.add(op.id);
    if (op.op === 'replace_text') {
      nextInstructions = op.text;
      instructionsChanged = true;
      modifiedCount++;
      markChange(0);
    } else if (op.op === 'delete') {
      nextInstructions = undefined;
      instructionsChanged = true;
      deletedCount++;
      markChange(0);
    }
  }

  const rawInput = Array.isArray(payload.input)
    ? payload.input
    : typeof payload.input === 'string'
      ? [{ type: 'message', role: 'user', content: payload.input }]
      : [];
  const items = rawInput.map((item) => ({ ...object(item) }));
  const indexOffset = typeof payload.instructions === 'string' && payload.instructions ? 1 : 0;

  const toolNameByCallId = new Map<string, string>();
  for (const item of items) {
    if (
      item.type === 'function_call' &&
      typeof item.call_id === 'string' &&
      typeof item.name === 'string'
    ) {
      toolNameByCallId.set(item.call_id, item.name);
    }
  }

  const seen = new Map<string, number>();
  const anchors: ContextAnchor[] = [];
  const logicalRoles: string[] = [];
  for (const item of items) {
    if (item.type === 'function_call_output' && typeof item.call_id === 'string') {
      const toolName = toolNameByCallId.get(item.call_id);
      anchors.push({
        kind: 'tool_result',
        callId: item.call_id,
        ...(toolName ? { toolName } : {}),
      });
      logicalRoles.push('tool');
    } else if (item.type === 'function_call' && typeof item.call_id === 'string') {
      const toolName = typeof item.name === 'string' ? item.name : undefined;
      anchors.push({
        kind: 'tool_call',
        callId: item.call_id,
        ...(toolName ? { toolName } : {}),
      });
      logicalRoles.push('assistant');
    } else if (item.type === 'reasoning') {
      const summaryText = Array.isArray(item.summary)
        ? item.summary.map((s) => String(object(s).text ?? '')).join('\n')
        : '';
      const contentHash = hashCanonicalText(summaryText);
      const key = `assistant:${contentHash}`;
      const occurrence = seen.get(key) ?? 0;
      seen.set(key, occurrence + 1);
      anchors.push({ kind: 'message', role: 'assistant', contentHash, occurrence });
      logicalRoles.push('assistant');
    } else {
      const role = typeof item.role === 'string' ? item.role : 'assistant';
      const text = extractVisibleText(item.content);
      const contentHash = hashCanonicalText(text);
      const key = `${role}:${contentHash}`;
      const occurrence = seen.get(key) ?? 0;
      seen.set(key, occurrence + 1);
      anchors.push({ kind: 'message', role, contentHash, occurrence });
      logicalRoles.push(role);
    }
  }
  const { turnOf, totalTurns } = computeTurnNumbers(logicalRoles);

  const deletedIndices = new Set<number>();
  const dropCallIds = new Set<string>();

  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Record<string, unknown>;
    const anchor = anchors[i] as ContextAnchor;
    const manualList = byAnchor.get(anchorKey(anchor)) ?? [];
    const kept = manualList.some((op) => op.op === 'keep');
    if (kept) {
      for (const op of manualList) if (op.op === 'keep') matchedOpIds.add(op.id);
    }
    const turn = turnOf[i] ?? -1;
    const age = turn < 0 ? 0 : totalTurns - 1 - turn;

    if (!kept) {
      for (const rule of rules) {
        if (
          rule.kind === 'placeholder_old_tool_outputs' &&
          item.type === 'function_call_output' &&
          anchor.kind === 'tool_result' &&
          age >= rule.keepRecentTurns &&
          !manualList.some(
            (op) => op.op === 'delete' || op.op === 'placeholder' || op.op === 'replace_text',
          )
        ) {
          const text =
            typeof item.output === 'string' ? item.output : extractVisibleText(item.output);
          const tokens = approxTokens(text);
          if (tokens >= (rule.minTokens ?? 1000)) {
            const tpl = rule.placeholderTemplate || settings.edit.toolPlaceholderTemplate;
            item.output = formatPlaceholderText(tpl, { name: anchor.toolName, tokens });
            placeholderCount++;
            markChange(i + indexOffset);
          }
        } else if (
          rule.kind === 'strip_old_reasoning' &&
          item.type === 'reasoning' &&
          age >= rule.keepRecentTurns &&
          !manualList.some((op) => op.op === 'delete' || op.op === 'strip_reasoning')
        ) {
          deletedIndices.add(i);
          strippedReasoningCount++;
          markChange(i + indexOffset);
        }
      }
    }

    for (const op of manualList) {
      matchedOpIds.add(op.id);
      if (op.op === 'keep') continue;
      if (op.op === 'delete') {
        deletedIndices.add(i);
        deletedCount++;
        if (anchor.kind === 'tool_result' || anchor.kind === 'tool_call')
          dropCallIds.add(anchor.callId);
        markChange(i + indexOffset);
      } else if (op.op === 'placeholder' && item.type === 'function_call_output') {
        const text =
          typeof item.output === 'string' ? item.output : extractVisibleText(item.output);
        const tokens = approxTokens(text);
        item.output =
          op.text !== undefined
            ? op.text
            : formatPlaceholderText(settings.edit.toolPlaceholderTemplate, {
                name: anchor.kind === 'tool_result' ? anchor.toolName : undefined,
                tokens,
              });
        placeholderCount++;
        markChange(i + indexOffset);
      } else if (op.op === 'replace_text') {
        if (item.type === 'function_call_output') {
          item.output = op.text;
        } else {
          const partType = item.role === 'assistant' ? 'output_text' : 'input_text';
          item.content = replaceTextInContent(item.content, op.text, partType);
        }
        modifiedCount++;
        markChange(i + indexOffset);
      } else if (op.op === 'strip_reasoning' && item.type === 'reasoning') {
        deletedIndices.add(i);
        strippedReasoningCount++;
        markChange(i + indexOffset);
      }
    }
  }

  // Paired function_call <-> function_call_output cleanup.
  if (dropCallIds.size > 0) {
    for (let i = 0; i < items.length; i++) {
      if (deletedIndices.has(i)) continue;
      const item = items[i] as Record<string, unknown>;
      if (
        (item.type === 'function_call' || item.type === 'function_call_output') &&
        typeof item.call_id === 'string' &&
        dropCallIds.has(item.call_id)
      ) {
        deletedIndices.add(i);
        deletedCount++;
        markChange(i + indexOffset);
      }
    }
  }

  const nextInput: Record<string, unknown>[] = [];
  for (let i = 0; i < items.length; i++) {
    if (!deletedIndices.has(i)) nextInput.push(items[i] as Record<string, unknown>);
    const afterInserts = inserts.get(anchorKey(anchors[i] as ContextAnchor));
    if (afterInserts) {
      for (const ins of afterInserts) {
        matchedOpIds.add(ins.id);
        nextInput.push({ type: 'message', role: ins.role, content: ins.text });
        insertedCount++;
        markChange(i + indexOffset);
      }
    }
  }
  const tailInserts = inserts.get('tail');
  if (tailInserts) {
    for (const ins of tailInserts) {
      matchedOpIds.add(ins.id);
      nextInput.push({ type: 'message', role: ins.role, content: ins.text });
      insertedCount++;
      markChange(items.length + indexOffset);
    }
  }

  const changed =
    instructionsChanged ||
    deletedCount > 0 ||
    modifiedCount > 0 ||
    placeholderCount > 0 ||
    strippedReasoningCount > 0 ||
    insertedCount > 0;
  const unmatchedOps = plan.ops.filter((op) => !matchedOpIds.has(op.id)).length;
  const nextPayload: Record<string, unknown> = { ...payload, input: nextInput };
  if (instructionsChanged) {
    if (nextInstructions === undefined) delete nextPayload.instructions;
    else nextPayload.instructions = nextInstructions;
  }
  return {
    payload: changed ? nextPayload : payload,
    changed,
    summary: {
      ...base,
      changed,
      matchedOps: matchedOpIds.size,
      unmatchedOps,
      deletedCount,
      modifiedCount,
      placeholderCount,
      strippedReasoningCount,
      insertedCount,
      earliestChangedIndex,
    },
  };
}
