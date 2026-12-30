import { createHash, randomUUID } from 'node:crypto';
import { type BigIntStats, createReadStream, createWriteStream } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

export interface ArchivedPiFileMeta {
  archiveName: string;
  sha256: string;
  originalBytes: number;
  compressedBytes: number;
}

export class PreservedPiArchiveError extends Error {
  readonly archive: ArchivedPiFileMeta;
  constructor(message: string, archive: ArchivedPiFileMeta) {
    super(message);
    this.name = 'PreservedPiArchiveError';
    this.archive = archive;
  }
}

const ARCHIVE_NAME_RE = /^[a-f0-9-]{36}\.jsonl\.gz$/;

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

async function resolveConfiguredRoot(
  roots: readonly string[],
  expectedResolvedRoot: string,
): Promise<{ configuredRoot: string; resolvedRoot: string } | undefined> {
  for (const candidate of roots) {
    const actual = await realpath(candidate).catch(() => undefined);
    if (actual === expectedResolvedRoot) {
      return { configuredRoot: candidate, resolvedRoot: actual };
    }
  }
  return undefined;
}

export function piTrashDir(dataDir: string): string {
  return join(resolve(dataDir), 'pi-trash');
}

export function isValidArchiveName(name: string): boolean {
  return ARCHIVE_NAME_RE.test(name);
}

/**
 * Safely archive a verified Pi `.jsonl` session file into `<dataDir>/pi-trash/<uuid>.jsonl.gz`
 * with SHA-256 verification before removing the original file from disk.
 * Never touches symlinks, non-`.jsonl` files, files outside configured `roots`, or files
 * whose `dev:ino` identity changed. Rolls back the archive if removing the original fails.
 */
