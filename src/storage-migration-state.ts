import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function migrationMarker(database: string): string {
  return join(dirname(database), '.loom-migration.json');
}

/** Checked before SQLite opens anything: an interrupted rename must never create an empty DB. */
export function assertNoPendingMigration(database: string): void {
  const marker = migrationMarker(database);
  if (existsSync(marker))
    throw new Error(
      `Incomplete storage migration: run "loom storage recover" before opening the database (${marker})`,
    );
}
