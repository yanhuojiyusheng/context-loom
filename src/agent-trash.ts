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
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import type { KnownAgentId } from './agent-registry.ts';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export interface ArchivedLocalMeta {
  kind: 'file' | 'dir' | 'deferred';
  archiveName: string;
  sha256: string;
  fileCount: number;
  originalBytes: number;
  compressedBytes: number;
}

interface ArchivedFileEntry {
  relPath: string;
  mode: number;
  bytes: number;
  sha256: string;
  dataBase64: string;
}

interface ArchivedLocalBundle {
  version: 1;
  kind: 'file' | 'dir';
  files: ArchivedFileEntry[];
}

const AGENT_ARCHIVE_NAME_RE = /^[a-f0-9-]{36}\.[a-z0-9-]+-trash\.json\.gz$/;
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

export function agentTrashDir(dataDir: string, agent: KnownAgentId): string {
  if (agent === 'dsh') return join(resolve(dataDir), 'dsh-trash');
  return join(resolve(dataDir), 'agent-trash', agent);
}

export function isValidAgentArchiveName(name: string): boolean {
  return AGENT_ARCHIVE_NAME_RE.test(name);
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
    throw new Error('Agent session directory nesting exceeds safety limit; refusing to archive');
  }
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error(
        `Agent session directory contains a symlink (${entry.name}); refusing to archive`,
      );
    }
    const absPath = join(currentDir, entry.name);
    const info = await lstat(absPath);
    if (info.isSymbolicLink()) {
      throw new Error(
        `Agent session directory contains a symlink (${entry.name}); refusing to archive`,
      );
    }
    if (info.isDirectory()) {
      await collectRegularFiles(baseDir, absPath, depth + 1, out);
      continue;
    }
    if (!info.isFile()) {
      throw new Error(
        `Agent session directory contains a non-regular entry (${entry.name}); refusing to archive`,
      );
    }
    const relPath = relative(baseDir, absPath).split(sep).join('/');
    if (!relPath || relPath.startsWith('..') || isAbsolute(relPath)) {
      throw new Error('Invalid relative path inside agent session directory');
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

/**
 * Safely archive a single local agent session file into `<dataDir>/agent-trash/<agent>/`
 * with SHA-256 verification and root confinement, then remove the original file.
 * Refuses symlinks, files outside configured roots, locked sessions, and mid-archive changes.
 */
export async function archiveAndRemoveAgentFile(options: {
  agent: KnownAgentId;
  dataDir: string;
  roots: readonly string[];
  resolvedRoot: string;
  filePath: string;
  expectedIdentity?: string | null;
  checkLocked?: (filePath: string) => Promise<boolean>;
}): Promise<ArchivedLocalMeta> {
  const { agent, dataDir, roots, resolvedRoot, filePath, expectedIdentity, checkLocked } = options;

  const matchedRoot = await resolveConfiguredRoot(roots, resolvedRoot);
  if (!matchedRoot) {
    throw new Error(
      `Sync root for ${agent} is not configured or has changed; refusing to delete session`,
    );
  }

  let fileStat: Awaited<ReturnType<typeof lstat>>;
  try {
    fileStat = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Session file for ${agent} no longer exists`);
    }
    throw error;
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error(`Target is not a regular ${agent} session file; refusing to delete`);
  }

  const actualFile = await realpath(filePath);
  if (!isInsideRoot(matchedRoot.resolvedRoot, actualFile)) {
    throw new Error(`Session file for ${agent} is outside the configured sync root`);
  }
  if (checkLocked && (await checkLocked(actualFile))) {
    throw new Error(
      `Session for ${agent} is currently active or locked by another process; refusing to delete`,
    );
  }
  if (expectedIdentity && fileIdentity(fileStat) !== expectedIdentity) {
    throw new Error(`Session file for ${agent} was replaced or rewritten; not removing it`);
  }

  let rawBytes: Buffer;
  let beforeStat: Awaited<ReturnType<typeof stat>>;
  const handle = await open(actualFile, constants.O_RDONLY | SAFE_OPEN_FLAGS);
  try {
    beforeStat = await handle.stat();
    if (
      !beforeStat.isFile() ||
      fileIdentity(beforeStat) !== fileIdentity(fileStat) ||
      beforeStat.size !== fileStat.size ||
      beforeStat.mtimeMs !== fileStat.mtimeMs
    ) {
      throw new Error(`Session file for ${agent} changed during archiving; removal cancelled`);
    }
    rawBytes = await handle.readFile();
    if (rawBytes.length !== beforeStat.size) {
      throw new Error(`Session file for ${agent} changed during archiving; removal cancelled`);
    }
  } finally {
    await handle.close();
  }

  const entry: ArchivedFileEntry = {
    relPath: basename(actualFile),
    mode: beforeStat.mode & 0o777,
    bytes: rawBytes.length,
    sha256: createHash('sha256').update(rawBytes).digest('hex'),
    dataBase64: rawBytes.toString('base64'),
  };
  const bundle: ArchivedLocalBundle = { version: 1, kind: 'file', files: [entry] };
  const payload = Buffer.from(JSON.stringify(bundle), 'utf8');
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  const compressed = await gzipAsync(payload, { level: 6 });

  const trashDir = agentTrashDir(dataDir, agent);
  await mkdir(trashDir, { recursive: true });
  const archiveName = `${randomUUID()}.${agent}-trash.json.gz`;
  const archivePath = join(trashDir, archiveName);
  const tmpPath = `${archivePath}.tmp`;

  try {
    await writeFile(tmpPath, compressed, { flag: 'wx' });

    if (checkLocked && (await checkLocked(actualFile))) {
      throw new Error(`Session for ${agent} became active during archiving; removal cancelled`);
    }
    const postStat = await lstat(actualFile);
    if (
      !postStat.isFile() ||
      postStat.isSymbolicLink() ||
      fileIdentity(postStat) !== fileIdentity(beforeStat) ||
      postStat.size !== beforeStat.size ||
      postStat.mtimeMs !== beforeStat.mtimeMs ||
      postStat.ctimeMs !== beforeStat.ctimeMs
    ) {
      throw new Error(`Session file for ${agent} changed during archiving; removal cancelled`);
    }

    await rename(tmpPath, archivePath);
    try {
      await unlink(actualFile);
    } catch (error) {
      await rm(archivePath, { force: true }).catch(() => {});
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        throw new Error(
          `Session file for ${agent} is in use by another process or cannot be deleted; original kept`,
        );
      }
      throw error;
    }

    const archiveStat = await stat(archivePath);
    return {
      kind: 'file',
      archiveName,
      sha256: payloadSha,
      fileCount: 1,
      originalBytes: payload.length,
      compressedBytes: archiveStat.size,
    };
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * Restore an archived single-file agent session back to its exact original path inside a
 * configured sync root, verifying SHA-256 and refusing to overwrite an existing file.
 */
export async function restoreArchivedAgentFile(options: {
  agent: KnownAgentId;
  dataDir: string;
  roots: readonly string[];
  resolvedRoot: string;
  filePath: string;
  archive: ArchivedLocalMeta;
}): Promise<{ configuredRoot: string; fileCount: number }> {
  const { agent, dataDir, roots, resolvedRoot, filePath, archive } = options;
  if (archive.kind !== 'file' || !isValidAgentArchiveName(archive.archiveName)) {
    throw new Error(`Invalid ${agent} trash archive metadata`);
  }
  const matchedRoot = await resolveConfiguredRoot(roots, resolvedRoot);
  if (!matchedRoot) {
    throw new Error(
      `Original ${agent} sync root is not configured or inaccessible; cannot restore`,
    );
  }
  const { canonicalTarget } = canonicalizeRestoreTarget(
    matchedRoot,
    filePath,
    `Restore path is outside the original ${agent} sync root`,
  );

  const archivePath = join(agentTrashDir(dataDir, agent), archive.archiveName);
  try {
    const info = await lstat(archivePath);
    if (!info.isFile()) throw new Error(`Trash archive file for ${agent} is missing`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Archive file for ${agent} in trash is missing or expired`);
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
      `A ${agent} session file already exists at the original path; refusing to overwrite`,
    );
  }

  const compressed = await readFile(archivePath);
  const payload = await gunzipAsync(compressed);
  const actualSha = createHash('sha256').update(payload).digest('hex');
  if (actualSha !== archive.sha256 || payload.length !== archive.originalBytes) {
    throw new Error(`Trash archive verification failed for ${agent}; restore aborted`);
  }

  let bundle: ArchivedLocalBundle;
  try {
    bundle = JSON.parse(payload.toString('utf8')) as ArchivedLocalBundle;
  } catch {
    throw new Error(`Trash archive payload for ${agent} is corrupt; restore aborted`);
  }
  const entry = bundle?.files?.[0];
  if (bundle?.version !== 1 || bundle.kind !== 'file' || !entry || bundle.files.length !== 1) {
    throw new Error(`Trash archive metadata mismatch for ${agent}; restore aborted`);
  }
  validateSafeRelPath(entry.relPath);
  const rawBytes = Buffer.from(entry.dataBase64, 'base64');
  const fileSha = createHash('sha256').update(rawBytes).digest('hex');
  if (rawBytes.length !== entry.bytes || fileSha !== entry.sha256) {
    throw new Error(`Archived file verification failed for ${entry.relPath}`);
  }

  try {
    await writeFile(finalTarget, rawBytes, {
      flag: 'wx',
      mode: typeof entry.mode === 'number' && entry.mode > 0 ? entry.mode & 0o777 : 0o600,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `A ${agent} session file already exists at the original path; refusing to overwrite`,
      );
    }
    throw error;
  }

  return { configuredRoot: matchedRoot.configuredRoot, fileCount: 1 };
}

