import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isTransientStorageError } from './storage-errors.ts';

interface Launch {
  pid: number;
  logStart: number;
}

export function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

function sameProcess(pid: number, start: string | null): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  const current = processStart(pid);
  return !start || !current || start === current;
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
      if (sameProcess(Number(previous.pid), previous.process_start as string | null)) {
        db.exec('COMMIT');
        return { pid: Number(previous.pid), logStart: Number(previous.log_start) };
      }
      if (Date.now() - Number(previous.started_at) < 4000) {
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
