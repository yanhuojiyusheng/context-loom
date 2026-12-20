import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isTransientStorageError } from './storage-errors.ts';

interface Launch {
  pid: number;
  logStart: number;
}

const deadLinuxProcessStates = new Set(['Z', 'X', 'x']);

/**
 * Parse `/proc/<pid>/stat` per Linux `proc_pid_stat(5)`. Skipping past the last `)` handles
 * process names (`comm`) containing spaces, newlines or parentheses.
 */
export function parseLinuxProcStat(stat: string): { state: string; start: string } | undefined {
  const end = stat.lastIndexOf(')');
  if (end === -1) return undefined;
  const fields = stat
    .slice(end + 1)
    .trim()
    .split(/\s+/);
  const state = fields[0];
  const start = fields[19];
  if (!state || !start) return undefined;
  return { state, start };
}

function readLinuxProcStat(
  pid: number,
): { kind: 'ok'; state: string; start: string } | { kind: 'gone' } | { kind: 'unknown' } {
  if (process.platform !== 'linux') return { kind: 'unknown' };
  try {
    const parsed = parseLinuxProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    return parsed ? { kind: 'ok', ...parsed } : { kind: 'unknown' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ENOENT' || code === 'ESRCH' ? { kind: 'gone' } : { kind: 'unknown' };
  }
}

export function processStart(pid: number): string | undefined {
  const info = readLinuxProcStat(pid);
  if (info.kind !== 'ok' || deadLinuxProcessStates.has(info.state)) return undefined;
  return info.start;
}

/**
 * Check whether `pid` is still a live process (and, when `start` is given on Linux, matches that
 * process's original start time). On Linux, `kill(pid, 0)` still succeeds on zombie (`Z`) and
 * dead (`X`) entries waiting on a non-reaping PID 1 even though they have exited and released all
 * sockets and file locks; `/proc/<pid>/stat` disambiguates those terminated states while falling
 * back conservatively to alive if `/proc` cannot be read (e.g. `EACCES` under `hidepid`).
 */
export function sameAliveProcess(pid: number, start?: string | null): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM means a process exists under another user.
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EPERM') return false;
  }
  const info = readLinuxProcStat(pid);
  if (info.kind === 'gone') return false;
  if (info.kind === 'ok') {
    if (deadLinuxProcessStates.has(info.state)) return false;
    return !start || info.start === start;
  }
  return true;
}

export function processAlive(pid: number): boolean {
  return sameAliveProcess(pid);
}

/** Return the recorded managed identity only while that Linux process still exists. */
export function managedServiceProcess(
  dataDir: string,
  baseUrl: string,
): { pid: number; start: string } | undefined {
  if (process.platform !== 'linux') return;
  try {
    using db = new DatabaseSync(join(dataDir, '.service-start.sqlite'), { readOnly: true });
    const row = db.prepare('SELECT pid, process_start FROM starts WHERE base_url = ?').get(baseUrl);
    if (!row) return;
    const { pid, process_start: start } = row;
    if (typeof pid === 'number' && typeof start === 'string' && processStart(pid) === start)
      return { pid, start };
  } catch {
    // An unavailable launch record cannot authorize a signal.
  }
}

/** An intentional, confirmed stop must not retain a failed-start cooldown for that child. */
export function releaseServiceStart(dataDir: string, baseUrl: string, pid: number): void {
  const path = join(dataDir, '.service-start.sqlite');
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 200');
    db.prepare('UPDATE starts SET started_at = 0 WHERE base_url = ? AND pid = ?').run(baseUrl, pid);
  } finally {
    db.close();
  }
}

/** Short process-shared critical section; the recorded child also protects slow pre-bind startup. */
export async function coordinateServiceStart(
  dataDir: string,
  baseUrl: string,
  launch: () => Promise<Launch>,
): Promise<Launch | undefined> {
  const db = new DatabaseSync(join(dataDir, '.service-start.sqlite'));
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS starts (
        base_url TEXT PRIMARY KEY, pid INTEGER NOT NULL, process_start TEXT,
        started_at INTEGER NOT NULL, log_start INTEGER NOT NULL
      );
      BEGIN EXCLUSIVE;
    `);
    const previous = db.prepare('SELECT * FROM starts WHERE base_url = ?').get(baseUrl);
    if (previous) {
      if (sameAliveProcess(Number(previous.pid), previous.process_start as string | null)) {
        db.exec('COMMIT');
        return { pid: Number(previous.pid), logStart: Number(previous.log_start) };
      }
      const age = Date.now() - Number(previous.started_at);
      if (age >= 0 && age < 4000) {
        // Previous starter already exited during cooldown: yield without returning a dead PID
        // so the caller retries cleanly instead of misreporting a `child_exited` failure.
        db.exec('COMMIT');
        return undefined;
      }
    }
    const child = await launch();
    db.prepare('INSERT OR REPLACE INTO starts VALUES (?, ?, ?, ?, ?)').run(
      baseUrl,
      child.pid,
      processStart(child.pid) ?? null,
      Date.now(),
      child.logStart,
    );
    db.exec('COMMIT');
    return child;
  } catch (error) {
    // Another launcher owns the short transaction; the caller probes again instead of blocking SQLite.
    if (isTransientStorageError(error)) return undefined;
    throw error;
  } finally {
    db.close();
  }
}
