import { mkdirSync } from 'node:fs';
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
    if (error instanceof Error && /database is locked/i.test(error.message)) {
      throw new Error(`Data directory is already in use: ${dataDir}`, { cause: error });
    }
    throw error;
  }
  return () => db.close();
}
