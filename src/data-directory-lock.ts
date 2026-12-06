import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Hold a process-scoped SQLite file lock until storage has shut down. */
export function lockDataDirectory(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = join(dataDir, '.loom-lock.sqlite');
  const db = new DatabaseSync(lockPath);
  if (process.platform !== 'win32') {
    try {
      chmodSync(lockPath, 0o600);
    } catch {
      /* best-effort permission tightening */
    }
  }
  try {
    // Rollback journal mode provides an exclusive OS lock, released even on SIGKILL.
    db.exec('PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE');
  } catch (error) {
    db.close();
    if (isLockedError(error)) {
      // A stable code lets startup diagnostics say "still locked" instead of guessing from text.
      throw Object.assign(
        new Error(`Data directory is already in use: ${dataDir}`, { cause: error }),
        {
          code: 'LOOM_DIRECTORY_LOCKED',
        },
      );
    }
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch {
      /* close releases the lock regardless */
    }
    db.close();
  };
}

/**
 * Whether another process still holds the directory lock — for example a service whose port is
 * already closed but whose storage is still draining. A read-only probe cannot take the lock
 * from a waiting service; a missing lock file means nobody has ever held it.
 */
export function dataDirectoryLocked(dataDir: string): boolean {
  const lockPath = join(dataDir, '.loom-lock.sqlite');
  if (!existsSync(lockPath)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(lockPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 0');
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    return false;
  } catch (error) {
    if (isLockedError(error)) return true;
    if (isMissingDatabaseError(error)) return false;
    throw error;
  } finally {
    db?.close();
  }
}

function isLockedError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | undefined)?.errcode;
  return typeof errcode === 'number'
    ? [5, 6].includes(errcode & 0xff)
    : /database is locked|database table is locked/i.test(
        error instanceof Error ? error.message : String(error),
      );
}

function isMissingDatabaseError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | undefined)?.errcode;
  return typeof errcode === 'number'
    ? (errcode & 0xff) === 14
    : /unable to open database file/i.test(error instanceof Error ? error.message : String(error));
}
