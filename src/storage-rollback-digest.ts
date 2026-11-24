import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

// These rows can be rebuilt from saved requests, history and the configured Pi roots.
// Keep their schema in the fingerprint, along with persisted prices and root identities.
const derivedRows = new Set([
  'home_cache_state',
  'home_session_versions',
  'home_cache_dirty',
  'home_session_rows',
  'pi_cost_views',
  'request_cost_unavailable',
  'session_cost_totals',
  'pi_sync_state',
]);

function quoteIdentifier(value: unknown): string {
  return `"${String(value).replaceAll('"', '""')}"`;
}

/** Hash the schema and durable rows in bounded memory, independent of SQLite page layout. */
export function rollbackDigest(db: DatabaseSync): string {
  const hash = createHash('sha256');
  const schema = db
    .prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name')
    .all();
  hash.update(
    JSON.stringify([
      db.prepare('PRAGMA user_version').get(),
      db.prepare('PRAGMA application_id').get(),
      db.prepare('PRAGMA encoding').get(),
      schema,
    ]),
  );
  for (const table of schema) {
    if (table.type !== 'table' || derivedRows.has(String(table.name))) continue;
    const name = quoteIdentifier(table.name);
    const columns = db.prepare(`SELECT * FROM ${name} LIMIT 0`).columns();
    // SQLite text may contain arbitrary bytes. Hash the stored bytes and the storage class.
    const fields = columns.map(({ name }) => {
      const column = quoteIdentifier(name);
      return `typeof(${column}), CASE WHEN typeof(${column})='text' THEN CAST(${column} AS BLOB) ELSE ${column} END`;
    });
    const select = db.prepare(`SELECT ${fields.join(', ')} FROM ${name} ORDER BY rowid`);
    select.setReadBigInts(true);
    select.setReturnArrays(true);
    hash.update(JSON.stringify(table.name));
    for (const row of select.iterate()) {
      for (const field of row as unknown as (string | number | bigint | Uint8Array | null)[]) {
        if (field instanceof Uint8Array) {
          hash.update(`b${field.byteLength}:`);
          hash.update(field);
        } else {
          hash.update(`${String(field)};`);
        }
      }
    }
    hash.update('\n');
  }
  return hash.digest('hex');
}
