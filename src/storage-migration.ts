import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { lockDataDirectory } from './data-directory-lock.ts';
import { createHomeSchema } from './home-index.ts';
import {
  type MigrationVerification,
  migrateStorageCopy,
  verifyStorageCopy,
} from './storage-migration-copy.ts';
import { assertVersionZeroMigratable, upgradeLegacyCopy } from './storage-migration-legacy.ts';
import { assertNoPendingMigration, migrationMarker } from './storage-migration-state.ts';
import { rollbackDigest } from './storage-rollback-digest.ts';
import { storageSchemaVersion } from './storage-schema.ts';

type Identity = { dev: number; ino: number; size: number; hash: string };
type Switch = {
  format: 1;
  operation: 'migrate' | 'rollback';
  active: 'loom.sqlite';
  backup: string;
  candidate: string;
  old: Identity;
  next: Identity;
  /** Ignores only SQLite header bookkeeping, after checkpointing into a standalone file. */
  contentHash: string;
  /** Present on receipts which fingerprint durable rows separately from derived caches. */
  durableHash?: string;
  /** Exact durable contents expected after startup marks the original unfinished records. */
  recoveredHash?: string;
};
export type MigrationOptions = {
  onProgress?: (phase: string) => void;
  /** An optional smaller operator quota, never larger than actual free space. */
  availableBytes?: number;
};
export type MigrationResult = {
  backup: string;
  beforeBytes: number;
  afterBytes: number;
  verified: MigrationVerification;
};
const receiptName = '.loom-migration-last.json';
const companions = ['-wal', '-shm', '-journal'];

export function migrateStorage(dataDir: string, options: MigrationOptions = {}): MigrationResult {
  const dir = resolve(dataDir);
  const release = lockDataDirectory(dir);
  const active = join(dir, 'loom.sqlite');
  const id = randomUUID();
  const candidate = `${active}.migrate-${id}`;
  const working = `${active}.working-${id}`;
  let prepared = false;
  try {
    assertNoPendingMigration(active);
    regularFile(active);
    // Read the main header without opening SQLite; even recovery needs temporary disk space.
    const initialVersion = header(active).readUInt32BE(60);
    if (initialVersion >= storageSchemaVersion)
      throw new Error(`Database schema ${initialVersion} needs no supported migration`);
    if (initialVersion === 0 && !existsSync(`${active}-wal`)) assertVersionZeroMigratable(active);
    const initialBytes = [active, ...companions.map((suffix) => `${active}${suffix}`)].reduce(
      (bytes, path) => bytes + (existsSync(path) ? lstatSync(path).size : 0),
      0,
    );
    const fs = statfsSync(dir);
    const free = Math.min(fs.bavail * fs.bsize, options.availableBytes ?? Number.POSITIVE_INFINITY);
    const required = initialBytes * (initialVersion < 10 ? 3 : 2) + 64 * 1024 * 1024;
    if (free < required)
      throw new Error(`Insufficient migration space: need ${required} free bytes, have ${free}`);
    options.onProgress?.('normalizing');
    normalizeDatabase(active);
    const version = header(active).readUInt32BE(60);
    if (version >= storageSchemaVersion)
      throw new Error(`Database schema ${version} needs no supported migration`);
    if (version === 0) assertVersionZeroMigratable(active);
    const beforeBytes = lstatSync(active).size;
    let source = active;
    if (version < 10) {
      options.onProgress?.('upgrading-working-copy');
      upgradeLegacyCopy(active, working);
      source = working;
    }
    options.onProgress?.('copying');
    let lastProgress = 0;
    const onProgress = (phase: string) => {
      if (performance.now() - lastProgress < 1000) return;
      lastProgress = performance.now();
      options.onProgress?.(phase);
    };
    migrateStorageCopy(source, candidate, { onProgress });
    options.onProgress?.('verifying-every-row');
    const verified = verifyStorageCopy(source, candidate, { onProgress });
    // Verification just checked integrity and foreign keys; no writes followed it. Normalize
    // the standalone file without repeating that full scan of the same unchanged database.
    noCompanions(candidate);
    // Include the exact cache schema in the receipt. Service startup will only seed its rows.
    const target = new DatabaseSync(candidate);
    try {
      createHomeSchema(target);
    } finally {
      target.close();
    }
    options.onProgress?.('normalizing-verified-copy');
    normalizeDatabase(candidate, false);
    options.onProgress?.('hashing-for-publication');
    const [durableHash, recoveredHash] = readRollbackDigests(candidate, false, true);
    const state: Switch = {
      format: 1,
      operation: 'migrate',
      active: 'loom.sqlite',
      backup: `loom.sqlite.rollback-${id}`,
      candidate: basename(candidate),
      old: identity(active),
      next: identity(candidate),
      contentHash: digest(candidate, true),
      durableHash,
      ...(recoveredHash === undefined ? {} : { recoveredHash }),
    };
    syncFile(active);
    syncFile(candidate);
    writeJson(migrationMarker(active), state, true);
    prepared = true;
    options.onProgress?.('prepared');
    finishSwitch(dir, state, options.onProgress);
    return { backup: join(dir, state.backup), beforeBytes, afterBytes: state.next.size, verified };
  } finally {
    // Once the marker is durable, all three files belong to recovery; don't erase evidence.
    try {
      if (!prepared && !existsSync(migrationMarker(active))) removeOwnedDatabase(candidate);
      removeOwnedDatabase(working);
    } finally {
      release();
    }
  }
}