export async function archiveAndRemovePiFile(options: {
  dataDir: string;
  roots: readonly string[];
  resolvedRoot: string;
  filePath: string;
  expectedIdentity?: string | null;
}): Promise<ArchivedPiFileMeta> {
  const { dataDir, roots, resolvedRoot, filePath, expectedIdentity } = options;
  const matchedRoot = await resolveConfiguredRoot(roots, resolvedRoot);
  if (!matchedRoot) {
    throw new Error('Pi sync root is not configured or has changed; refusing to delete file');
  }
  if (!filePath.toLowerCase().endsWith('.jsonl')) {
    throw new Error('Target is not a Pi .jsonl session file; refusing to delete');
  }
  let beforeStat: BigIntStats;
  try {
    beforeStat = await lstat(filePath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error('Pi session file no longer exists');
    throw error;
  }
  if (!beforeStat.isFile()) {
    throw new Error('Target is not a regular file (refusing to touch symlinks or directories)');
  }
  const actualPath = await realpath(filePath);
  if (!isInsideRoot(matchedRoot.resolvedRoot, actualPath)) {
    throw new Error('Target file path is outside the Pi sync root');
  }
  const beforeIdentity = fileIdentity(beforeStat);
  if (expectedIdentity && beforeIdentity !== expectedIdentity) {
    throw new Error('Pi session file was replaced or rewritten; not removing it');
  }

  const trashDir = piTrashDir(dataDir);
  await mkdir(trashDir, { recursive: true });
  const archiveName = `${randomUUID()}.jsonl.gz`;
  const archivePath = join(trashDir, archiveName);
  const tmpPath = `${archivePath}.tmp`;

  const hash = createHash('sha256');
  let originalBytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      originalBytes += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  const unchanged = (info: {
    isFile(): boolean;
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeMs: bigint;
    ctimeMs: bigint;
  }) =>
    info.isFile() &&
    fileIdentity(info) === beforeIdentity &&
    info.size === beforeStat.size &&
    info.mtimeMs === beforeStat.mtimeMs &&
    info.ctimeMs === beforeStat.ctimeMs;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(actualPath, 'r');
    if (!unchanged(await handle.stat({ bigint: true }))) {
      throw new Error('Pi session file changed during archiving; removal cancelled');
    }
    await pipeline(
      handle.createReadStream({ autoClose: false }),
      tap,
      createGzip({ level: 6 }),
      createWriteStream(tmpPath, { flags: 'wx' }),
    );
    const afterHandleStat = await handle.stat({ bigint: true });
    const afterStat = await lstat(actualPath, { bigint: true });
    if (
      BigInt(originalBytes) !== beforeStat.size ||
      !unchanged(afterHandleStat) ||
      !unchanged(afterStat)
    ) {
      throw new Error('Pi session file changed during archiving; removal cancelled');
    }
    const tmpStat = await stat(tmpPath);
    await rename(tmpPath, archivePath);
    try {
      await unlink(actualPath);
    } catch (error) {
      await rm(archivePath, { force: true }).catch(() => {});
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        throw new Error(
          'Pi session file is in use by another process or cannot be deleted; original file kept',
        );
      }
      throw error;
    }
    // unlink itself updates ctime, so only content-changing fields are compared here.
    const postStat = await handle.stat({ bigint: true });
    const archiveMeta: ArchivedPiFileMeta = {
      archiveName,
      sha256: hash.digest('hex'),
      originalBytes,
      compressedBytes: tmpStat.size,
    };
    if (postStat.size !== beforeStat.size || postStat.mtimeMs !== beforeStat.mtimeMs) {
      let restored: string | undefined;
      try {
        const activeHandle = handle;
        restored = await restoreFromHandle(activeHandle, actualPath, async () => {
          handle = undefined;
          await activeHandle.close();
        });
      } catch {
        // The archive is kept when restoring fails so the read bytes are not lost.
      }
      if (restored !== undefined) await rm(archivePath, { force: true }).catch(() => {});
      if (restored === undefined) {
        throw new PreservedPiArchiveError(
          `Pi session file changed during archiving; removal cancelled and original could not be restored (archive preserved as ${archiveName})`,
          archiveMeta,
        );
      }
      throw new Error(
        restored === actualPath
          ? 'Pi session file changed during archiving; removal cancelled'
          : `Pi session file changed during archiving; removal cancelled (original preserved at ${restored})`,
      );
    }
    return archiveMeta;
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function restoreFromHandle(
  handle: Awaited<ReturnType<typeof open>>,
  targetPath: string,
  closeHandle: () => Promise<void>,
): Promise<string> {
  const dir = dirname(targetPath);
  const tmp = join(dir, `.loom-recover-${randomUUID()}.tmp`);
  try {
    await pipeline(
      handle.createReadStream({ autoClose: false, start: 0 }),
      createWriteStream(tmp, { flags: 'wx' }),
    );
    // Close the unlinked handle before linking back to targetPath so Windows clears any
    // delete-pending directory entry instead of failing with EACCES/EPERM.
    await closeHandle();
    try {
      await link(tmp, targetPath);
      return targetPath;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EACCES' && code !== 'EPERM' && code !== 'EBUSY') {
        throw error;
      }
      const recovery = join(dir, `${basename(targetPath)}.recovered-${randomUUID()}`);
      await link(tmp, recovery);
      return recovery;
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * Restore an archived `.jsonl.gz` back to its exact original path inside a configured Pi root.
 * Verifies SHA-256 and byte length before atomically linking into place without overwriting
 * any existing file at the destination.
 */
export async function restoreArchivedPiFile(options: {
  dataDir: string;
  roots: readonly string[];
  resolvedRoot: string;
  filePath: string;
  archive: ArchivedPiFileMeta;
}): Promise<{ configuredRoot: string; identity: string }> {
  const { dataDir, roots, resolvedRoot, filePath, archive } = options;
  if (!isValidArchiveName(archive.archiveName)) {
    throw new Error('Invalid trash archive file name');
  }
  const matchedRoot = await resolveConfiguredRoot(roots, resolvedRoot);
  if (!matchedRoot) {
    throw new Error('Original Pi sync root is not configured or inaccessible; cannot restore file');
  }
  if (!filePath.toLowerCase().endsWith('.jsonl')) {
    throw new Error('Restore target is not a .jsonl file; refusing to restore');
  }
  const resolvedTarget = resolve(filePath);
  if (!isInsideRoot(matchedRoot.resolvedRoot, resolvedTarget)) {
    throw new Error('Restore path is outside the original Pi sync root');
  }

  const archivePath = join(piTrashDir(dataDir), archive.archiveName);
  try {
    const archiveStat = await lstat(archivePath);
    if (!archiveStat.isFile()) throw new Error('Trash archive file is missing');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error('Pi archive file in trash is missing or expired');
    throw error;
  }

  const targetDir = dirname(resolvedTarget);
  await mkdir(targetDir, { recursive: true });
  const actualDir = await realpath(targetDir);
  if (
    actualDir !== matchedRoot.resolvedRoot &&
    !isInsideRoot(matchedRoot.resolvedRoot, actualDir)
  ) {
    throw new Error('Target parent directory escapes via symlink; refusing to restore');
  }

  const exists = await lstat(resolvedTarget).then(
    () => true,
    (error) => (error as NodeJS.ErrnoException).code !== 'ENOENT',
  );
  if (exists) {
    throw new Error('A Pi session file already exists at the original path; refusing to overwrite');
  }

  const tmpPath = join(actualDir, `.loom-restore-${randomUUID()}.tmp`);
  const hash = createHash('sha256');
  let restoredBytes = 0;
  const verifyTap = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      restoredBytes += chunk.length;
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(
      createReadStream(archivePath),
      createGunzip(),
      verifyTap,
      createWriteStream(tmpPath, { flags: 'wx' }),
    );
    const actualSha = hash.digest('hex');
    if (actualSha !== archive.sha256 || restoredBytes !== archive.originalBytes) {
      throw new Error('Trash archive verification failed; restore aborted');
    }
    try {
      await link(tmpPath, resolvedTarget);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        throw new Error(
          'A Pi session file already exists at the original path; refusing to overwrite',
        );
      }
      throw error;
    } finally {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
    const finalStat = await lstat(resolvedTarget, { bigint: true });
    return {
      configuredRoot: matchedRoot.configuredRoot,
      identity: fileIdentity(finalStat),
    };
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function removeArchivedPiFile(dataDir: string, archiveName: string): Promise<void> {
  if (!isValidArchiveName(archiveName)) return;
  await rm(join(piTrashDir(dataDir), archiveName), { force: true }).catch(() => {});
}
