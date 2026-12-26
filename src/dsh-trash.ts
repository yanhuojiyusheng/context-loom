import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { DSH_DELETION_RESIDUE_INFIX, DSH_LEASE_FILENAME } from './dsh-history.ts';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export interface ArchivedDshDirMeta {
  archiveName: string;
  sha256: string;
  fileCount: number;
  originalBytes: number;
  compressedBytes: number;
}

interface ArchivedDshFileEntry {
  relPath: string;
  mode: number;
  bytes: number;
  sha256: string;
  dataBase64: string;
}

interface ArchivedDshBundle {
  version: 1;
  files: ArchivedDshFileEntry[];
}

const DSH_ARCHIVE_NAME_RE = /^[a-f0-9-]{36}\.dsh-trash\.json\.gz$/;
const MAX_ARCHIVE_DEPTH = 4;
const SAFE_OPEN_FLAGS = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function fileIdentity(info: { dev: number | bigint; ino: number | bigint }): string {
  return `${info.dev}:${info.ino}`;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    Boolean(rel) &&
    !isAbsolute(rel) &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../')
  );
}

function canonicalizeRestoreTarget(
  matchedRoot: { configuredRoot: string; resolvedRoot: string },
  targetPath: string,
  outsideError: string,
): { canonicalTarget: string; relFromRoot: string } {
  const resolvedTarget = resolve(targetPath);
  if (isInsideRoot(matchedRoot.resolvedRoot, resolvedTarget)) {
    const relFromRoot = relative(matchedRoot.resolvedRoot, resolvedTarget);
    return { canonicalTarget: join(matchedRoot.resolvedRoot, relFromRoot), relFromRoot };
  }
  const configuredAbs = resolve(matchedRoot.configuredRoot);
  if (isInsideRoot(configuredAbs, resolvedTarget)) {
    const relFromRoot = relative(configuredAbs, resolvedTarget);
    const canonicalTarget = join(matchedRoot.resolvedRoot, relFromRoot);
    if (isInsideRoot(matchedRoot.resolvedRoot, canonicalTarget)) {
      return { canonicalTarget, relFromRoot };
    }
  }
  throw new Error(outsideError);
}

async function resolveConfiguredRoot(
  roots: readonly string[],
  expectedResolvedRoot: string,
): Promise<{ configuredRoot: string; resolvedRoot: string } | undefined> {
  const canonicalExpected =
    (await realpath(expectedResolvedRoot).catch(() => undefined)) ?? expectedResolvedRoot;
  for (const candidate of roots) {
    const actual = await realpath(candidate).catch(() => undefined);
    if (actual === canonicalExpected) {
      return { configuredRoot: candidate, resolvedRoot: actual };
    }
  }
  return undefined;
}

export function dshTrashDir(dataDir: string): string {
  return join(resolve(dataDir), 'dsh-trash');
}

export function isValidDshArchiveName(name: string): boolean {
  return DSH_ARCHIVE_NAME_RE.test(name);
}

/**
 * Decode Linux `dev_t` into `<major_hex>:<minor_hex>` matching `/proc/locks` format.
 * Linux glibc `sys/sysmacros.h`:
 *   major(dev) = ((dev >> 8) & 0xfff) | ((dev >> 32) & ~0xfff)
 *   minor(dev) = (dev & 0xff) | ((dev >> 12) & ~0xff)
 */
function linuxProcLocksDevIno(dev: bigint, ino: bigint): string {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  const majHex = major.toString(16).padStart(2, '0');
  const minHex = minor.toString(16).padStart(2, '0');
  return `${majHex}:${minHex}:${ino.toString(10)}`;
}

/**
 * Non-destructively check whether another DSH process holds the kernel write lease on
 * `<sessionDir>/session.lock`.
 * - Linux: inspects `/proc/locks` against `session.lock`'s `major:minor:inode` without touching the file.
 * - Windows: attempts opening `session.lock` with `r+` (DSH holds an exclusive Win32 CreateFile lease).
 */
