import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { lockDataDirectory } from '../src/data-directory-lock.ts';
import { Storage } from '../src/storage.ts';
import { migrateStorage, recoverMigration, rollbackMigration } from '../src/storage-migration.ts';
import * as storageSpace from '../src/storage-space.ts';
import { createLegacyDatabase } from './legacy-schema.ts';
import { schema10Ddl } from './storage-migration-fixture.ts';

function fixture(version = 10) {
  const dir = mkdtempSync(join(tmpdir(), 'loom-offline-'));
  const path = join(dir, 'loom.sqlite');
  const db = new DatabaseSync(path);
  if (version <= 1) createLegacyDatabase(db, version as 0 | 1);
  else {
    db.exec(schema10Ddl);
    db.exec(
      "INSERT INTO records(id, created_at, status, summary, request, forwarded_request, response) VALUES ('old','2026-11-01','complete','{}','[]','[]','{\"raw\":\"original\",\"custom\":[1,2]}')",
    );
    if (version < 10) db.exec('ALTER TABLE session_cost_totals DROP COLUMN revision');
    if (version < 9) db.exec('ALTER TABLE records DROP COLUMN question');
    if (version < 8)
      db.exec(
        'DROP TABLE pi_cost_views; DROP TABLE request_cost_unavailable; DROP TABLE session_cost_totals',
      );
    if (version < 7) db.exec('DROP TABLE request_costs; DROP TABLE pi_costs');
    if (version < 6) db.exec('ALTER TABLE pi_sync_state DROP COLUMN failures');
    if (version < 5) db.exec('ALTER TABLE pi_hidden DROP COLUMN baseline_hash');
    if (version < 4) db.exec('DROP TABLE pi_roots');
    if (version < 3) db.exec('ALTER TABLE pi_generations DROP COLUMN checkpoint');
    db.exec(`PRAGMA user_version = ${version}`);
  }
  db.close();
  return { dir, path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
function version(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare('PRAGMA user_version').get()?.user_version;
  } finally {
    db.close();
  }
}

test('offline migration preserves old file, verifies contents and supports rollback before writes', () => {
  const f = fixture();
  try {
    const result = migrateStorage(f.dir);
    assert.equal(version(f.path), 12);
    assert.equal(version(result.backup), 10);
    assert.equal(result.verified.compared.records, 1);
    const storage = new Storage(f.path);
    assert.deepEqual(storage.get('old')?.response, { raw: 'original', custom: [1, 2] });
    storage.close();
    rollbackMigration(f.dir);
    assert.equal(version(f.path), 10);
    assert.equal(existsSync(join(f.dir, '.loom-migration.json')), false);
  } finally {
    f.cleanup();
  }
});

for (const oldVersion of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
  test(`schema ${oldVersion} is upgraded only on a working copy`, () => {
    const f = fixture(oldVersion);
    try {
      const bytes = readFileSync(f.path);
      const result = migrateStorage(f.dir);
      assert.equal(version(f.path), 12);
      assert.deepEqual(readFileSync(result.backup), bytes);
      const s = new Storage(f.path);
      assert.equal(s.get('old')?.id, 'old');
      s.close();
    } finally {
      f.cleanup();
    }
  });
}

for (const phase of ['prepared', 'old-renamed', 'new-renamed']) {
  test(`interrupted publication at ${phase} refuses startup and can recover idempotently`, () => {
    const f = fixture();
    try {
      assert.throws(
        () =>
          migrateStorage(f.dir, {
            onProgress: (message) => {
              if (message === phase) throw new Error('power failure');
            },
          }),
        /power failure/,
      );
      assert.throws(() => new Storage(f.path), /migration.*recover/i);
      recoverMigration(f.dir);
      assert.equal(version(f.path), 12);
      recoverMigration(f.dir);
      assert.equal(existsSync(join(f.dir, '.loom-migration.json')), false);
    } finally {
      f.cleanup();
    }
  });
}

for (const operation of ['migrate', 'rollback'] as const) {
  for (const phase of ['prepared', 'old-renamed', 'new-renamed']) {
    test(`${operation} recovers after SIGKILL at ${phase}`, {
      skip: process.platform === 'win32',
    }, () => {
      const f = fixture();
      try {
        if (operation === 'rollback') migrateStorage(f.dir);
        const moduleUrl = new URL('../src/storage-migration.ts', import.meta.url).href;
        const script = `
          import { migrateStorage, rollbackMigration } from ${JSON.stringify(moduleUrl)};
          const run = process.argv[3] === 'migrate' ? migrateStorage : rollbackMigration;
          run(process.argv[1], { onProgress(phase) {
            if (phase === process.argv[2]) process.kill(process.pid, 'SIGKILL');
          }});
        `;
        const child = spawnSync(
          process.execPath,
          ['--input-type=module', '-e', script, f.dir, phase, operation],
          { encoding: 'utf8', timeout: 20_000 },
        );
        assert.equal(child.signal, 'SIGKILL', child.stderr);
        assert.throws(() => new Storage(f.path), /migration.*recover/i);
        recoverMigration(f.dir);
        assert.equal(version(f.path), operation === 'migrate' ? 12 : 10);
        recoverMigration(f.dir);
        assert.equal(existsSync(join(f.dir, '.loom-migration.json')), false);
      } finally {
        f.cleanup();
      }
    });
  }
}

test('recovery refuses a changed candidate and preserves all remaining evidence', () => {
  const f = fixture();
  try {
    assert.throws(
      () =>
        migrateStorage(f.dir, {
          onProgress(phase) {
            if (phase === 'old-renamed') throw new Error('interrupted');
          },
        }),
      /interrupted/,
    );
    const marker = join(f.dir, '.loom-migration.json');
    const state = JSON.parse(readFileSync(marker, 'utf8')) as { candidate: string; backup: string };
    const candidate = join(f.dir, state.candidate);
    const modified = readFileSync(candidate);
    modified[modified.length - 1] = (modified[modified.length - 1] ?? 0) ^ 1;
    writeFileSync(candidate, modified);
    assert.throws(() => recoverMigration(f.dir), /Ambiguous migration/);
    assert.equal(existsSync(marker), true);
    assert.equal(existsSync(join(f.dir, state.backup)), true);
    assert.deepEqual(readFileSync(candidate), modified);
    assert.equal(existsSync(f.path), false);
  } finally {
    f.cleanup();
  }
});

test('rollback refuses new writes without deleting either database', () => {
  const f = fixture();
  try {
    const result = migrateStorage(f.dir);
    const s = new Storage(f.path);
    s.create({ id: 'new', createdAt: 'now', request: { messages: [] } });
    s.close();
    const before = readFileSync(f.path);
    assert.equal(before[18], 2, 'the database is in WAL mode');
    assert.throws(() => rollbackMigration(f.dir), /changed|writes/i);
    assert.deepEqual(readFileSync(f.path), before);
    assert.equal(version(f.path), 12);
    assert.equal(existsSync(result.backup), true);
    const reopened = new Storage(f.path);
    assert.equal(reopened.get('new')?.id, 'new');
    reopened.close();
  } finally {
    f.cleanup();
  }
});

test('verified automatic recovery alone still allows rollback', () => {
  const f = fixture();
  try {
    const legacy = new DatabaseSync(f.path);
    legacy.exec(`INSERT INTO records (id, created_at, status, summary, request, forwarded_request)
      VALUES ('unfinished', '2026-11-02', 'in_progress', '{}', '[]', '[]')`);
    legacy.close();
    migrateStorage(f.dir);
    const storage = new Storage(f.path);
    // The only write after migration is the restart marker the migration itself predicted.
    assert.equal(storage.recover(), 1);
    assert.deepEqual(
      storage.get('unfinished')?.status,
      'interrupted',
      'recovery must have rewritten the unfinished record',
    );
    storage.close();
    rollbackMigration(f.dir);
    assert.equal(version(f.path), 10);
    const restored = new DatabaseSync(f.path, { readOnly: true });
    try {
      assert.deepEqual(
        { ...restored.prepare("SELECT status, error FROM records WHERE id='unfinished'").get() },
        { status: 'in_progress', error: null },
      );
    } finally {
      restored.close();
    }
    // The schema 10 file becomes the active database and the migrated one is kept aside.
    assert.equal(existsSync(join(f.dir, '.loom-migration.json')), false);
    const aside = readdirSync(f.dir).filter((name) => name.startsWith('loom.sqlite.pre-rollback-'));
    assert.equal(aside.length, 1, `expected one pre-rollback copy, got ${aside.join(', ')}`);
    assert.ok(aside[0]);
    assert.equal(version(join(f.dir, aside[0])), 12);
  } finally {
    f.cleanup();
  }
});

for (const change of ['body', 'error', 'other status', 'old receipt'] as const) {
  test(`rollback rejects recovery accompanied by a changed ${change}`, () => {
    const f = fixture();
    try {
      const legacy = new DatabaseSync(f.path);
      legacy.exec(`INSERT INTO records (id, created_at, status, summary, request, forwarded_request)
        VALUES ('unfinished', '2026-11-02', 'in_progress', '{}', '[]', '[]')`);
      legacy.close();
      const { backup } = migrateStorage(f.dir);
      if (change === 'old receipt') {
        const path = join(f.dir, '.loom-migration-last.json');
        const receipt = JSON.parse(readFileSync(path, 'utf8'));
        delete receipt.recoveredHash;
        writeFileSync(path, JSON.stringify(receipt));
      }
      const storage = new Storage(f.path);
      assert.equal(storage.recover(), 1);
      storage.close();
      const active = new DatabaseSync(f.path);
      if (change === 'body')
        active.exec("UPDATE records SET question = 'changed' WHERE id = 'unfinished'");
      else if (change === 'error')
        active.exec("UPDATE records SET error = 'different cause' WHERE id = 'unfinished'");
      else if (change === 'other status')
        active.exec(
          "UPDATE records SET status = 'interrupted', error = 'Interrupted by restart' WHERE id = 'old'",
        );
      active.close();
      const activeBytes = readFileSync(f.path);
      const backupBytes = readFileSync(backup);
      assert.throws(() => rollbackMigration(f.dir), /changed|writes/i);
      assert.deepEqual(readFileSync(f.path), activeBytes);
      assert.deepEqual(readFileSync(backup), backupBytes);
    } finally {
      f.cleanup();
    }
  });
}

test('rollback refuses a damaged migrated database without changing either file', () => {
  const f = fixture();
  try {
    const { backup } = migrateStorage(f.dir);
    const backupBytes = readFileSync(backup);
    const activeBytes = readFileSync(f.path);
    // The first btree page starts after the 100-byte SQLite header.
    activeBytes[100] = 0;
    writeFileSync(f.path, activeBytes);
    assert.throws(() => rollbackMigration(f.dir), /malformed|integrity|corrupt/i);
    assert.deepEqual(readFileSync(f.path), activeBytes);
    assert.deepEqual(readFileSync(backup), backupBytes);
  } finally {
    f.cleanup();
  }
});

test('refused rollback preserves committed WAL contents', () => {
  const f = fixture(9);
  try {
    migrateStorage(f.dir);
    const active = new Storage(f.path);
    try {
      active.create({ id: 'wal-only', createdAt: '2026-01-01', request: { messages: [] } });
      const wal = readFileSync(`${f.path}-wal`);
      const main = readFileSync(f.path);
      assert(wal.length > 0);
      assert.throws(() => rollbackMigration(f.dir), /pending database journal/);
      assert.deepEqual(readFileSync(`${f.path}-wal`), wal);
      assert.deepEqual(readFileSync(f.path), main);
      assert.equal(active.get('wal-only')?.id, 'wal-only');
    } finally {
      active.close();
    }
  } finally {
    f.cleanup();
  }
});

test('a hard stop before preparation leaves selectable migration artifacts', () => {
  const f = fixture(9);
  try {
    const child = spawnSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { migrateStorage } from ${JSON.stringify(new URL('../src/storage-migration.ts', import.meta.url).href)};
       migrateStorage(${JSON.stringify(f.dir)}, { onProgress(phase) {
         if (phase === 'verifying-every-row') process.kill(process.pid, 'SIGKILL');
       } });`,
    ]);
    if (process.platform === 'win32') assert.notEqual(child.status, 0, child.stderr.toString());
    else assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
    const active = readFileSync(f.path);
    recoverMigration(f.dir);
    const report = storageSpace.storageReport(f.dir);
    assert.equal(report.migrationArtifacts.length, 2);
    for (const { name } of report.migrationArtifacts) {
      assert.equal(storageSpace.deleteMigrationArtifact(f.dir, name).deleted, false);
      assert.equal(existsSync(join(f.dir, name)), true);
      writeFileSync(join(f.dir, '.loom-migration.json'), '{}');
      assert.throws(() => storageSpace.deleteMigrationArtifact(f.dir, name, true), /Incomplete/);
      rmSync(join(f.dir, '.loom-migration.json'));
      assert.equal(storageSpace.deleteMigrationArtifact(f.dir, name, true).deleted, true);
    }
    assert.deepEqual(storageSpace.storageReport(f.dir).migrationArtifacts, []);
    assert.deepEqual(readFileSync(f.path), active);
  } finally {
    f.cleanup();
  }
});

test('migration refuses directory lock, insufficient space, symlinks and unknown companions', () => {
  const f = fixture();
  try {
    const bytes = readFileSync(f.path);
    const release = lockDataDirectory(f.dir);
    try {
      assert.throws(() => migrateStorage(f.dir), /already in use/);
    } finally {
      release();
    }
    assert.throws(() => migrateStorage(f.dir, { availableBytes: 0 }), /space/i);
    assert.deepEqual(readFileSync(f.path), bytes);
    writeFileSync(`${f.path}-wal`, 'unknown orphan');
    assert.throws(() => migrateStorage(f.dir), /companion|WAL/i);
    assert.equal(readFileSync(`${f.path}-wal`, 'utf8'), 'unknown orphan');
    rmSync(`${f.path}-wal`);
    const actual = join(f.dir, 'actual.sqlite');
    writeFileSync(actual, bytes);
    rmSync(f.path);
    symlinkSync(actual, f.path);
    assert.throws(() => migrateStorage(f.dir), /regular|symbolic/i);
    assert.deepEqual(readFileSync(actual), bytes);
  } finally {
    f.cleanup();
  }
});

for (const corrupt of [null, 24, 48])
  test(`crashed WAL ${corrupt ? `with a corrupt ${corrupt === 24 ? 'header' : 'frame'} checksum is preserved and refused` : 'includes every committed record'}`, () => {
    const f = fixture();
    try {
      const child = spawnSync(process.execPath, [
        '--input-type=module',
        '-e',
        `
        import { DatabaseSync } from 'node:sqlite';
        const db = new DatabaseSync(${JSON.stringify(f.path)});
        db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; INSERT INTO records(id,created_at,status,summary,request,forwarded_request) VALUES ('wal-only','now','in_progress','{}','[]','[]')");
        process.kill(process.pid, 'SIGKILL');
      `,
      ]);
      if (process.platform === 'win32') assert.notEqual(child.status, 0);
      else assert.equal(child.signal, 'SIGKILL');
      const walPath = `${f.path}-wal`;
      const wal = readFileSync(walPath);
      assert.ok(wal.length > 32);
      if (corrupt) {
        wal[corrupt] = (wal[corrupt] ?? 0) ^ 1;
        writeFileSync(walPath, wal);
        const before = readFileSync(f.path);
        assert.throws(() => migrateStorage(f.dir), /WAL|checksum/i);
        assert.deepEqual(readFileSync(walPath), wal);
        assert.deepEqual(readFileSync(f.path), before);
      } else {
        const result = migrateStorage(f.dir);
        assert.equal(result.verified.compared.records, 2);
        const storage = new Storage(f.path);
        try {
          assert.equal(storage.get('wal-only')?.id, 'wal-only');
        } finally {
          storage.close();
        }
      }
    } finally {
      f.cleanup();
    }
  });

test('WAL committed records are included and companions are normalized before publication', () => {
  const f = fixture();
  const writer = new DatabaseSync(f.path);
  try {
    writer.exec('PRAGMA journal_mode=WAL');
    writer.exec(
      "INSERT INTO records(id, created_at, status, summary, request, forwarded_request) VALUES ('wal-only','now','in_progress','{}','[]','[]')",
    );
    // An idle external connection is allowed; a live transaction must block normalization.
    writer.exec('BEGIN; SELECT * FROM records');
    assert.throws(() => migrateStorage(f.dir), /busy|locked|checkpoint/i);
    writer.exec('ROLLBACK');
    writer.close();
    const result = migrateStorage(f.dir);
    assert.equal(result.verified.compared.records, 2);
    const s = new Storage(f.path);
    assert.equal(s.get('wal-only')?.id, 'wal-only');
    s.close();
  } finally {
    if (writer.isOpen) writer.close();
    f.cleanup();
  }
});

test('migration marker validation accepts 64-bit NTFS inodes and rejects non-integer counts', () => {
  const f = fixture();
  try {
    migrateStorage(f.dir);
    const receiptPath = join(f.dir, '.loom-migration-last.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    writeFileSync(
      receiptPath,
      JSON.stringify({
        ...receipt,
        next: { ...receipt.next, ino: 140737488355328000 },
      }),
    );
    assert.throws(
      () => rollbackMigration(f.dir),
      (error: unknown) => error instanceof Error && !/Invalid migration marker/.test(error.message),
    );
    writeFileSync(
      receiptPath,
      JSON.stringify({
        ...receipt,
        next: { ...receipt.next, ino: 1.5 },
      }),
    );
    assert.throws(() => rollbackMigration(f.dir), /Invalid migration marker/);
  } finally {
    f.cleanup();
  }
});
