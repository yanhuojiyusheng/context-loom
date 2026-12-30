import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Storage } from '../src/storage.ts';
import { migrateStorage, rollbackMigration } from '../src/storage-migration.ts';
import { createLegacyDatabase } from './legacy-schema.ts';
import { schema10Ddl } from './storage-migration-fixture.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
function cliCommand(dir: string, args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, LOOM_DATA_DIR: dir, LOOM_URL: 'http://127.0.0.1:1' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { ...result, text: result.stdout + result.stderr };
}
function command(dir: string, args: string[]) {
  return cliCommand(dir, ['storage', ...args]);
}

test('storage CLI reports a missing data directory clearly without creating it', () => {
  const parent = mkdtempSync(join(tmpdir(), 'loom-storage-cli-missing-'));
  const dir = join(parent, 'absent');
  try {
    for (const action of ['report', 'backups', 'migrate', 'rollback']) {
      const result = command(dir, [action]);
      assert.notEqual(result.status, 0, `${action}: ${result.text}`);
      assert.match(result.text, /data directory does not exist/i, result.text);
      assert.ok(result.text.includes(dir), result.text);
      assert.doesNotMatch(result.text, /scandir/i);
      if (action === 'migrate' || action === 'rollback')
        assert.doesNotMatch(result.text, /Pass --confirm to apply/i);
    }
    assert.equal(existsSync(dir), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('storage CLI previews migration and backup deletion, then applies only explicit confirmation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-cli-'));
  const path = join(dir, 'loom.sqlite');
  const db = new DatabaseSync(path);
  db.exec(schema10Ddl);
  db.close();
  try {
    const old = readFileSync(path);
    const report = command(dir, ['report']);
    assert.equal(report.status, 0, report.text);
    assert.equal(JSON.parse(report.stdout).bytes.database, old.length);
    const preview = command(dir, ['migrate']);
    assert.equal(preview.status, 0, preview.text);
    assert.match(preview.stdout, /confirm/i);
    assert.deepEqual(readFileSync(path), old);
    const migrated = command(dir, ['migrate', '--confirm']);
    assert.equal(migrated.status, 0, migrated.text);
    assert.match(migrated.stdout, /verified|integrity/i);
    const backups = JSON.parse(command(dir, ['backups']).stdout) as { name: string }[];
    assert.equal(backups.length, 1);
    const deletion = command(dir, ['delete-backup', backups[0]?.name ?? 'missing']);
    assert.equal(deletion.status, 0, deletion.text);
    assert.equal(JSON.parse(deletion.stdout).deleted, false);
    const restored = command(dir, ['rollback', '--confirm']);
    assert.equal(restored.status, 0, restored.text);
    assert.deepEqual(readFileSync(path), old);
    assert.equal(command(dir, ['recover']).status, 0);
    assert.notEqual(command(dir, ['delete-backup', 'loom.sqlite', '--confirm']).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage CLI reports a missing record database on empty directories without suggesting confirmation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-cli-empty-'));
  const database = join(dir, 'loom.sqlite');
  try {
    for (const args of [
      ['migrate'],
      ['rollback'],
      ['migrate', '--confirm'],
      ['rollback', '--confirm'],
    ]) {
      const result = command(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(result.text, /No record database at/i, result.text);
      assert.ok(result.text.includes(database), result.text);
      assert.doesNotMatch(result.text, /Pass --confirm|ENOENT|EEXIST/i, result.text);
    }
    assert.deepEqual(readdirSync(dir), []);
    const recovered = command(dir, ['recover']);
    assert.equal(recovered.status, 0, recovered.text);
    assert.match(recovered.text, /recovery complete/i, recovered.text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage CLI rejects a regular file at the data directory path without raw filesystem errors', () => {
  const parent = mkdtempSync(join(tmpdir(), 'loom-storage-cli-file-'));
  const dir = join(parent, 'data');
  const backup = 'loom.sqlite.backup-04d05449-8dab-4e83-9b70-6f5bf6b9ecb9';
  const artifact = 'loom.sqlite.migrate-04d05449-8dab-4e83-9b70-6f5bf6b9ecb9-wal';
  writeFileSync(dir, 'not a directory');
  try {
    for (const args of [
      ['report'],
      ['backups'],
      ['migrate'],
      ['rollback'],
      ['migrate', '--confirm'],
      ['rollback', '--confirm'],
      ['recover'],
      ['delete-backup', backup],
      ['delete-backup', backup, '--confirm'],
      ['delete-artifact', artifact],
      ['delete-artifact', artifact, '--confirm'],
    ]) {
      const result = command(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(result.text, /not a directory/i, result.text);
      assert.ok(result.text.includes(dir), result.text);
      assert.doesNotMatch(result.text, /EEXIST|ENOTDIR/i, result.text);
    }
    assert.equal(readFileSync(dir, 'utf8'), 'not a directory');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('storage CLI reports missing deletion targets without raw ENOENT', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-cli-delete-missing-'));
  const backup = 'loom.sqlite.backup-04d05449-8dab-4e83-9b70-6f5bf6b9ecb9';
  const artifact = 'loom.sqlite.migrate-04d05449-8dab-4e83-9b70-6f5bf6b9ecb9-wal';
  writeFileSync(join(dir, 'loom.sqlite'), 'main');
  try {
    for (const [args, label] of [
      [['delete-backup', backup], 'Backup'],
      [['delete-backup', backup, '--confirm'], 'Backup'],
      [['delete-artifact', artifact], 'Migration artifact'],
      [['delete-artifact', artifact, '--confirm'], 'Migration artifact'],
    ] as const) {
      const result = command(dir, [...args]);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(result.text, new RegExp(`${label} not found`, 'i'), result.text);
      assert.ok(result.text.includes(args[1]), result.text);
      assert.doesNotMatch(result.text, /ENOENT/i, result.text);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage CLI reports an interrupted migration before missing database checks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-cli-pending-'));
  writeFileSync(join(dir, '.loom-migration.json'), '{}');
  try {
    for (const args of [
      ['migrate'],
      ['rollback'],
      ['migrate', '--confirm'],
      ['rollback', '--confirm'],
    ]) {
      const result = command(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(result.text, /Incomplete storage migration.*storage recover/i, result.text);
      assert.doesNotMatch(result.text, /No record database/i, result.text);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('offline storage commands report an interrupted missing-database switch before opening or creating files', () => {
  for (const operation of ['migrate', 'rollback'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `loom-storage-cli-interrupted-${operation}-`));
    try {
      const database = join(dir, 'loom.sqlite');
      const db = new DatabaseSync(database);
      db.exec(schema10Ddl);
      db.close();
      if (operation === 'rollback') migrateStorage(dir);
      const interrupt = operation === 'migrate' ? migrateStorage : rollbackMigration;
      assert.throws(
        () =>
          interrupt(dir, {
            onProgress: (phase) => {
              if (phase === 'old-renamed') throw new Error(`interrupted ${operation}`);
            },
          }),
        new RegExp(`interrupted ${operation}`),
      );
      assert.equal(existsSync(database), false);
      assert.equal(existsSync(join(dir, '.loom-migration.json')), true);
      const output = join(dir, 'backup-output.sqlite');
      const snapshot = () =>
        readdirSync(dir)
          .sort()
          .map((name) => [name, readFileSync(join(dir, name))] as const);
      const before = snapshot();
      for (const [label, args] of [
        ['loom compact', ['compact']],
        ['storage compact --confirm', ['storage', 'compact', '--confirm']],
        ['prune --confirm', ['prune', '--keep', '0', '--confirm']],
        ['backup', ['backup', output]],
      ] as const) {
        const result = cliCommand(dir, [...args]);
        assert.notEqual(result.status, 0, `${operation} ${label}: ${result.text}`);
        assert.match(
          result.text,
          /Incomplete storage migration.*storage recover/i,
          `${operation} ${label}: ${result.text}`,
        );
        assert.doesNotMatch(
          result.text,
          /No record database/i,
          `${operation} ${label}: ${result.text}`,
        );
        assert.deepEqual(snapshot(), before, `${operation} ${label} must not change the directory`);
        assert.equal(existsSync(output), false, `${operation} ${label} must not create a backup`);
        assert.equal(existsSync(database), false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('storage CLI compact rejects a pending migration marker without modifying the database and preserves recovery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-cli-compact-pending-'));
  const path = join(dir, 'loom.sqlite');
  const marker = join(dir, '.loom-migration.json');
  const db = new DatabaseSync(path);
  db.exec(schema10Ddl);
  db.close();
  try {
    migrateStorage(dir);
    assert.throws(
      () =>
        rollbackMigration(dir, {
          onProgress: (phase) => {
            if (phase === 'prepared') throw new Error('interrupted rollback');
          },
        }),
      /interrupted rollback/,
    );
    assert.equal(existsSync(marker), true);
    const before = readFileSync(path);
    for (const args of [
      ['storage', 'compact'],
      ['storage', 'compact', '--confirm'],
      ['compact'],
      ['compact', '--confirm'],
    ]) {
      const result = cliCommand(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(result.text, /Incomplete storage migration.*storage recover/i, result.text);
      assert.deepEqual(
        readFileSync(path),
        before,
        `${args.join(' ')} must not modify the database`,
      );
      assert.equal(existsSync(marker), true);
    }
    const recovered = command(dir, ['recover']);
    assert.equal(recovered.status, 0, recovered.text);
    assert.match(recovered.text, /recovery complete/i, recovered.text);
    assert.equal(existsSync(marker), false);
    const recoveredDb = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(
        Number(recoveredDb.prepare('PRAGMA user_version').get()?.user_version),
        10,
        'recovery must complete the interrupted rollback',
      );
    } finally {
      recoveredDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage CLI compact rejects legacy and unsupported schema versions without opening or modifying the database', () => {
  for (const version of [10, 11, 999] as const) {
    const dir = mkdtempSync(join(tmpdir(), `loom-storage-cli-compact-schema-${version}-`));
    const path = join(dir, 'loom.sqlite');
    try {
      if (version === 10) {
        const db = new DatabaseSync(path);
        db.exec(schema10Ddl);
        db.close();
      } else {
        const storage = new Storage(path);
        storage.close();
        const db = new DatabaseSync(path);
        db.exec(`PRAGMA user_version = ${version}`);
        db.close();
      }
      const before = readFileSync(path);
      const expected =
        version > 12
          ? new RegExp(`Unsupported database version ${version}`)
          : /explicit offline migration.*version 12/i;
      for (const args of [
        ['storage', 'compact'],
        ['storage', 'compact', '--confirm'],
        ['compact'],
        ['compact', '--confirm'],
      ]) {
        const result = cliCommand(dir, args);
        assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
        assert.match(result.text, expected, result.text);
        assert.doesNotMatch(result.text, /no such table/i, result.text);
        assert.deepEqual(
          readFileSync(path),
          before,
          `${args.join(' ')} must not modify the database`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('storage CLI migrate preview rejects current and unsupported schema versions without changing files', () => {
  for (const version of [12, 999] as const) {
    const dir = mkdtempSync(join(tmpdir(), `loom-storage-cli-migrate-schema-${version}-`));
    const path = join(dir, 'loom.sqlite');
    try {
      const storage = new Storage(path);
      storage.close();
      if (version !== 12) {
        const db = new DatabaseSync(path);
        db.exec(`PRAGMA user_version = ${version}`);
        db.close();
      }
      const before = readFileSync(path);
      const entries = readdirSync(dir).sort();
      const result = command(dir, ['migrate']);
      assert.notEqual(result.status, 0, `${version}: ${result.text}`);
      assert.doesNotMatch(result.text, /Pass --confirm to apply/i, result.text);
      if (version === 12) {
        assert.match(result.text, /up to date|no migration needed|already.*latest/i, result.text);
      } else {
        assert.match(
          result.text,
          new RegExp(`Unsupported database version ${version}`),
          result.text,
        );
        assert.doesNotMatch(result.text, /needs no supported migration/i, result.text);
      }
      assert.deepEqual(readFileSync(path), before, `${version}: database must not be modified`);
      assert.deepEqual(readdirSync(dir).sort(), entries, `${version}: no files may be added`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('storage CLI rejects an empty version 0 schema consistently without migration guidance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-cli-empty-schema-'));
  const path = join(dir, 'loom.sqlite');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE scratch(value TEXT); DROP TABLE scratch;');
  db.close();
  try {
    assert.equal(statSync(path).size, 8192);
    const before = readFileSync(path);
    for (const args of [
      ['storage', 'compact'],
      ['storage', 'compact', '--confirm'],
      ['compact'],
      ['compact', '--confirm'],
      ['storage', 'migrate'],
      ['storage', 'migrate', '--confirm'],
    ]) {
      const result = cliCommand(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.doesNotMatch(result.text, /Pass --confirm to apply/i, result.text);
      assert.doesNotMatch(
        result.text,
        /explicit offline migration|migrate the database offline/i,
        result.text,
      );
      assert.match(result.text, /empty or corrupt|not a supported legacy/i, result.text);
      assert.deepEqual(
        readFileSync(path),
        before,
        `${args.join(' ')} must not modify the database`,
      );
      assert.deepEqual(
        readdirSync(dir).filter((name) => name !== '.loom-lock.sqlite'),
        ['loom.sqlite'],
        `${args.join(' ')} must not add files`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prune and backup reject empty databases and empty version 0 schemas without modifying them', () => {
  for (const kind of ['zero-byte', 'empty-version-0'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `loom-storage-cli-empty-${kind}-`));
    const database = join(dir, 'loom.sqlite');
    const output = join(dir, 'backup.sqlite');
    try {
      if (kind === 'zero-byte') {
        writeFileSync(database, '');
      } else {
        const db = new DatabaseSync(database);
        db.exec('CREATE TABLE scratch(a); DROP TABLE scratch;');
        db.close();
        assert.equal(statSync(database).size, 8192);
      }
      const before = readFileSync(database);
      for (const args of [
        ['prune', '--keep', '2'],
        ['prune', '--keep', '2', '--confirm'],
        ['backup', output],
      ]) {
        const result = cliCommand(dir, args);
        assert.notEqual(result.status, 0, `${kind} ${args.join(' ')}: ${result.text}`);
        assert.match(result.text, /Record database is empty or corrupt/i, result.text);
        assert.doesNotMatch(
          result.text,
          /Pass --confirm|explicit offline migration|migrate the database offline/i,
          result.text,
        );
        assert.deepEqual(
          readFileSync(database),
          before,
          `${kind} ${args.join(' ')} must not modify the database`,
        );
        assert.equal(
          existsSync(output),
          false,
          `${kind} ${args.join(' ')} must not create a backup`,
        );
        assert.deepEqual(
          readdirSync(dir).filter((name) => name !== '.loom-lock.sqlite'),
          ['loom.sqlite'],
          `${kind} ${args.join(' ')} must not add files`,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('prune and backup leave a genuine legacy version 0 database untouched', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-cli-legacy-v0-offline-'));
  const database = join(dir, 'loom.sqlite');
  const output = join(dir, 'backup.sqlite');
  const db = new DatabaseSync(database);
  createLegacyDatabase(db);
  db.close();
  try {
    const before = readFileSync(database);
    for (const args of [
      ['prune', '--keep', '2'],
      ['prune', '--keep', '2', '--confirm'],
      ['backup', output],
    ]) {
      const result = cliCommand(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(
        result.text,
        /explicit offline migration|migrate the database offline/i,
        result.text,
      );
      assert.doesNotMatch(result.text, /empty or corrupt/i, result.text);
      assert.deepEqual(
        readFileSync(database),
        before,
        `${args.join(' ')} must not modify the database`,
      );
      assert.equal(existsSync(output), false, `${args.join(' ')} must not create a backup`);
      assert.deepEqual(
        readdirSync(dir).filter((name) => name !== '.loom-lock.sqlite'),
        ['loom.sqlite'],
        `${args.join(' ')} must not add files`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prune and backup keep a normal WAL database readable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-cli-wal-'));
  const database = join(dir, 'loom.sqlite');
  const output = join(dir, 'backup.sqlite');
  new Storage(database).close();
  const writer = new DatabaseSync(database);
  writer.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  writer
    .prepare("INSERT INTO loom_settings (key, value, updated_at) VALUES ('wal-check', '1', 'now')")
    .run();
  try {
    assert.equal(existsSync(`${database}-wal`), true);
    const preview = cliCommand(dir, ['prune', '--keep', '2']);
    assert.equal(preview.status, 0, preview.text);
    assert.match(preview.stdout, /would delete 0 record/i);
    const confirm = cliCommand(dir, ['prune', '--keep', '2', '--confirm']);
    assert.equal(confirm.status, 0, confirm.text);
    const backup = cliCommand(dir, ['backup', output]);
    assert.equal(backup.status, 0, backup.text);
    const copy = new DatabaseSync(output, { readOnly: true });
    try {
      const row = copy.prepare("SELECT value FROM loom_settings WHERE key = 'wal-check'").get() as
        | { value?: string }
        | undefined;
      assert.equal(row?.value, '1');
    } finally {
      copy.close();
    }
  } finally {
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage CLI still migrates a genuine legacy version 0 EAV database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-cli-legacy-v0-'));
  const path = join(dir, 'loom.sqlite');
  const db = new DatabaseSync(path);
  createLegacyDatabase(db);
  db.close();
  try {
    const preview = command(dir, ['migrate']);
    assert.equal(preview.status, 0, preview.text);
    assert.match(preview.stdout, /Pass --confirm to apply/i, preview.text);
    const migrated = command(dir, ['migrate', '--confirm']);
    assert.equal(migrated.status, 0, migrated.text);
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(Number(check.prepare('PRAGMA user_version').get()?.user_version), 12);
    } finally {
      check.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage CLI rollback preview and confirm reject missing or damaged receipts clearly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-storage-cli-rollback-'));
  const database = join(dir, 'loom.sqlite');
  const receiptPath = join(dir, '.loom-migration-last.json');
  const id = '04d05449-8dab-4e83-9b70-6f5bf6b9ecb9';
  const backupName = `loom.sqlite.rollback-${id}`;
  const backupPath = join(dir, backupName);
  const identity = { dev: 1, ino: 1, size: 0, hash: 'a'.repeat(64) };
  const receipt = {
    format: 1,
    operation: 'migrate',
    active: 'loom.sqlite',
    backup: backupName,
    candidate: `loom.sqlite.migrate-${id}`,
    old: identity,
    next: identity,
    contentHash: 'a'.repeat(64),
  };
  const db = new DatabaseSync(database);
  db.exec(schema10Ddl);
  db.close();
  try {
    for (const args of [['rollback'], ['rollback', '--confirm']]) {
      const result = command(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(result.text, /No migration receipt/i, result.text);
      assert.ok(result.text.includes(receiptPath), result.text);
      assert.doesNotMatch(result.text, /ENOENT|Pass --confirm/i, result.text);
    }
    writeFileSync(receiptPath, '{damaged');
    for (const args of [['rollback'], ['rollback', '--confirm']]) {
      const result = command(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(result.text, /Invalid migration marker/i, result.text);
      assert.doesNotMatch(result.text, /ENOENT|Pass --confirm|Unexpected token/i, result.text);
    }
    writeFileSync(receiptPath, JSON.stringify(receipt));
    for (const args of [['rollback'], ['rollback', '--confirm']]) {
      const result = command(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(result.text, /Rollback backup is missing/i, result.text);
      assert.ok(result.text.includes(backupPath), result.text);
      assert.doesNotMatch(result.text, /ENOENT|Pass --confirm/i, result.text);
    }
    mkdirSync(backupPath);
    for (const args of [['rollback'], ['rollback', '--confirm']]) {
      const result = command(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(result.text, /regular file/i, result.text);
      assert.doesNotMatch(result.text, /ENOENT|Pass --confirm/i, result.text);
    }
    rmSync(backupPath, { recursive: true, force: true });
    const recovered = command(dir, ['recover']);
    assert.equal(recovered.status, 0, recovered.text);
    assert.match(recovered.text, /recovery complete/i, recovered.text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('storage CLI confirms, recovers, and deletes only after checking the data directory exists', () => {
  const parent = mkdtempSync(join(tmpdir(), 'loom-storage-cli-missing-'));
  const dir = join(parent, 'absent');
  const backup = 'loom.sqlite.backup-04d05449-8dab-4e83-9b70-6f5bf6b9ecb9';
  const artifact = 'loom.sqlite.migrate-04d05449-8dab-4e83-9b70-6f5bf6b9ecb9-wal';
  try {
    for (const args of [
      ['migrate', '--confirm'],
      ['rollback', '--confirm'],
      ['recover'],
      ['delete-backup', backup],
      ['delete-backup', backup, '--confirm'],
      ['delete-artifact', artifact],
      ['delete-artifact', artifact, '--confirm'],
    ]) {
      const result = command(dir, args);
      assert.notEqual(result.status, 0, `${args.join(' ')}: ${result.text}`);
      assert.match(result.text, /data directory does not exist/i, result.text);
      assert.ok(result.text.includes(dir), result.text);
      assert.doesNotMatch(result.text, /ENOENT|scandir/i, result.text);
      assert.equal(existsSync(dir), false, `${args.join(' ')} must not create the data directory`);
    }
    const invalidName = command(dir, ['delete-backup', 'loom.sqlite']);
    assert.match(invalidName.text, /backup/i, invalidName.text);
    assert.doesNotMatch(invalidName.text, /data directory does not exist/i, invalidName.text);
    const invalidRecover = command(dir, ['recover', '--confirm']);
    assert.match(invalidRecover.text, /Usage: loom storage recover/i, invalidRecover.text);
    assert.equal(existsSync(dir), false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('loom backup rejects an empty record database without modifying it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-backup-empty-'));
  const source = join(dir, 'loom.sqlite');
  const output = join(dir, 'backup.sqlite');
  try {
    writeFileSync(source, '');
    const before = readFileSync(source);
    const result = cliCommand(dir, ['backup', output]);
    assert.notEqual(result.status, 0, result.text);
    assert.match(result.text, /Record database is empty or corrupt/i, result.text);
    assert.equal(existsSync(output), false, 'backup target must not be created');
    assert.deepEqual(readFileSync(source), before, 'source database must remain unchanged');
    assert.equal(readFileSync(source).length, 0);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith('.tmp')),
      [],
      'no temporary backup files may remain',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loom backup reports missing parent and dangling symlink targets without raw errors or temporary files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-backup-target-'));
  const dataDir = join(dir, 'data');
  const outputDir = join(dir, 'out');
  const source = join(dataDir, 'loom.sqlite');
  const missingParent = join(outputDir, 'missing', 'x.sqlite');
  const dangling = join(outputDir, 'dangling.sqlite');
  const absentTarget = join(outputDir, 'absent-target.sqlite');
  try {
    mkdirSync(dataDir);
    mkdirSync(outputDir);
    new Storage(source).close();
    symlinkSync(absentTarget, dangling);

    const missing = cliCommand(dataDir, ['backup', missingParent]);
    assert.notEqual(missing.status, 0, missing.text);
    assert.match(missing.text, /Backup target parent directory does not exist/i, missing.text);
    assert.ok(missing.text.includes(join(outputDir, 'missing')), missing.text);
    assert.doesNotMatch(missing.text, /ENOENT|EEXIST|\.tmp/i, missing.text);
    assert.deepEqual(readdirSync(outputDir), ['dangling.sqlite']);

    const symlink = cliCommand(dataDir, ['backup', dangling]);
    assert.notEqual(symlink.status, 0, symlink.text);
    assert.match(symlink.text, /Backup target already exists as a symbolic link/i, symlink.text);
    assert.ok(symlink.text.includes(dangling), symlink.text);
    assert.doesNotMatch(symlink.text, /ENOENT|EEXIST|\.tmp/i, symlink.text);
    assert.equal(lstatSync(dangling).isSymbolicLink(), true);
    assert.equal(existsSync(absentTarget), false);
    assert.deepEqual(readdirSync(outputDir), ['dangling.sqlite']);
    assert.deepEqual(
      readdirSync(dataDir).filter((name) => name.endsWith('.tmp')),
      [],
      'no temporary backup files may remain',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