export async function isDshSessionLocked(sessionDir: string): Promise<boolean> {
  const lockPath = join(sessionDir, DSH_LEASE_FILENAME);
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(lockPath, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
  if (!info.isFile()) return true;

  if (process.platform === 'win32') {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(lockPath, 'r+');
      return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EBUSY' || code === 'EACCES' || code === 'EPERM') return true;
      return false;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  if (process.platform === 'linux') {
    try {
      const target = linuxProcLocksDevIno(info.dev, info.ino);
      const procLocks = await readFile('/proc/locks', 'utf8');
      for (const line of procLocks.split('\n')) {
        if (!line) continue;
        const token = line.split(/\s+/u).find((part) => /^[0-9a-f]+:[0-9a-f]+:\d+$/iu.test(part));
        if (token?.toLowerCase() === target.toLowerCase()) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  return false;
}

interface CollectedFile {
  relPath: string;
  absPath: string;
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
}

async function collectRegularFiles(
  baseDir: string,
  currentDir: string,
  depth: number,
  out: CollectedFile[],
): Promise<void> {
  if (depth > MAX_ARCHIVE_DEPTH) {
    throw new Error('DSH session directory nesting exceeds safety limit; refusing to archive');
  }
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error(
        `DSH session directory contains a symlink (${entry.name}); refusing to archive`,
      );
    }
    const absPath = join(currentDir, entry.name);
    const info = await lstat(absPath);
    if (info.isSymbolicLink()) {
      throw new Error(
        `DSH session directory contains a symlink (${entry.name}); refusing to archive`,
      );
    }
    if (info.isDirectory()) {
      await collectRegularFiles(baseDir, absPath, depth + 1, out);
      continue;
    }
    if (!info.isFile()) {
      throw new Error(
        `DSH session directory contains a non-regular entry (${entry.name}); refusing to archive`,
      );
    }
    const relPath = relative(baseDir, absPath).split(sep).join('/');
    if (!relPath || relPath.startsWith('..') || isAbsolute(relPath)) {
      throw new Error('Invalid relative path inside DSH session directory');
    }
    out.push({
      relPath,
      absPath,
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      mode: info.mode & 0o777,
    });
  }
}

function validateSafeRelPath(relPath: string): string[] {
  if (!relPath || relPath.includes('\0') || relPath.startsWith('/') || relPath.includes('\\')) {
    throw new Error(`Invalid archived file path: ${relPath}`);
  }
  const segments = relPath.split('/');
  if (segments.length > MAX_ARCHIVE_DEPTH + 1) {
    throw new Error(`Archived file path nesting exceeds limit: ${relPath}`);
  }
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Unsafe archived path segment in: ${relPath}`);
    }
  }
  return segments;
}

/**
 * Safely archive a verified DSH JSONL session directory into
 * `<dataDir>/dsh-trash/<uuid>.dsh-trash.json.gz` with per-file + bundle SHA-256 verification,
 * then atomically rename the original directory to DSH's `~deleting-<hex>` residue name and remove it.
 *
 * Refuses to touch active/locked sessions, symlinks, `.segments`, paths outside configured `roots`,
 * or directories modified mid-archive. Rolls back the archive if removing the original fails.
 */
export async function archiveAndRemoveDshSessionDir(options: {
  dataDir: string;
  roots: readonly string[];
  resolvedRoot: string;
  sessionDir: string;
  expectedFilePath?: string | null;
  expectedIdentity?: string | null;
  checkLocked?: (sessionDir: string) => Promise<boolean>;
}): Promise<ArchivedDshDirMeta> {
  const {
    dataDir,
    roots,
    resolvedRoot,
    sessionDir,
    expectedFilePath,
    expectedIdentity,
    checkLocked = isDshSessionLocked,
  } = options;

  const matchedRoot = await resolveConfiguredRoot(roots, resolvedRoot);
  if (!matchedRoot) {
    throw new Error('DSH sync root is not configured or has changed; refusing to delete session');
  }

  let dirStat: Awaited<ReturnType<typeof lstat>>;
  try {
    dirStat = await lstat(sessionDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('DSH session directory no longer exists');
    }
    throw error;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error('Target is not a regular DSH session directory; refusing to delete');
  }

  const actualDir = await realpath(sessionDir);
  if (!isInsideRoot(matchedRoot.resolvedRoot, actualDir)) {
    throw new Error('DSH session directory is outside the configured DSH sync root');
  }
  const relFromRoot = relative(matchedRoot.resolvedRoot, actualDir);
  const relSegments = relFromRoot.split(sep).filter(Boolean);
  if (
    relSegments.length < 2 ||
    relSegments[0]?.startsWith('.') ||
    relSegments.some((seg) => seg.includes(DSH_DELETION_RESIDUE_INFIX))
  ) {
    throw new Error('Target path is not a DSH session directory; refusing to delete');
  }

  if (await checkLocked(actualDir)) {
    throw new Error(
      'DSH session is currently active or locked by another process; refusing to delete',
    );
  }

  const files: CollectedFile[] = [];
  await collectRegularFiles(actualDir, actualDir, 0, files);
  if (files.length === 0) {
    throw new Error('DSH session directory is empty; refusing to archive');
  }

  if (expectedFilePath && expectedIdentity) {
    const expectedActual = await realpath(expectedFilePath).catch(() => undefined);
    const matchedFile = files.find((f) => f.absPath === expectedActual);
    if (!matchedFile) {
      throw new Error(
        'Expected DSH session log file is missing from directory; refusing to delete',
      );
    }
    if (fileIdentity(matchedFile) !== expectedIdentity) {
      throw new Error('DSH session file was replaced or rewritten; not removing it');
    }
  }

  const archivedEntries: ArchivedDshFileEntry[] = [];
  for (const item of files) {
    const handle = await open(item.absPath, constants.O_RDONLY | SAFE_OPEN_FLAGS);
    try {
      const fdStat = await handle.stat();
      if (
        !fdStat.isFile() ||
        fileIdentity(fdStat) !== fileIdentity(item) ||
        fdStat.size !== item.size ||
        fdStat.mtimeMs !== item.mtimeMs
      ) {
        throw new Error('DSH session file changed during archiving; removal cancelled');
      }
      const buf = await handle.readFile();
      if (buf.length !== item.size) {
        throw new Error('DSH session file changed during archiving; removal cancelled');
      }
      archivedEntries.push({
        relPath: item.relPath,
        mode: item.mode,
        bytes: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
        dataBase64: buf.toString('base64'),
      });
    } finally {
      await handle.close();
    }
  }

  const bundle: ArchivedDshBundle = { version: 1, files: archivedEntries };
  const payload = Buffer.from(JSON.stringify(bundle), 'utf8');
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  const compressed = await gzipAsync(payload, { level: 6 });

  const trashDir = dshTrashDir(dataDir);
  await mkdir(trashDir, { recursive: true });
  const archiveName = `${randomUUID()}.dsh-trash.json.gz`;
  const archivePath = join(trashDir, archiveName);
  const tmpPath = `${archivePath}.tmp`;

  try {
    await writeFile(tmpPath, compressed, { flag: 'wx' });

    // Re-verify lock and every file stat immediately before committing removal.
    if (await checkLocked(actualDir)) {
      throw new Error('DSH session became active during archiving; removal cancelled');
    }
    const postFiles: CollectedFile[] = [];
    await collectRegularFiles(actualDir, actualDir, 0, postFiles);
    if (postFiles.length !== files.length) {
      throw new Error('DSH session directory changed during archiving; removal cancelled');
    }
    for (let i = 0; i < files.length; i++) {
      const before = files[i];
      const after = postFiles[i];
      if (
        !before ||
        !after ||
        before.relPath !== after.relPath ||
        fileIdentity(before) !== fileIdentity(after) ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs
      ) {
        throw new Error('DSH session file changed during archiving; removal cancelled');
      }
    }

    await rename(tmpPath, archivePath);

    // Rename atomically using DSH's own deletion residue infix so DSH immediately hides it.
    const residueDir = `${actualDir}${DSH_DELETION_RESIDUE_INFIX}${randomBytes(6).toString('hex')}`;
    try {
      await rename(actualDir, residueDir);
    } catch (error) {
      await rm(archivePath, { force: true }).catch(() => {});
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        throw new Error(
          'DSH session directory is in use by another process or cannot be deleted; original kept',
        );
      }
      throw error;
    }

    await rm(residueDir, { recursive: true, force: true }).catch(() => {});
    const archiveStat = await stat(archivePath);
    return {
      archiveName,
      sha256: payloadSha,
      fileCount: archivedEntries.length,
      originalBytes: payload.length,
      compressedBytes: archiveStat.size,
    };
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Restore an archived DSH session directory back to its exact original path inside a configured
 * DSH sync root. Verifies bundle and per-file SHA-256 digests before atomically renaming into
 * place without overwriting any existing directory.
 */
export async function restoreArchivedDshSessionDir(options: {
  dataDir: string;
  roots: readonly string[];
  resolvedRoot: string;
  sessionDir: string;
  archive: ArchivedDshDirMeta;
}): Promise<{ configuredRoot: string; fileCount: number }> {
  const { dataDir, roots, resolvedRoot, sessionDir, archive } = options;
  if (!isValidDshArchiveName(archive.archiveName)) {
    throw new Error('Invalid DSH trash archive file name');
  }
  const matchedRoot = await resolveConfiguredRoot(roots, resolvedRoot);
  if (!matchedRoot) {
    throw new Error('Original DSH sync root is not configured or inaccessible; cannot restore');
  }

  const { canonicalTarget, relFromRoot } = canonicalizeRestoreTarget(
    matchedRoot,
    sessionDir,
    'Restore path is outside the original DSH sync root',
  );
  const relSegments = relFromRoot.split(sep).filter(Boolean);
  if (
    relSegments.length < 2 ||
    relSegments[0]?.startsWith('.') ||
    relSegments.some((seg) => seg.includes(DSH_DELETION_RESIDUE_INFIX))
  ) {
    throw new Error('Restore target is not a valid DSH session directory path');
  }

  const archivePath = join(dshTrashDir(dataDir), archive.archiveName);
  try {
    const info = await lstat(archivePath);
    if (!info.isFile()) throw new Error('DSH trash archive file is missing');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('DSH archive file in trash is missing or expired');
    }
    throw error;
  }

  const parentDir = dirname(canonicalTarget);
  await mkdir(parentDir, { recursive: true });
  const actualParent = await realpath(parentDir);
  if (
    actualParent !== matchedRoot.resolvedRoot &&
    !isInsideRoot(matchedRoot.resolvedRoot, actualParent)
  ) {
    throw new Error('Target parent directory escapes via symlink; refusing to restore');
  }

  const finalTarget = join(actualParent, basename(canonicalTarget));
  const exists = await lstat(finalTarget).then(
    () => true,
    (error) => (error as NodeJS.ErrnoException).code !== 'ENOENT',
  );
  if (exists) {
    throw new Error(
      'A DSH session directory already exists at the original path; refusing to overwrite',
    );
  }

  const compressed = await readFile(archivePath);
  const payload = await gunzipAsync(compressed);
  const actualSha = createHash('sha256').update(payload).digest('hex');
  if (actualSha !== archive.sha256 || payload.length !== archive.originalBytes) {
    throw new Error('DSH trash archive verification failed; restore aborted');
  }

  let bundle: ArchivedDshBundle;
  try {
    bundle = JSON.parse(payload.toString('utf8')) as ArchivedDshBundle;
  } catch {
    throw new Error('DSH trash archive payload is corrupt; restore aborted');
  }
  if (
    bundle?.version !== 1 ||
    !Array.isArray(bundle.files) ||
    bundle.files.length !== archive.fileCount
  ) {
    throw new Error('DSH trash archive metadata mismatch; restore aborted');
  }

  // Use DSH's deletion-residue infix on the staging dir so DSH ignores it during extraction.
  const stagingDir = join(
    actualParent,
    `.loom-restore-${randomUUID()}${DSH_DELETION_RESIDUE_INFIX}${randomBytes(4).toString('hex')}`,
  );
  await mkdir(stagingDir, { mode: 0o700 });
  try {
    for (const entry of bundle.files) {
      const segments = validateSafeRelPath(entry.relPath);
      const rawBytes = Buffer.from(entry.dataBase64, 'base64');
      const fileSha = createHash('sha256').update(rawBytes).digest('hex');
      if (rawBytes.length !== entry.bytes || fileSha !== entry.sha256) {
        throw new Error(`DSH archived file verification failed for ${entry.relPath}`);
      }
      const dest = join(stagingDir, ...segments);
      if (segments.length > 1) {
        await mkdir(dirname(dest), { recursive: true });
      }
      await writeFile(dest, rawBytes, {
        flag: 'wx',
        mode: typeof entry.mode === 'number' && entry.mode > 0 ? entry.mode & 0o777 : 0o600,
      });
    }

    // Re-check destination absence immediately before atomic directory rename.
    const existsNow = await lstat(finalTarget).then(
      () => true,
      (error) => (error as NodeJS.ErrnoException).code !== 'ENOENT',
    );
    if (existsNow) {
      throw new Error(
        'A DSH session directory already exists at the original path; refusing to overwrite',
      );
    }
    await rename(stagingDir, finalTarget);
    return {
      configuredRoot: matchedRoot.configuredRoot,
      fileCount: bundle.files.length,
    };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function removeArchivedDshSessionDir(
  dataDir: string,
  archiveName: string,
): Promise<void> {
  if (!isValidDshArchiveName(archiveName)) return;
  await rm(join(dshTrashDir(dataDir), archiveName), { force: true }).catch(() => {});
}