/** Complete an interrupted, already verified switch, inferring rename progress from file identity. */
export function recoverMigration(dataDir: string): void {
  const dir = resolve(dataDir);
  const release = lockDataDirectory(dir);
  try {
    const marker = migrationMarker(join(dir, 'loom.sqlite'));
    if (!existsSync(marker)) return;
    finishSwitch(dir, readSwitch(marker));
  } finally {
    release();
  }
}

/**
 * Lightweight read-only checks shared by the CLI preview and the locked rollback path.
 * Deliberately avoids hashing the whole database; full content checks stay inside the lock.
 */
export function preflightRollback(dataDir: string): void {
  inspectRollback(resolve(dataDir));
}

function inspectRollback(dir: string): { last: Switch; backup: string } {
  const active = join(dir, 'loom.sqlite');
  assertNoPendingMigration(active);
  const receipt = join(dir, receiptName);
  if (!lstatSync(receipt, { throwIfNoEntry: false }))
    throw new Error(
      `No migration receipt at ${receipt}; nothing to roll back (run "loom storage migrate" first)`,
    );
  const last = readSwitch(receipt);
  if (last.operation !== 'migrate') throw new Error('No migration is available for rollback');
  const backup = join(dir, last.backup);
  if (!lstatSync(backup, { throwIfNoEntry: false }))
    throw new Error(`Rollback backup is missing: ${backup}; restore it before rolling back`);
  regularFile(backup);
  noCompanions(backup);
  regularFile(active);
  return { last, backup };
}

export function rollbackMigration(dataDir: string, options: MigrationOptions = {}): void {
  const dir = resolve(dataDir);
  const active = join(dir, 'loom.sqlite');
  const release = lockDataDirectory(dir);
  try {
    const { last, backup } = inspectRollback(dir);
    if (!matches(backup, last.old)) throw new Error('Rollback backup changed; refusing rollback');
    regularFile(active);
    // The main file alone cannot prove which pages SQLite would recover from a journal.
    for (const suffix of ['-wal', '-journal']) {
      const stat = lstatSync(`${active}${suffix}`, { throwIfNoEntry: false });
      if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 0))
        throw new Error(`Automatic rollback refused: pending database journal ${active}${suffix}`);
    }
    if (!matchesRollbackContents(active, last, true))
      throw new Error('Database changed after migration (new writes); automatic rollback refused');
    normalizeDatabase(active, last.durableHash === undefined);
    if (!matchesRollbackContents(active, last))
      throw new Error('Database changed while preparing rollback; automatic rollback refused');
    const state: Switch = {
      format: 1,
      operation: 'rollback',
      active: 'loom.sqlite',
      backup: `loom.sqlite.pre-rollback-${randomUUID()}`,
      candidate: last.backup,
      old: identity(active),
      next: identity(backup),
      contentHash: digest(backup, true),
    };
    syncFile(active);
    syncFile(backup);
    writeJson(migrationMarker(active), state, true);
    options.onProgress?.('prepared');
    finishSwitch(dir, state, options.onProgress);
  } finally {
    release();
  }
}

function matchesRollbackContents(path: string, receipt: Switch, checkIntegrity = false): boolean {
  const { size, dev, ino } = lstatSync(path);
  if (receipt.durableHash === undefined)
    return size === receipt.next.size && digest(path, true) === receipt.contentHash;
  if (dev !== receipt.next.dev || ino !== receipt.next.ino) return false;
  const [current] = readRollbackDigests(path, checkIntegrity);
  return current === receipt.durableHash || current === receipt.recoveredHash;
}

function readRollbackDigests(path: string, checkIntegrity: boolean, includeRecovery = false) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=100; PRAGMA cache_size=-65536');
    if (checkIntegrity) verifyIntegrity(db);
    const durable = rollbackDigest(db);
    const recoverable =
      includeRecovery &&
      db.prepare("SELECT 1 FROM records WHERE status = 'in_progress' LIMIT 1").get();
    return [durable, recoverable ? rollbackDigest(db, true) : undefined] as const;
  } finally {
    db.close();
  }
}

