import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const MAX_TRACKED_BLOB_BYTES = 1024 * 1024; // 1 MiB
const CRLF_ALLOWED_EXTENSIONS = new Set(['.bat', '.cmd', '.ps1']);

export interface RepoGuardIssue {
  kind: 'case-collision' | 'crlf' | 'blob-size';
  path: string;
  detail: string;
}

export function findCaseCollisions(paths: readonly string[]): RepoGuardIssue[] {
  const seen = new Map<string, string>();
  const issues: RepoGuardIssue[] = [];
  for (const rel of paths) {
    const key = rel.toLowerCase();
    const prev = seen.get(key);
    if (prev !== undefined && prev !== rel) {
      issues.push({
        kind: 'case-collision',
        path: rel,
        detail: `collides case-insensitively with ${prev}`,
      });
    } else {
      seen.set(key, rel);
    }
  }
  return issues;
}

export function hasCrlfInTextBuffer(buf: Buffer): boolean {
  // Binary files contain NUL bytes and are skipped.
  if (buf.includes(0)) return false;
  return buf.includes(Buffer.from('\r\n'));
}

export function checkRepoGuards(
  repoRoot: string = root,
  trackedPaths?: readonly string[],
  maxBlobBytes: number = MAX_TRACKED_BLOB_BYTES,
): RepoGuardIssue[] {
  const paths =
    trackedPaths ??
    execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot })
      .toString('utf8')
      .split('\0')
      .filter(Boolean);

  const issues: RepoGuardIssue[] = [...findCaseCollisions(paths)];

  for (const rel of paths) {
    const abs = join(repoRoot, rel);
    let size: number;
    try {
      size = statSync(abs).size;
    } catch {
      // Skip deleted-in-worktree files during local runs.
      continue;
    }
    if (size > maxBlobBytes) {
      issues.push({
        kind: 'blob-size',
        path: rel,
        detail: `${size} bytes exceeds ${maxBlobBytes}-byte limit`,
      });
    }
    if (CRLF_ALLOWED_EXTENSIONS.has(extname(rel).toLowerCase())) continue;
    const buf = readFileSync(abs);
    if (hasCrlfInTextBuffer(buf)) {
      issues.push({
        kind: 'crlf',
        path: rel,
        detail: 'contains CRLF (\\r\\n) line endings; use LF',
      });
    }
  }
  return issues;
}

function canonical(file: string): string {
  const abs = resolve(file);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  canonical(process.argv[1]) === canonical(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const issues = checkRepoGuards(root);
  if (issues.length > 0) {
    for (const issue of issues) {
      process.stderr.write(`FAIL [${issue.kind}] ${issue.path}: ${issue.detail}\n`);
    }
    process.stderr.write(`Repo guards failed with ${issues.length} issue(s).\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(
      'guards:check ok (no case collisions, CRLF text files, or oversized blobs)\n',
    );
  }
}