/**
 * Safely archive a local agent session directory into `<dataDir>/agent-trash/<agent>/`
 * with per-file + bundle SHA-256 verification and atomic rename before removal.
 */
export async function archiveAndRemoveAgentDir(options: {
  agent: KnownAgentId;
  dataDir: string;
  roots: readonly string[];
  resolvedRoot: string;
  sessionDir: string;
  expectedFilePath?: string | null;
  expectedIdentity?: string | null;
  checkLocked?: (sessionDir: string) => Promise<boolean>;
}): Promise<ArchivedLocalMeta> {
  const {
    agent,
    dataDir,
    roots,
    resolvedRoot,
    sessionDir,
    expectedFilePath,
    expectedIdentity,
    checkLocked,
  } = options;

  const matchedRoot = await resolveConfiguredRoot(roots, resolvedRoot);
  if (!matchedRoot) {
    throw new Error(
      `Sync root for ${agent} is not configured or has changed; refusing to delete session`,
    );
  }
  let dirStat: Awaited<ReturnType<typeof lstat>>;
  try {
    dirStat = await lstat(sessionDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Session directory for ${agent} no longer exists`);
    }
    throw error;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error(`Target is not a regular ${agent} session directory; refusing to delete`);
  }

  const actualDir = await realpath(sessionDir);
  if (!isInsideRoot(matchedRoot.resolvedRoot, actualDir)) {
    throw new Error(`Session directory for ${agent} is outside the configured sync root`);
  }
  if (checkLocked && (await checkLocked(actualDir))) {
    throw new Error(
      `Session for ${agent} is currently active or locked by another process; refusing to delete`,
    );
  }

  const files: CollectedFile[] = [];
  await collectRegularFiles(actualDir, actualDir, 0, files);
  if (files.length === 0) {
    throw new Error(`Session directory for ${agent} is empty; refusing to archive`);
  }
  if (expectedFilePath && expectedIdentity) {
    const expectedActual = await realpath(expectedFilePath).catch(() => undefined);
    const matchedFile = files.find((f) => f.absPath === expectedActual);
    if (!matchedFile) {
      throw new Error(`Expected ${agent} session file is missing from directory`);
    }
    if (fileIdentity(matchedFile) !== expectedIdentity) {
      throw new Error(`Session file for ${agent} was replaced or rewritten; not removing it`);
    }
  }

  const archivedEntries: ArchivedFileEntry[] = [];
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
        throw new Error(`Session file for ${agent} changed during archiving; removal cancelled`);
      }
      const buf = await handle.readFile();
      if (buf.length !== item.size) {
        throw new Error(`Session file for ${agent} changed during archiving; removal cancelled`);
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

  const bundle: ArchivedLocalBundle = { version: 1, kind: 'dir', files: archivedEntries };
  const payload = Buffer.from(JSON.stringify(bundle), 'utf8');
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  const compressed = await gzipAsync(payload, { level: 6 });

  const trashDir = agentTrashDir(dataDir, agent);
  await mkdir(trashDir, { recursive: true });
  const archiveName = `${randomUUID()}.${agent}-trash.json.gz`;
  const archivePath = join(trashDir, archiveName);
  const tmpPath = `${archivePath}.tmp`;

  try {
    await writeFile(tmpPath, compressed, { flag: 'wx' });
    if (checkLocked && (await checkLocked(actualDir))) {
      throw new Error(`Session for ${agent} became active during archiving; removal cancelled`);
    }
    const postFiles: CollectedFile[] = [];
    await collectRegularFiles(actualDir, actualDir, 0, postFiles);
    if (postFiles.length !== files.length) {
      throw new Error(`Session directory for ${agent} changed during archiving; removal cancelled`);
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
        throw new Error(`Session file for ${agent} changed during archiving; removal cancelled`);
      }
    }

    await rename(tmpPath, archivePath);
    const residueDir = `${actualDir}.loom-deleting-${randomBytes(6).toString('hex')}`;
    try {
      await rename(actualDir, residueDir);
    } catch (error) {
      await rm(archivePath, { force: true }).catch(() => {});
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        throw new Error(
          `Session directory for ${agent} is in use by another process or cannot be deleted; original kept`,
        );
      }
      throw error;
    }

    await rm(residueDir, { recursive: true, force: true }).catch(() => {});
    const archiveStat = await stat(archivePath);
    return {
      kind: 'dir',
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

export async function restoreArchivedAgentDir(options: {
  agent: KnownAgentId;
  dataDir: string;
  roots: readonly string[];
  resolvedRoot: string;
  sessionDir: string;
  archive: ArchivedLocalMeta;
}): Promise<{ configuredRoot: string; fileCount: number }> {
  const { agent, dataDir, roots, resolvedRoot, sessionDir, archive } = options;
  if (archive.kind !== 'dir' || !isValidAgentArchiveName(archive.archiveName)) {
    throw new Error(`Invalid ${agent} trash archive metadata`);
  }
  const matchedRoot = await resolveConfiguredRoot(roots, resolvedRoot);
  if (!matchedRoot) {
    throw new Error(
      `Original ${agent} sync root is not configured or inaccessible; cannot restore`,
    );
  }
  const { canonicalTarget } = canonicalizeRestoreTarget(
    matchedRoot,
    sessionDir,
    `Restore path is outside the original ${agent} sync root`,
  );

  const archivePath = join(agentTrashDir(dataDir, agent), archive.archiveName);
  try {
    const info = await lstat(archivePath);
    if (!info.isFile()) throw new Error(`Trash archive file for ${agent} is missing`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`Archive file for ${agent} in trash is missing or expired`);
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
      `A ${agent} session directory already exists at the original path; refusing to overwrite`,
    );
  }

  const compressed = await readFile(archivePath);
  const payload = await gunzipAsync(compressed);
  const actualSha = createHash('sha256').update(payload).digest('hex');
  if (actualSha !== archive.sha256 || payload.length !== archive.originalBytes) {
    throw new Error(`Trash archive verification failed for ${agent}; restore aborted`);
  }

  let bundle: ArchivedLocalBundle;
  try {
    bundle = JSON.parse(payload.toString('utf8')) as ArchivedLocalBundle;
  } catch {
    throw new Error(`Trash archive payload for ${agent} is corrupt; restore aborted`);
  }
  if (
    bundle?.version !== 1 ||
    bundle.kind !== 'dir' ||
    !Array.isArray(bundle.files) ||
    bundle.files.length !== archive.fileCount
  ) {
    throw new Error(`Trash archive metadata mismatch for ${agent}; restore aborted`);
  }

  const stagingDir = join(
    actualParent,
    `.loom-restore-${randomUUID()}-${randomBytes(4).toString('hex')}`,
  );
  await mkdir(stagingDir, { mode: 0o700 });
  try {
    for (const entry of bundle.files) {
      const segments = validateSafeRelPath(entry.relPath);
      const rawBytes = Buffer.from(entry.dataBase64, 'base64');
      const fileSha = createHash('sha256').update(rawBytes).digest('hex');
      if (rawBytes.length !== entry.bytes || fileSha !== entry.sha256) {
        throw new Error(`Archived file verification failed for ${entry.relPath}`);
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
    const existsNow = await lstat(finalTarget).then(
      () => true,
      (error) => (error as NodeJS.ErrnoException).code !== 'ENOENT',
    );
    if (existsNow) {
      throw new Error(
        `A ${agent} session directory already exists at the original path; refusing to overwrite`,
      );
    }
    await rename(stagingDir, finalTarget);
    return { configuredRoot: matchedRoot.configuredRoot, fileCount: bundle.files.length };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function removeArchivedAgentLocal(
  dataDir: string,
  agent: KnownAgentId,
  archiveName: string,
): Promise<void> {
  if (!isValidAgentArchiveName(archiveName)) return;
  await rm(join(agentTrashDir(dataDir, agent), archiveName), { force: true }).catch(() => {});
}
