import { detectHostEnvironment, type HostEnvironmentKind } from './wsl-bridge.ts';

export type SessionEnvironmentKind = 'windows' | 'wsl';
export type HomeSessionEnvFilter = '' | SessionEnvironmentKind;

export interface SessionEnvironmentInfo {
  env: SessionEnvironmentKind;
  distro?: string;
}

export interface SessionEnvironmentHost {
  kind: HostEnvironmentKind;
  distro?: string;
}

export interface SessionEnvironmentRowLike {
  cwd?: string | null;
  source?: Record<string, unknown>;
  agentSource?: { root?: string; path?: string };
  dshSource?: { root?: string; path?: string };
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/u;
const WSL_UNC_RE = /^\\\\wsl(?:\.localhost|\$)\\([^\\/]+)(?:\\|$)/iu;
const WSL_MNT_DRIVE_RE = /^\/mnt\/[a-z](?:\/|$)/iu;

let cachedHostEnv: SessionEnvironmentHost | undefined;

export function getCachedHostEnvironment(): SessionEnvironmentHost {
  if (!cachedHostEnv) {
    cachedHostEnv = detectHostEnvironment();
  }
  return cachedHostEnv;
}

export function isHomeSessionEnvFilter(value: unknown): value is HomeSessionEnvFilter {
  return value === '' || value === 'windows' || value === 'wsl';
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function classifyPath(
  pathValue: string,
  host: SessionEnvironmentHost,
  isSourceRoot: boolean,
): SessionEnvironmentInfo | undefined {
  const uncMatch = WSL_UNC_RE.exec(pathValue);
  if (uncMatch) {
    const distro = uncMatch[1]?.trim();
    return distro ? { env: 'wsl', distro } : { env: 'wsl' };
  }
  if (WINDOWS_DRIVE_RE.test(pathValue)) {
    return { env: 'windows' };
  }
  if (WSL_MNT_DRIVE_RE.test(pathValue)) {
    if (isSourceRoot || host.kind === 'wsl') {
      return { env: 'windows' };
    }
  }
  if (pathValue.startsWith('/') && host.kind === 'wsl') {
    return host.distro ? { env: 'wsl', distro: host.distro } : { env: 'wsl' };
  }
  return undefined;
}

/**
 * Infer whether a session belongs to Windows or WSL.
 *
 * Priority:
 * 1. Synced source root/path (reflects where the agent actually ran, so a WSL agent working on
 *    `/mnt/c/...` still classifies as WSL rather than Windows).
 * 2. Session `cwd` (classifies live-captured proxy sessions that have no synced local source).
 * 3. Current host environment fallback when running on Windows or inside WSL.
 *
 * On macOS / native non-WSL Linux without Windows/WSL paths, returns `undefined`.
 */
export function inferSessionEnvironment(
  row: SessionEnvironmentRowLike,
  host: SessionEnvironmentHost = getCachedHostEnvironment(),
): SessionEnvironmentInfo | undefined {
  const sourceCandidates = [
    nonEmptyString(row.agentSource?.root),
    nonEmptyString(row.dshSource?.root),
    nonEmptyString(row.source?.root),
    nonEmptyString(row.agentSource?.path),
    nonEmptyString(row.dshSource?.path),
    nonEmptyString(row.source?.path),
  ];
  for (const candidate of sourceCandidates) {
    if (!candidate) continue;
    const hit = classifyPath(candidate, host, true);
    if (hit) return hit;
  }

  const cwdCandidates = [nonEmptyString(row.cwd), nonEmptyString(row.source?.cwd)];
  for (const candidate of cwdCandidates) {
    if (!candidate) continue;
    const hit = classifyPath(candidate, host, false);
    if (hit) return hit;
  }

  if (host.kind === 'wsl') {
    return host.distro ? { env: 'wsl', distro: host.distro } : { env: 'wsl' };
  }
  if (host.kind === 'windows') {
    return { env: 'windows' };
  }
  return undefined;
}

export function annotateHomeRowEnvironment<
  T extends SessionEnvironmentRowLike & { env?: SessionEnvironmentKind; envDistro?: string },
>(row: T, host: SessionEnvironmentHost = getCachedHostEnvironment()): T {
  const info = inferSessionEnvironment(row, host);
  if (!info) return row;
  return {
    ...row,
    env: info.env,
    ...(info.distro ? { envDistro: info.distro } : {}),
  };
}