function verifyIntegrity(db: DatabaseSync): void {
  const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check;
  if (integrity !== 'ok') throw new Error(`Database integrity check failed: ${integrity}`);
  if (db.prepare('PRAGMA foreign_key_check').get())
    throw new Error('Database foreign key check failed');
}

function finishSwitch(dir: string, state: Switch, progress?: (phase: string) => void): void {
  const active = join(dir, state.active);
  const backup = join(dir, state.backup);
  const candidate = join(dir, state.candidate);
  for (const path of [active, backup, candidate]) noCompanions(path);
  // The identity includes inode and every byte, not just a schema number or filename.
  if (matches(active, state.old) && !existsSync(backup) && matches(candidate, state.next)) {
    renameSync(active, backup);
    syncDirectory(dir);
    progress?.('old-renamed');
  }
  if (!existsSync(active) && matches(backup, state.old) && matches(candidate, state.next)) {
    renameSync(candidate, active);
    syncDirectory(dir);
    progress?.('new-renamed');
  }
  if (!matches(active, state.next) || !matches(backup, state.old) || existsSync(candidate))
    throw new Error(
      'Ambiguous migration files; preserving all files and marker for manual recovery',
    );
  if (state.operation === 'migrate') writeJson(join(dir, receiptName), state);
  else {
    rmSync(join(dir, receiptName), { force: true });
    syncDirectory(dir);
  }
  rmSync(migrationMarker(active));
  syncDirectory(dir);
  progress?.('complete');
}

/** Let SQLite recover/checkpoint its own journals, never unlink an active WAL by hand. */
function normalizeDatabase(path: string, checkIntegrity = true): void {
  regularFile(path);
  const bytes = header(path);
  for (const suffix of companions) {
    const companion = `${path}${suffix}`;
    if (!existsSync(companion)) continue;
    regularFile(companion);
    if (suffix === '-journal') {
      // SQLite validates/recovers rollback journals itself; the directory lock excludes the service.
      continue;
    }
    if (bytes[18] !== 2 || bytes[19] !== 2)
      throw new Error(`Unrecognized WAL companion for a non-WAL database: ${companion}`);
    if (suffix === '-wal' && lstatSync(companion).size > 0) validateWal(companion, bytes);
    if (suffix === '-shm' && !existsSync(`${path}-wal`))
      throw new Error(`Orphan SHM companion: ${companion}`);
  }
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=100; PRAGMA synchronous=FULL; PRAGMA cache_size=-65536');
    const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (Number(result?.busy) !== 0) throw new Error(`WAL checkpoint busy: ${path}`);
    if (checkIntegrity) verifyIntegrity(db);
    const mode = db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode;
    if (mode !== 'delete') throw new Error(`Unable to normalize database journaling: ${mode}`);
  } finally {
    db.close();
  }
  noCompanions(path);
  syncFile(path);
}

/** SQLite may silently ignore an invalid WAL; validate before it can discard that evidence. */
function validateWal(path: string, databaseHeader: Buffer): void {
  const fd = openSync(path, 'r');
  const fail = () =>
    new Error(`Unrecognized or corrupt WAL checksum/frames; preserving file: ${path}`);
  try {
    const stat = lstatSync(path);
    const wal = Buffer.alloc(32);
    if (readSync(fd, wal, 0, 32, 0) !== 32) throw fail();
    const magic = wal.readUInt32BE(0);
    const pageSize = wal.readUInt32BE(8);
    const databasePageSize = databaseHeader.readUInt16BE(16) || 0;
    if (
      ![0x377f0682, 0x377f0683].includes(magic) ||
      wal.readUInt32BE(4) !== 3007000 ||
      pageSize !== (databasePageSize === 1 ? 65536 : databasePageSize) ||
      pageSize < 512 ||
      pageSize > 65536 ||
      (pageSize & (pageSize - 1)) !== 0 ||
      (stat.size - 32) % (24 + pageSize) !== 0
    )
      throw fail();
    let s1 = 0,
      s2 = 0;
    const checksum = (bytes: Buffer) => {
      for (let i = 0; i < bytes.length; i += 8) {
        const a = magic === 0x377f0682 ? bytes.readUInt32LE(i) : bytes.readUInt32BE(i);
        const b = magic === 0x377f0682 ? bytes.readUInt32LE(i + 4) : bytes.readUInt32BE(i + 4);
        s1 = (s1 + a + s2) >>> 0;
        s2 = (s2 + b + s1) >>> 0;
      }
    };
    checksum(wal.subarray(0, 24));
    if (s1 !== wal.readUInt32BE(24) || s2 !== wal.readUInt32BE(28)) throw fail();
    const frame = Buffer.alloc(24 + pageSize);
    for (let position = 32; position < stat.size; position += frame.length) {
      if (
        readSync(fd, frame, 0, frame.length, position) !== frame.length ||
        frame.readUInt32BE(0) === 0 ||
        !frame.subarray(8, 16).equals(wal.subarray(16, 24))
      )
        throw fail();
      checksum(frame.subarray(0, 8));
      checksum(frame.subarray(24));
      if (s1 !== frame.readUInt32BE(16) || s2 !== frame.readUInt32BE(20)) throw fail();
    }
    const after = lstatSync(path);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ino !== stat.ino)
      throw fail();
  } finally {
    closeSync(fd);
  }
}

