import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Hold a process-scoped SQLite file lock until storage has shut down. */
export function lockDataDirectory(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, '.loom-lock.sqlite'));
  try {
    // Rollback journal mode provides an exclusive OS lock, released even on SIGKILL.
    db.exec('PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE');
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
  return () => db.close();
}

/**
 * Whether another process still holds the directory lock — for example a service whose port is
 * already closed but whose storage is still draining. A read-only probe cannot take the lock
 * from a waiting service; a missing lock file means nobody has ever held it.
 */
export function dataDirectoryLocked(dataDir: string): boolean {
  if (!existsSync(join(dataDir, '.loom-lock.sqlite'))) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(join(dataDir, '.loom-lock.sqlite'), { readOnly: true });
    db.exec('PRAGMA busy_timeout = 0');
    db.prepare('SELECT count(*) FROM sqlite_master').get();
    return false;
  } catch (error) {
    if (isLockedError(error)) return true;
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
