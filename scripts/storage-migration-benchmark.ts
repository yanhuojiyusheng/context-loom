import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateSync } from 'node:zlib';
import { migrateStorageCopy, verifyStorageCopy } from '../src/storage-migration-copy.ts';
import { schema10Ddl } from '../tests/storage-migration-fixture.ts';

// An isolated scale check for millions of refs; never opens the user's data directory.
const directory = mkdtempSync(join(tmpdir(), 'loom-migration-scale-'));
const source = join(directory, 'source.sqlite');
const target = join(directory, 'target.sqlite');
const output = process.argv[2];
try {
  const db = new DatabaseSync(source);
  db.exec(schema10Ddl);
  db.exec('BEGIN');
  db.prepare('INSERT INTO units (id, scope, kind, hash, content) VALUES (1, ?, ?, ?, ?)').run(
    'global',
    'message',
    'synthetic',
    deflateSync('null'),
  );
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<300)
    INSERT INTO units SELECT i, scope, kind, hash, content FROM n CROSS JOIN units WHERE id=1;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10000)
    INSERT INTO records (id, created_at, status, summary, request, forwarded_request)
    SELECT printf('synthetic-record-%022d', i), '2026-11-13T00:00:00Z', 'pending', '{}', '[]', '[]' FROM n;
    INSERT INTO refs SELECT records.id, units.id FROM records CROSS JOIN units;
    COMMIT;`);
  db.close();
  const start = performance.now();
  const copy = migrateStorageCopy(source, target);
  const copied = performance.now();
  const verified = verifyStorageCopy(source, target);
  const end = performance.now();
  assert.equal(copy.copied.refs, 3_000_000);
  assert.equal(verified.compared.refs, 3_000_000);
  const result = {
    fixture: '10000 records × 300 units, 3 million refs; no pi bodies',
    batchRows: copy.batchSize,
    sourceBytes: statSync(source).size,
    targetBytes: statSync(target).size,
    copyMs: copied - start,
    verifyMs: end - copied,
    refs: verified.compared.refs,
    integrity: verified.integrity,
  };
  if (output) writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
  console.log(JSON.stringify(result, null, 2));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