function header(path: string): Buffer {
  const bytes = Buffer.alloc(100);
  const fd = openSync(path, 'r');
  try {
    if (
      readSync(fd, bytes, 0, 100, 0) !== 100 ||
      bytes.toString('utf8', 0, 16) !== 'SQLite format 3\0'
    )
      throw new Error(`Not a SQLite database: ${path}`);
  } finally {
    closeSync(fd);
  }
  return bytes;
}
function regularFile(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    throw new Error(`Expected an unlinked regular file, refusing symbolic/hard links: ${path}`);
}
function noCompanions(path: string): void {
  for (const suffix of companions)
    if (existsSync(`${path}${suffix}`))
      throw new Error(`Unexpected database companion: ${path}${suffix}`);
}
function digest(path: string, contentOnly = false): string {
  regularFile(path);
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  const chunk = Buffer.alloc(1024 * 1024);
  try {
    let position = 0;
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, position);
      if (!n) break;
      if (!position && contentOnly) {
        // journal read/write versions, file-change counter, version-valid-for and SQLite version.
        // Every schema, freelist and btree byte stays in the fingerprint, including user_version.
        chunk.fill(0, 18, 20);
        chunk.fill(0, 24, 28);
        chunk.fill(0, 92, 100);
      }
      hash.update(chunk.subarray(0, n));
      position += n;
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}
function identity(path: string): Identity {
  regularFile(path);
  const stat = lstatSync(path);
  return { dev: stat.dev, ino: stat.ino, size: stat.size, hash: digest(path) };
}
function matches(path: string, expected: Identity): boolean {
  if (!existsSync(path)) return false;
  const stat = lstatSync(path);
  return (
    stat.dev === expected.dev &&
    stat.ino === expected.ino &&
    stat.size === expected.size &&
    digest(path) === expected.hash
  );
}
function readSwitch(path: string): Switch {
  regularFile(path);
  const text = readFileSync(path, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`Invalid migration marker: ${path}`);
  }
  const state = value as Switch;
  const name = /^loom\.sqlite\.(?:migrate|rollback|pre-rollback)-[a-f0-9-]{36}$/;
  const validCount = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
  const validIdentity = (id: Identity) =>
    id &&
    validCount(id.dev) &&
    validCount(id.ino) &&
    Number.isSafeInteger(id.size) &&
    id.size >= 0 &&
    /^[a-f0-9]{64}$/.test(id.hash);
  if (
    state?.format !== 1 ||
    !['migrate', 'rollback'].includes(state.operation) ||
    state.active !== 'loom.sqlite' ||
    !name.test(state.backup) ||
    !name.test(state.candidate) ||
    state.backup === state.candidate ||
    !validIdentity(state.old) ||
    !validIdentity(state.next) ||
    !/^[a-f0-9]{64}$/.test(state.contentHash) ||
    (state.durableHash !== undefined &&
      (typeof state.durableHash !== 'string' || !/^[a-f0-9]{64}$/.test(state.durableHash))) ||
    (state.recoveredHash !== undefined &&
      (state.durableHash === undefined ||
        typeof state.recoveredHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(state.recoveredHash)))
  )
    throw new Error(`Invalid migration marker: ${path}`);
  return state;
}
function writeJson(path: string, value: Switch, exclusive = false): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    if (exclusive && existsSync(path)) throw new Error(`Migration marker already exists: ${path}`);
    writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    syncFile(temporary);
    renameSync(temporary, path);
    syncDirectory(resolve(path, '..'));
  } finally {
    rmSync(temporary, { force: true });
  }
}
function syncFile(path: string): void {
  const fd = openSync(path, process.platform === 'win32' ? 'r+' : 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function syncDirectory(path: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function removeOwnedDatabase(path: string): void {
  // Only UUID paths made by this invocation, never a user-selected database or backup.
  for (const suffix of ['', ...companions]) rmSync(`${path}${suffix}`, { force: true });
}
