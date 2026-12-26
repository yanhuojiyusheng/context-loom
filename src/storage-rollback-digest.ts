import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { restartRecoveryError } from './storage-schema.ts';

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
  'dsh_sync_state',
  'agent_sync_state',
]);

function quoteIdentifier(value: unknown): string {
  return `"${String(value).replaceAll('"', '""')}"`;
}

/** Hash the schema and durable rows in bounded memory, independent of SQLite page layout. */
export function rollbackDigest(db: DatabaseSync, afterRecovery = false): string {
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
    const recover = afterRecovery && table.name === 'records';
    const fields = columns.map(({ name }) => {
      let column = quoteIdentifier(name);
      if (recover && name === 'status')
        column = "(CASE WHEN status = 'in_progress' THEN 'interrupted' ELSE status END)";
      else if (recover && name === 'error')
        column = "(CASE WHEN status = 'in_progress' THEN :restartError ELSE error END)";
      return `typeof(${column}), CASE WHEN typeof(${column})='text' THEN CAST(${column} AS BLOB) ELSE ${column} END`;
    });
    const select = db.prepare(`SELECT ${fields.join(', ')} FROM ${name} ORDER BY rowid`);
    select.setReadBigInts(true);
    select.setReturnArrays(true);
    hash.update(JSON.stringify(table.name));
    const rows = recover
      ? select.iterate({ restartError: restartRecoveryError })
      : select.iterate();
    for (const row of rows) {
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
