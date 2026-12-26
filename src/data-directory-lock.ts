import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function openLockDatabase(lockPath: string, dataDir: string): DatabaseSync {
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
    return db;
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
}

/**
 * The lock file contains no user data, only SQLite lock state. If it is corrupt, preserve its
 * bytes next to it and reset it in place so every launcher still contends on the same inode.
 */
function resetCorruptLock(lockPath: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(lockPath, 'r+');
    const content = readFileSync(fd);
    if (content.length > 0) {
      try {
        writeFileSync(`${lockPath}.corrupt-${Date.now()}-${process.pid}`, content, {
          flag: 'wx',
          mode: 0o600,
        });
      } catch {
        /* best-effort preservation; the lock file is not user data */
      }
    }
    ftruncateSync(fd, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Serialize corrupt-lock recovery across concurrent startups so one cannot truncate another's live lock. */
function withCorruptResetGuard<T>(dataDir: string, fn: () => T): T {
  const guardPath = join(dataDir, '.loom-lock-reset.sqlite');
  const openGuard = (): DatabaseSync => {
    const guard = new DatabaseSync(guardPath);
    if (process.platform !== 'win32') {
      try {
        chmodSync(guardPath, 0o600);
      } catch {
        /* best-effort permission tightening */
      }
    }
    try {
      guard.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE');
      return guard;
    } catch (error) {
      guard.close();
      throw error;
    }
  };
  let guard: DatabaseSync;
  try {
    guard = openGuard();
  } catch (error) {
    if (!isCorruptDatabaseError(error)) throw error;
    try {
      unlinkSync(guardPath);
    } catch {
      /* best-effort reset of auxiliary guard file */
    }
    guard = openGuard();
  }
  try {
    return fn();
  } finally {
    try {
      if (guard.isTransaction) guard.exec('ROLLBACK');
    } catch {
      /* close releases the lock regardless */
    }
    guard.close();
  }
}

/** Hold a process-scoped SQLite file lock until storage has shut down. */
export function lockDataDirectory(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = join(dataDir, '.loom-lock.sqlite');
  let db: DatabaseSync;
  try {
    db = openLockDatabase(lockPath, dataDir);
  } catch (error) {
    if (!isCorruptDatabaseError(error)) throw error;
    db = withCorruptResetGuard(dataDir, () => {
      // Re-check under the reset guard: a sibling startup may have already recovered and locked it.
      try {
        return openLockDatabase(lockPath, dataDir);
      } catch (retryError) {
        if (!isCorruptDatabaseError(retryError)) throw retryError;
        resetCorruptLock(lockPath);
        return openLockDatabase(lockPath, dataDir);
      }
    });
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
    if (isMissingDatabaseError(error) || isCorruptDatabaseError(error)) return false;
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

function isCorruptDatabaseError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | undefined)?.errcode;
  if (typeof errcode === 'number' && [11, 26].includes(errcode & 0xff)) return true;
  return /file is not a database|database disk image is malformed|malformed database schema/i.test(
    error instanceof Error ? error.message : String(error),
  );
}
