import assert from 'node:assert/strict';
import fs, {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { lockDataDirectory } from '../src/data-directory-lock.ts';
import { deleteBackup, deleteMigrationArtifact, storageReport } from '../src/storage-space.ts';

test('space report groups main database, companions, backups and other data without following links', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-space-'));
  try {
    writeFileSync(join(dir, 'loom.sqlite'), 'main');
    writeFileSync(join(dir, 'loom.sqlite-wal'), 'wal');
    const backup = 'loom.sqlite.backup-04d05449-8dab-4e83-9b70-6f5bf6b9ecb9';
    writeFileSync(join(dir, backup), 'backup');
    const artifact = 'loom.sqlite.migrate-04d05449-8dab-4e83-9b70-6f5bf6b9ecb9-wal';
    writeFileSync(join(dir, artifact), 'work');
    writeFileSync(join(dir, 'service.log'), 'log');
    writeFileSync(join(dir, 'startup.jsonl.1'), 'old');
    writeFileSync(join(dir, 'other.jsonl'), 'other');
    symlinkSync('/no-such-file', join(dir, 'ignored'));
    const result = storageReport(dir);
    assert.deepEqual(result.bytes, {
      database: 4,
      companions: 3,
      backups: 6,
      migrationArtifacts: 4,
      logs: 6,
      other: 5,
    });
    assert.equal(result.backups.length, 1);
    assert.deepEqual(
      result.migrationArtifacts.map(({ name }) => name),
      [artifact],
    );
    assert.equal(result.total, 28);
    assert.deepEqual(result.skippedLinks, ['ignored']);
    assert.throws(() => deleteMigrationArtifact(dir, backup, true), /artifact basename/);
    rmSync(join(dir, 'loom.sqlite'));
    assert.throws(
      () => deleteMigrationArtifact(dir, artifact, true),
      /preserving migration artifacts/,
    );
    assert.equal(existsSync(join(dir, artifact)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('space report rejects a regular file at the data directory path clearly', () => {
  const parent = mkdtempSync(join(tmpdir(), 'loom-space-file-'));
  const dir = join(parent, 'data');
  writeFileSync(dir, 'not a directory');
  try {
    assert.throws(
      () => storageReport(dir),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /not a directory/i);
        assert.ok(error.message.includes(dir));
        return true;
      },
    );
    assert.equal(existsSync(dir), true);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('space report fails clearly for a missing data directory without creating it', () => {
  const parent = mkdtempSync(join(tmpdir(), 'loom-space-missing-'));
  const dir = join(parent, 'absent');
  try {
    assert.throws(
      () => storageReport(dir),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /data directory does not exist/i);
        assert.ok(error.message.includes(dir));
        return true;
      },
    );
    assert.equal(existsSync(dir), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('space report skips a nested directory removed between lstat and scan', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-space-race-'));
  const nested = join(dir, 'nested');
  mkdirSync(nested);
  writeFileSync(join(nested, 'ignored.txt'), 'gone');
  const original = fs.readdirSync;
  try {
    fs.readdirSync = ((path: fs.PathLike) => {
      if (resolve(String(path)) === resolve(nested)) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${nested}'`), {
          code: 'ENOENT',
        });
      }
      return original(path);
    }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    const result = storageReport(dir);
    assert.equal(result.total, 0);
    assert.deepEqual(result.bytes, {
      database: 0,
      companions: 0,
      backups: 0,
      migrationArtifacts: 0,
      logs: 0,
      other: 0,
    });
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('backup deletion previews by default and only deletes the explicitly selected regular file offline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-space-delete-'));
  const name = 'loom.sqlite.backup-04d05449-8dab-4e83-9b70-6f5bf6b9ecb9';
  const file = join(dir, name);
  try {
    writeFileSync(file, 'backup');
    assert.equal(deleteBackup(dir, name).deleted, false);
    assert.equal(existsSync(file), true);
    assert.throws(() => deleteBackup(dir, '../loom.sqlite', true), /backup/i);
    assert.throws(() => deleteBackup(dir, 'loom.sqlite', true), /backup/i);
    const release = lockDataDirectory(dir);
    try {
      assert.throws(() => deleteBackup(dir, name, true), /already in use/);
    } finally {
      release();
    }
    assert.equal(deleteBackup(dir, name, true).deleted, true);
    assert.equal(existsSync(file), false);
    assert.throws(() => deleteBackup(dir, name, true), /Backup not found/i);
    writeFileSync(file, 'backup');
    linkSync(file, join(dir, 'hardlink'));
    assert.throws(() => deleteBackup(dir, name, true), /regular|links/i);
    assert.equal(existsSync(file), true);
    rmSync(join(dir, 'hardlink'));
    rmSync(file);
    symlinkSync('/no-such-file', file);
    assert.throws(() => deleteBackup(dir, name, true), /regular|symbolic/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
