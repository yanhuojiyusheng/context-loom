import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { object } from './protocol.ts';
import { json, type RequestBodyReader } from './server-http.ts';

const HOOK_BODY_LIMIT = 64 * 1024;
const ACTIVE_SESSION_TTL_MS = 120_000;
const MAX_STORED_SESSIONS = 2048;
const SYNC_DEBOUNCE_MS = 150;
const META_FILENAME = 'antigravity-meta.json';

export interface AntigravitySessionHookMeta {
  cwd?: string;
  modelName?: string;
  transcriptPath?: string;
  updatedAtMs: number;
}

export interface AntigravityRoutesDeps {
  dataDir: string;
  onHookSync?: (sessionId: string) => void;
  isShuttingDown: () => boolean;
}

function trimString(value: unknown, maxLen = 1024): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function loadPersistedMeta(metaPath: string): Map<string, AntigravitySessionHookMeta> {
  const map = new Map<string, AntigravitySessionHookMeta>();
  if (!existsSync(metaPath)) return map;
  try {
    const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;
    for (const [sessionId, entry] of Object.entries(raw as Record<string, unknown>)) {
      if (!sessionId || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      const cwd = trimString(item.cwd, 1024);
      const modelName = trimString(item.modelName, 256);
      const transcriptPath = trimString(item.transcriptPath, 2048);
      const updatedAtMs =
        typeof item.updatedAtMs === 'number' && Number.isFinite(item.updatedAtMs)
          ? item.updatedAtMs
          : Date.now();
      if (cwd || modelName || transcriptPath) {
        map.set(sessionId, {
          ...(cwd ? { cwd } : {}),
          ...(modelName ? { modelName } : {}),
          ...(transcriptPath ? { transcriptPath } : {}),
          updatedAtMs,
        });
      }
    }
  } catch {
    // Ignore corrupt or unreadable cache; hook notifications rebuild it naturally.
  }
  return map;
}

export function createAntigravityRoutes(deps: AntigravityRoutesDeps) {
  const { dataDir, onHookSync, isShuttingDown } = deps;
  const metaPath = join(resolve(dataDir), META_FILENAME);
  const sessionMeta = loadPersistedMeta(metaPath);
  const activeSessions = new Map<string, number>();
  const pendingSyncTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let persistTimer: ReturnType<typeof setTimeout> | undefined;

  const pruneMeta = () => {
    if (sessionMeta.size <= MAX_STORED_SESSIONS) return;
    const entries = [...sessionMeta.entries()].sort((a, b) => a[1].updatedAtMs - b[1].updatedAtMs);
    const excess = entries.length - MAX_STORED_SESSIONS;
    for (let i = 0; i < excess; i++) {
      const key = entries[i]?.[0];
      if (key) sessionMeta.delete(key);
    }
  };

  const persistMetaNow = () => {
    persistTimer = undefined;
    const resolvedDir = resolve(dataDir);
    const tmpPath = join(
      resolvedDir,
      `${META_FILENAME}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
    );
    try {
      mkdirSync(resolvedDir, { recursive: true });
      const serializable: Record<string, AntigravitySessionHookMeta> = {};
      for (const [id, meta] of sessionMeta) {
        serializable[id] = meta;
      }
      writeFileSync(tmpPath, JSON.stringify(serializable), { mode: 0o600, encoding: 'utf8' });
      renameSync(tmpPath, metaPath);
    } catch {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Ignore temp file cleanup errors.
      }
      // Best-effort cache: unwritable dataDir must never fail hooks or server shutdown.
    }
  };

  const schedulePersist = () => {
    if (persistTimer) return;
    persistTimer = setTimeout(persistMetaNow, 500);
    persistTimer.unref();
  };

  const scheduleSync = (sessionId: string) => {
    if (!onHookSync || isShuttingDown()) return;
    const existing = pendingSyncTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      pendingSyncTimers.delete(sessionId);
      if (!isShuttingDown()) onHookSync(sessionId);
    }, SYNC_DEBOUNCE_MS);
    timer.unref();
    pendingSyncTimers.set(sessionId, timer);
  };

  const lookupCwd = (sessionId: string): string | undefined => sessionMeta.get(sessionId)?.cwd;

  const isAntigravitySessionActive = (sessionId: string): boolean => {
    const expiresAt = activeSessions.get(sessionId);
    if (expiresAt === undefined) return false;
    if (expiresAt <= Date.now()) {
      activeSessions.delete(sessionId);
      return false;
    }
    return true;
  };

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    readRequestBody: RequestBodyReader,
  ): Promise<boolean> => {
    if (path !== '/api/agents/antigravity/hook') return false;
    if (req.method !== 'POST') {
      json(res, 405, { error: 'Method not allowed' });
      return true;
    }
    if (isShuttingDown()) {
      json(res, 503, { error: 'Context Loom is stopping', retry: true });
      return true;
    }
    const rawBody = await readRequestBody(req, res, HOOK_BODY_LIMIT, 'Hook payload too large');
    if (!rawBody) return true;
    let body: Record<string, unknown>;
    try {
      body = object(JSON.parse(rawBody.toString('utf8')));
    } catch {
      json(res, 400, { error: 'Invalid JSON body' });
      return true;
    }
    const sessionId = trimString(body.conversationId, 512) ?? trimString(body.sessionId, 512);
    if (!sessionId) {
      json(res, 400, { error: 'Expected { conversationId }' });
      return true;
    }

    const workspacePaths = Array.isArray(body.workspacePaths)
      ? body.workspacePaths.map((p) => trimString(p, 1024)).filter((p): p is string => Boolean(p))
      : [];
    const cwd = trimString(body.cwd, 1024) ?? workspacePaths[0];
    const modelName = trimString(body.modelName, 256);
    const transcriptPath = trimString(body.transcriptPath, 2048);
    const hookEventName = trimString(body.hookEventName, 64) ?? '';

    const prev = sessionMeta.get(sessionId);
    const nextMeta: AntigravitySessionHookMeta = {
      ...(prev?.cwd ? { cwd: prev.cwd } : {}),
      ...(prev?.modelName ? { modelName: prev.modelName } : {}),
      ...(prev?.transcriptPath ? { transcriptPath: prev.transcriptPath } : {}),
      ...(cwd ? { cwd } : {}),
      ...(modelName ? { modelName } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
      updatedAtMs: Date.now(),
    };
    const metaChanged =
      prev?.cwd !== nextMeta.cwd ||
      prev?.modelName !== nextMeta.modelName ||
      prev?.transcriptPath !== nextMeta.transcriptPath;
    sessionMeta.set(sessionId, nextMeta);
    pruneMeta();
    if (metaChanged) schedulePersist();

    if (hookEventName === 'Stop') {
      activeSessions.delete(sessionId);
    } else {
      activeSessions.set(sessionId, Date.now() + ACTIVE_SESSION_TTL_MS);
    }

    scheduleSync(sessionId);
    json(res, 202, { ok: true, sessionId });
    return true;
  };

  const stop = () => {
    for (const timer of pendingSyncTimers.values()) clearTimeout(timer);
    pendingSyncTimers.clear();
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistMetaNow();
    }
  };

  return {
    handle,
    lookupCwd,
    isAntigravitySessionActive,
    stop,
  };
}
