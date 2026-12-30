import type { DatabaseSync } from 'node:sqlite';
import { needsApplyBaselineResolution } from './context-edit.ts';
import {
  builtinContextPresets,
  type ContextBaseline,
  type ContextEditPlan,
  type ContextPreset,
  type ContextPresetRule,
  defaultSessionContextEditState,
  emptyContextEditPlan,
  type LoomSettings,
  normalizeLoomSettings,
  type SessionContextEditState,
  validateContextEditPlan,
  validateLoomSettingsPatch,
} from './context-edit-types.ts';

function parsePlan(jsonText: unknown): ContextEditPlan {
  if (typeof jsonText !== 'string' || !jsonText) return emptyContextEditPlan();
  try {
    return validateContextEditPlan(JSON.parse(jsonText));
  } catch {
    return emptyContextEditPlan();
  }
}

export function getLoomSettings(db: DatabaseSync): LoomSettings {
  const rows = db.prepare('SELECT key, value FROM loom_settings').all() as Array<{
    key: string;
    value: string;
  }>;
  const raw: Record<string, unknown> = {};
  for (const row of rows) {
    try {
      raw[row.key] = JSON.parse(row.value);
    } catch {
      raw[row.key] = row.value;
    }
  }
  return normalizeLoomSettings(raw);
}

export function updateLoomSettings(db: DatabaseSync, patch: unknown): LoomSettings {
  const updates = validateLoomSettingsPatch(patch);
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO loom_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  );
  for (const [key, value] of Object.entries(updates)) {
    stmt.run(key, JSON.stringify(value), now);
  }
  return getLoomSettings(db);
}

export function getSessionContextEdit(
  db: DatabaseSync,
  sessionId: string,
): SessionContextEditState {
  const row = db
    .prepare(
      `SELECT session_id, enabled, draft_json, active_json, draft_revision, active_revision, updated_at, applied_at
       FROM context_edits WHERE session_id = ?`,
    )
    .get(sessionId) as
    | {
        session_id: string;
        enabled: number;
        draft_json: string;
        active_json: string;
        draft_revision: number;
        active_revision: number;
        updated_at: string | null;
        applied_at: string | null;
      }
    | undefined;
  if (!row) return defaultSessionContextEditState(sessionId);
  return {
    sessionId: row.session_id,
    enabled: row.enabled === 1,
    draft: parsePlan(row.draft_json),
    active: parsePlan(row.active_json),
    draftRevision: Number(row.draft_revision) || 0,
    activeRevision: Number(row.active_revision) || 0,
    updatedAt: row.updated_at ?? null,
    appliedAt: row.applied_at ?? null,
  };
}

export function saveSessionContextEditDraft(
  db: DatabaseSync,
  sessionId: string,
  planInput: unknown,
  options: { autoApply?: boolean } = {},
): SessionContextEditState {
  const plan = validateContextEditPlan(planInput);
  const current = getSessionContextEdit(db, sessionId);
  const now = new Date().toISOString();
  const nextDraftRev = current.draftRevision + 1;
  const shouldApply = options.autoApply === true;
  const hasEdits = plan.ops.length > 0 || plan.presetIds.length > 0;
  const nextActive = shouldApply ? plan : current.active;
  const nextActiveRev = shouldApply ? current.activeRevision + 1 : current.activeRevision;
  const nextEnabled = shouldApply ? hasEdits : current.enabled;
  const nextAppliedAt = shouldApply ? now : current.appliedAt;
  db.prepare(
    `INSERT INTO context_edits
       (session_id, enabled, draft_json, active_json, draft_revision, active_revision, updated_at, applied_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       enabled = excluded.enabled,
       draft_json = excluded.draft_json,
       active_json = excluded.active_json,
       draft_revision = excluded.draft_revision,
       active_revision = excluded.active_revision,
       updated_at = excluded.updated_at,
       applied_at = excluded.applied_at`,
  ).run(
    sessionId,
    nextEnabled ? 1 : 0,
    JSON.stringify(plan),
    JSON.stringify(nextActive),
    nextDraftRev,
    nextActiveRev,
    now,
    nextAppliedAt,
  );
  return getSessionContextEdit(db, sessionId);
}

