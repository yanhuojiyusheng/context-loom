import { lstatSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { lockDataDirectory } from './data-directory-lock.ts';
import { assertNoPendingMigration } from './storage-migration-state.ts';

const backupPattern = /^loom\.sqlite\.(?:backup|rollback|pre-rollback)-[a-f0-9-]{36}$/;
const artifactPattern =
  /^loom\.sqlite\.(?:migrate|working)-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?:-(?:wal|shm|journal))?$/;

export function requireDataDirectory(dataDir: string): void {
  const root = resolve(dataDir);
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error(`Data directory does not exist: ${root}`);
    if (code === 'ENOTDIR') throw new Error(`Data directory is not a directory: ${root}`);
    throw error;
  }
  if (!stat.isDirectory()) throw new Error(`Data directory is not a directory: ${root}`);
}
export type BackupInfo = { name: string; bytes: number; modified: string };
export type SpaceReport = {
  bytes: {
    database: number;
    companions: number;
    backups: number;
    migrationArtifacts: number;
    logs: number;
    other: number;
  };
  total: number;
  backups: BackupInfo[];
  migrationArtifacts: BackupInfo[];
  skippedLinks: string[];
};

/** Filesystem metadata only: safe while serving, no SQLite scans or symlink traversal. */
export function storageReport(dataDir: string): SpaceReport {
  const result: SpaceReport = {
    bytes: { database: 0, companions: 0, backups: 0, migrationArtifacts: 0, logs: 0, other: 0 },
    total: 0,
    backups: [],
    migrationArtifacts: [],
    skippedLinks: [],
  };
  const root = resolve(dataDir);
  requireDataDirectory(root);
  const scan = (dir: string, prefix = '') => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (prefix === '') throw new Error(`Data directory does not exist: ${root}`);
      return;
    }
    for (const name of names) {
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
              : artifactPattern.test(relative)
                ? 'migrationArtifacts'
                : /^(?:service\.log|recording\.jsonl|startup\.jsonl)(?:\.1)?$/.test(relative)
                  ? 'logs'
                  : 'other';
      result.bytes[category] += stat.size;
      result.total += stat.size;
      if (category === 'backups' || category === 'migrationArtifacts')
        result[category].push({ name, bytes: stat.size, modified: stat.mtime.toISOString() });
    }
  };
  scan(root);
  result.backups.sort((a, b) => a.name.localeCompare(b.name));
  result.migrationArtifacts.sort((a, b) => a.name.localeCompare(b.name));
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
  return deleteStorageFile(dataDir, name, confirm, 'Backup');
}

export function deleteMigrationArtifact(
  dataDir: string,
  name: string,
  confirm = false,
): BackupInfo & { deleted: boolean } {
  if (!artifactPattern.test(name))
    throw new Error('Select one exact migration artifact basename from "loom storage report"');
  return deleteStorageFile(dataDir, name, confirm, 'Migration artifact');
}

function deleteStorageFile(dataDir: string, name: string, confirm: boolean, label: string) {
  const dir = resolve(dataDir);
  requireDataDirectory(dir);
  const release = lockDataDirectory(dir);
  try {
    const active = join(dir, 'loom.sqlite');
    assertNoPendingMigration(active);
    if (label === 'Migration artifact' && !lstatSync(active, { throwIfNoEntry: false })?.isFile())
      throw new Error(
        'Main database is missing or not a regular file; preserving migration artifacts',
      );
    const path = join(dir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) throw new Error(`${label} not found: ${name}`);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error(`${label} must be a regular file, refusing symbolic/hard links: ${name}`);
    const info = { name, bytes: stat.size, modified: stat.mtime.toISOString(), deleted: confirm };
    if (confirm) unlinkSync(path);
    return info;
  } finally {
    release();
  }
}
