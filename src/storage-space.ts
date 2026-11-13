import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { lockDataDirectory } from './data-directory-lock.ts';
import { assertNoPendingMigration } from './storage-migration-state.ts';

const backupPattern = /^loom\.sqlite\.(?:backup|rollback|pre-rollback)-[a-f0-9-]{36}$/;
export type BackupInfo = { name: string; bytes: number; modified: string };
export type SpaceReport = {
  bytes: { database: number; companions: number; backups: number; other: number };
  total: number;
  backups: BackupInfo[];
  skippedLinks: string[];
};

/** Filesystem metadata only: safe while serving, no SQLite scans or symlink traversal. */
export function storageReport(dataDir: string): SpaceReport {
  const result: SpaceReport = {
    bytes: { database: 0, companions: 0, backups: 0, other: 0 },
    total: 0,
    backups: [],
    skippedLinks: [],
  };
  const scan = (dir: string, prefix = '') => {
    for (const name of readdirSync(dir)) {
      const relative = prefix + name;
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(join(dir, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (stat.isSymbolicLink()) {
        result.skippedLinks.push(relative);
        continue;
      }
      if (stat.isDirectory()) {
        scan(join(dir, name), `${relative}/`);
        continue;
      }
      if (!stat.isFile()) continue;
      const category =
        relative === 'loom.sqlite'
          ? 'database'
          : /^loom\.sqlite-(?:wal|shm|journal)$/.test(relative)
            ? 'companions'
            : backupPattern.test(relative)
              ? 'backups'
              : 'other';
      result.bytes[category] += stat.size;
      result.total += stat.size;
      if (category === 'backups')
        result.backups.push({ name, bytes: stat.size, modified: stat.mtime.toISOString() });
    }
  };
  scan(resolve(dataDir));
  result.backups.sort((a, b) => a.name.localeCompare(b.name));
  result.skippedLinks.sort();
  return result;
}

export function deleteBackup(
  dataDir: string,
  name: string,
  confirm = false,
): BackupInfo & { deleted: boolean } {
  if (!backupPattern.test(name))
    throw new Error('Select one exact backup basename from "loom storage backups"');
  const dir = resolve(dataDir);
  const release = lockDataDirectory(dir);
  try {
    assertNoPendingMigration(join(dir, 'loom.sqlite'));
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
      throw new Error(`Backup must be a regular file, refusing symbolic/hard links: ${name}`);
    const info = { name, bytes: stat.size, modified: stat.mtime.toISOString(), deleted: confirm };
    if (confirm) unlinkSync(path);
    return info;
  } finally {
    release();
  }
}
