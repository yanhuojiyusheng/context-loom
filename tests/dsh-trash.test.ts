import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { constants, zstdCompressSync } from 'node:zlib';
import {
  archiveAndRemoveDshSessionDir,
  dshTrashDir,
  isDshSessionLocked,
  isValidDshArchiveName,
  removeArchivedDshSessionDir,
  restoreArchivedDshSessionDir,
} from '../src/dsh-trash.ts';

const execFileAsync = promisify(execFile);

describe('dsh-trash', () => {
  it('archives and losslessly restores a DSH session directory in-place', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-trash-'));
    try {
      const dataDir = join(dir, 'data');
      const root = join(dir, 'dsh-sessions');
      const sessionDir = join(root, '--workspace-app--', 'sess-123');
      await mkdir(join(sessionDir, 'meta'), { recursive: true });

      const logPath = join(sessionDir, 'session.v4.jsonl.zstd');
      const logBytes = zstdCompressSync(
        Buffer.from('{"type":"session","version":4,"id":"sess-123","createdAt":1700000000000}\n'),
        { params: { [constants.ZSTD_c_checksumFlag]: 1 } },
      );
      const lockBytes = Buffer.from('');
      const metaBytes = Buffer.from('{"tag":"demo"}', 'utf8');
      await writeFile(logPath, logBytes);
      await writeFile(join(sessionDir, 'session.lock'), lockBytes);
      await writeFile(join(sessionDir, 'meta', 'extra.json'), metaBytes);

      const resolvedRoot = await realpath(root);
      const logStat = await lstat(logPath);
      const expectedIdentity = `${logStat.dev}:${logStat.ino}`;

      const archive = await archiveAndRemoveDshSessionDir({
        dataDir,
        roots: [root],
        resolvedRoot,
        sessionDir,
        expectedFilePath: logPath,
        expectedIdentity,
      });

      assert.equal(isValidDshArchiveName(archive.archiveName), true);
      assert.equal(archive.fileCount, 3);
      assert.equal(existsSync(sessionDir), false);
      assert.equal(existsSync(join(dshTrashDir(dataDir), archive.archiveName)), true);

      const restored = await restoreArchivedDshSessionDir({
        dataDir,
        roots: [root],
        resolvedRoot,
        sessionDir,
        archive,
      });
      assert.equal(restored.fileCount, 3);
      assert.equal(existsSync(sessionDir), true);
      assert.deepEqual(await readFile(logPath), logBytes);
      assert.deepEqual(await readFile(join(sessionDir, 'session.lock')), lockBytes);
      assert.deepEqual(await readFile(join(sessionDir, 'meta', 'extra.json')), metaBytes);

      // Refuses to overwrite an existing directory at destination.
      await assert.rejects(
        () =>
          restoreArchivedDshSessionDir({
            dataDir,
            roots: [root],
            resolvedRoot,
            sessionDir,
            archive,
          }),
        /already exists/i,
      );

      // Removes archive cleanly and ignores invalid archive names.
      await removeArchivedDshSessionDir(dataDir, '../not-allowed');
      assert.equal(existsSync(join(dshTrashDir(dataDir), archive.archiveName)), true);
      await removeArchivedDshSessionDir(dataDir, archive.archiveName);
      assert.equal(existsSync(join(dshTrashDir(dataDir), archive.archiveName)), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses active/locked sessions, identity mismatch, symlinks, and outside-root paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-trash-guard-'));
    try {
      const dataDir = join(dir, 'data');
      const root = join(dir, 'dsh-sessions');
      const sessionDir = join(root, '--proj--', 'sess-guard');
      const outside = join(dir, 'outside');
      await mkdir(sessionDir, { recursive: true });
      await mkdir(outside, { recursive: true });

      const logPath = join(sessionDir, 'session.v4.jsonl');
      await writeFile(logPath, '{"type":"session","version":4,"id":"sess-guard","createdAt":1}\n');
      const resolvedRoot = await realpath(root);

      // Active/locked check blocks deletion without removing original.
      await assert.rejects(
        () =>
          archiveAndRemoveDshSessionDir({
            dataDir,
            roots: [root],
            resolvedRoot,
            sessionDir,
            checkLocked: async () => true,
          }),
        /active or locked/i,
      );
      assert.equal(existsSync(sessionDir), true);

      // Identity mismatch blocks deletion.
      await assert.rejects(
        () =>
          archiveAndRemoveDshSessionDir({
            dataDir,
            roots: [root],
            resolvedRoot,
            sessionDir,
            expectedFilePath: logPath,
            expectedIdentity: '0:0',
          }),
        /replaced or rewritten/i,
      );

      // Outside root blocks deletion.
      await assert.rejects(
        () =>
          archiveAndRemoveDshSessionDir({
            dataDir,
            roots: [root],
            resolvedRoot,
            sessionDir: outside,
          }),
        /outside the configured DSH sync root/i,
      );

      // Symlink inside session dir blocks archiving.
      await symlink(outside, join(sessionDir, 'bad-link'));
      await assert.rejects(
        () =>
          archiveAndRemoveDshSessionDir({
            dataDir,
            roots: [root],
            resolvedRoot,
            sessionDir,
          }),
        /symlink/i,
      );
      await rm(join(sessionDir, 'bad-link'));

      // Tampered archive fails SHA-256 verification on restore.
      const archive = await archiveAndRemoveDshSessionDir({
        dataDir,
        roots: [root],
        resolvedRoot,
        sessionDir,
      });
      await assert.rejects(
        () =>
          restoreArchivedDshSessionDir({
            dataDir,
            roots: [root],
            resolvedRoot,
            sessionDir,
            archive: { ...archive, sha256: '0'.repeat(64) },
          }),
        /verification failed/i,
      );
      assert.equal(existsSync(sessionDir), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('detects unlocked and missing session.lock cleanly, and detects real flock on Linux when available', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-lock-'));
    try {
      assert.equal(await isDshSessionLocked(dir), false);
      const lockPath = join(dir, 'session.lock');
      await writeFile(lockPath, '');
      assert.equal(await isDshSessionLocked(dir), false);

      if (process.platform === 'linux') {
        const hasFlock = await execFileAsync('which', ['flock'])
          .then(() => true)
          .catch(() => false);
        if (hasFlock) {
          const holder = spawn(
            'flock',
            [
              '-x',
              lockPath,
              process.execPath,
              '-e',
              "console.log('LOCKED'); process.stdin.resume();",
            ],
            { stdio: ['pipe', 'pipe', 'ignore'] },
          );
          const holderExited = once(holder, 'exit').catch(() => undefined);
          try {
            await new Promise<void>((resolveReady, rejectReady) => {
              holder.stdout.on('data', (chunk: Buffer) => {
                if (chunk.toString('utf8').includes('LOCKED')) resolveReady();
              });
              holder.once('error', rejectReady);
              holder.once('exit', () => rejectReady(new Error('flock exited early')));
            });
            assert.equal(await isDshSessionLocked(dir), true);
          } finally {
            holder.stdin.end();
            const killFallback = setTimeout(() => {
              if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
            }, 2000);
            killFallback.unref();
            await holderExited;
            clearTimeout(killFallback);
          }
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
