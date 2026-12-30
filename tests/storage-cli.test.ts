import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { schema10Ddl } from './storage-migration-fixture.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
function command(dir: string, args: string[]) {
  const result = spawnSync(process.execPath, [cli, 'storage', ...args], {
    env: { ...process.env, LOOM_DATA_DIR: dir, LOOM_URL: 'http://127.0.0.1:1' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  return { ...result, text: result.stdout + result.stderr };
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
