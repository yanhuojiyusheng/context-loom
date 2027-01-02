import { execFileSync } from 'node:child_process';
import { appendFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ChangeLanes {
  code: boolean;
  reason: string;
}

const DOCS_ONLY_EXACT = new Set([
  'README.md',
  'README.zh-CN.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'LICENSE',
]);

export function isDocsOnlyPath(filePath: string): boolean {
  const normalized = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!normalized) return false;
  if (DOCS_ONLY_EXACT.has(normalized)) return true;
  return normalized.startsWith('docs/');
}

/**
 * Fail-open change classifier for CI lanes.
 *
 * - Non-PR events (`push`, `workflow_dispatch`, etc.) always enable `code: true`.
 * - Empty or unavailable diffs fail open (`code: true`).
 * - Any change outside docs/README/CHANGELOG/LICENSE (including `.github/**` or scripts) enables
 *   `code: true`.
 */
export function classifyChanges(options: {
  eventName: string;
  changedFiles: readonly string[] | null;
}): ChangeLanes {
  if (options.eventName !== 'pull_request') {
    return { code: true, reason: `non-PR event (${options.eventName || 'unknown'})` };
  }
  if (!options.changedFiles || options.changedFiles.length === 0) {
    return { code: true, reason: 'empty or unavailable diff (fail-open)' };
  }
  const nonDocs = options.changedFiles.filter((file) => !isDocsOnlyPath(file));
  if (nonDocs.length === 0) {
    return {
      code: false,
      reason: `docs-only diff (${options.changedFiles.length} file(s))`,
    };
  }
  return {
    code: true,
    reason: `${nonDocs.length}/${options.changedFiles.length} file(s) affect code/CI`,
  };
}

function readChangedFilesFromGit(baseSha: string, headSha: string): string[] | null {
  try {
    const args =
      baseSha && headSha
        ? ['diff', '--name-only', `${baseSha}...${headSha}`]
        : ['diff', '--name-only', 'HEAD^1', 'HEAD'];
    const raw = execFileSync('git', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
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
  const eventName = process.env.GITHUB_EVENT_NAME ?? '';
  const baseSha = process.env.PR_BASE_SHA ?? '';
  const headSha = process.env.PR_HEAD_SHA ?? '';
  const changedFiles =
    eventName === 'pull_request' ? readChangedFilesFromGit(baseSha, headSha) : null;
  const lanes = classifyChanges({ eventName, changedFiles });
  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath) {
    appendFileSync(outputPath, `code=${lanes.code ? 'true' : 'false'}\n`, 'utf8');
  }
  process.stdout.write(`detect: code=${lanes.code} (${lanes.reason})\n`);
}