export function applySessionContextEdit(
  db: DatabaseSync,
  sessionId: string,
  options: { baselineSource?: ContextBaseline } = {},
): SessionContextEditState {
  const current = getSessionContextEdit(db, sessionId);
  const now = new Date().toISOString();
  const baselineSource = options.baselineSource;
  const draft =
    baselineSource !== undefined && needsApplyBaselineResolution(current.draft)
      ? { ...current.draft, baselineSource }
      : current.draft;
  const hasEdits = draft.ops.length > 0 || draft.presetIds.length > 0;
  const nextActiveRev = current.activeRevision + 1;
  db.prepare(
    `INSERT INTO context_edits
       (session_id, enabled, draft_json, active_json, draft_revision, active_revision, updated_at, applied_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       enabled = excluded.enabled,
       draft_json = excluded.draft_json,
       active_json = excluded.active_json,
       active_revision = excluded.active_revision,
       updated_at = excluded.updated_at,
       applied_at = excluded.applied_at`,
  ).run(
    sessionId,
    hasEdits ? 1 : 0,
    JSON.stringify(draft),
    JSON.stringify(draft),
    current.draftRevision,
    nextActiveRev,
    now,
    now,
  );
  return getSessionContextEdit(db, sessionId);
}

export function setSessionContextEditEnabled(
  db: DatabaseSync,
  sessionId: string,
  enabled: boolean,
): SessionContextEditState {
  const current = getSessionContextEdit(db, sessionId);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO context_edits
       (session_id, enabled, draft_json, active_json, draft_revision, active_revision, updated_at, applied_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`,
  ).run(
    sessionId,
    enabled ? 1 : 0,
    JSON.stringify(current.draft),
    JSON.stringify(current.active),
    current.draftRevision,
    current.activeRevision,
    now,
    current.appliedAt,
  );
  return getSessionContextEdit(db, sessionId);
}

export function resetSessionContextEditDraft(
  db: DatabaseSync,
  sessionId: string,
  target: 'active' | 'empty',
): SessionContextEditState {
  const current = getSessionContextEdit(db, sessionId);
  const nextDraft = target === 'active' ? current.active : emptyContextEditPlan();
  const nextActive = target === 'empty' ? emptyContextEditPlan() : current.active;
  const nextEnabled = target === 'empty' ? false : current.enabled;
  const now = new Date().toISOString();
  const nextDraftRev = current.draftRevision + 1;
  const nextActiveRev = target === 'empty' ? current.activeRevision + 1 : current.activeRevision;
  db.prepare(
    `INSERT INTO context_edits
       (session_id, enabled, draft_json, active_json, draft_revision, active_revision, updated_at, applied_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       enabled = excluded.enabled,
       draft_json = excluded.draft_json,
       active_json = excluded.active_json,
       draft_revision = excluded.draft_revision,
       active_revision = excluded.active_revision,
       updated_at = excluded.updated_at,
       applied_at = excluded.applied_at`,
  ).run(
    sessionId,
    nextEnabled ? 1 : 0,
    JSON.stringify(nextDraft),
    JSON.stringify(nextActive),
    nextDraftRev,
    nextActiveRev,
    now,
    target === 'empty' ? now : current.appliedAt,
  );
  return getSessionContextEdit(db, sessionId);
}

export function listContextPresets(db: DatabaseSync): ContextPreset[] {
  const builtins = builtinContextPresets();
  const rows = db
    .prepare(
      'SELECT id, name, description, builtin, rules_json, created_at, updated_at FROM context_presets ORDER BY updated_at DESC, id ASC',
    )
    .all() as Array<{
    id: string;
    name: string;
    description: string;
    builtin: number;
    rules_json: string;
    created_at: string;
    updated_at: string;
  }>;
  const custom: ContextPreset[] = [];
  for (const row of rows) {
    if (builtins.some((b) => b.id === row.id)) continue;
    let rules: ContextPresetRule[] = [];
    try {
      const parsed = JSON.parse(row.rules_json);
      if (Array.isArray(parsed)) rules = parsed as ContextPresetRule[];
    } catch {
      rules = [];
    }
    custom.push({
      id: row.id,
      name: row.name,
      description: row.description,
      builtin: row.builtin === 1,
      rules,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  return [...builtins, ...custom];
}

export function getActiveContextEditForProxy(
  db: DatabaseSync,
  sessionId: string,
): {
  state: SessionContextEditState;
  settings: LoomSettings;
  presets: ContextPreset[];
} {
  return {
    state: getSessionContextEdit(db, sessionId),
    settings: getLoomSettings(db),
    presets: listContextPresets(db),
  };
}
