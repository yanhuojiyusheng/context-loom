import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkRepoGuards,
  findCaseCollisions,
  hasCrlfInTextBuffer,
} from '../scripts/check-repo-guards.ts';
import { classifyChanges, isDocsOnlyPath } from '../scripts/ci/classify-changes.ts';
import { evaluateRequiredResults } from '../scripts/ci/required-results.ts';
import { parseSliceSpec, selectSliceFiles } from '../scripts/test.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workflowsDir = join(root, '.github', 'workflows');
const actionsDir = join(root, '.github', 'actions');

function parseTopLevelJobs(yaml: string): Map<string, string> {
  const jobs = new Map<string, string>();
  const lines = yaml.split(/\r?\n/);
  let inJobs = false;
  let currentJob: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentJob) jobs.set(currentJob, currentLines.join('\n'));
    currentJob = null;
    currentLines = [];
  };

  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (inJobs && /^\S/.test(line) && !line.startsWith('#')) {
      flush();
      inJobs = false;
      continue;
    }
    if (!inJobs) continue;
    const jobMatch = /^ {2}([a-zA-Z0-9_-]+):\s*(?:#.*)?$/.exec(line);
    if (jobMatch) {
      flush();
      currentJob = jobMatch[1] as string;
      continue;
    }
    if (currentJob) currentLines.push(line);
  }
  flush();
  return jobs;
}

test('scripts/test.ts slicing parses valid specs and rejects invalid ones', () => {
  assert.deepEqual(parseSliceSpec('1/3'), { index: 1, total: 3 });
  assert.deepEqual(parseSliceSpec(' 2/2 '), { index: 2, total: 2 });
  assert.throws(() => parseSliceSpec('0/3'), /1 <= index <= total/);
  assert.throws(() => parseSliceSpec('4/3'), /1 <= index <= total/);
  assert.throws(() => parseSliceSpec('1/0'), /1 <= index <= total/);
  assert.throws(() => parseSliceSpec('abc'), /expects <index>\/<total>/);
  assert.throws(() => parseSliceSpec(undefined), /expects <index>\/<total>/);
});

test('selectSliceFiles partitions files disjointly, completely, deterministically, and balanced by weight', () => {
  const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.ts'].map(
    (name) => join(root, 'tests', name),
  );
  const weights: Record<string, number> = {
    [files[0] as string]: 100,
    [files[1] as string]: 90,
    [files[2] as string]: 50,
    [files[3] as string]: 40,
    [files[4] as string]: 20,
    [files[5] as string]: 10,
  };
  const weightOf = (file: string) => weights[file] ?? 0;

  const s1 = selectSliceFiles(files, { index: 1, total: 3 }, weightOf);
  const s2 = selectSliceFiles(files, { index: 2, total: 3 }, weightOf);
  const s3 = selectSliceFiles(files, { index: 3, total: 3 }, weightOf);

  // Union covers every file exactly once.
  const combined = [...s1, ...s2, ...s3];
  assert.equal(combined.length, files.length);
  assert.equal(new Set(combined).size, files.length);

  // Order of input does not affect deterministic partition.
  const reversed = [...files].reverse();
  assert.deepEqual(selectSliceFiles(reversed, { index: 1, total: 3 }, weightOf), s1);
  assert.deepEqual(selectSliceFiles(reversed, { index: 2, total: 3 }, weightOf), s2);
  assert.deepEqual(selectSliceFiles(reversed, { index: 3, total: 3 }, weightOf), s3);

  // LPT balance: total weight 310 across 3 bins -> each bin within [90, 110].
  for (const bin of [s1, s2, s3]) {
    const sum = bin.reduce((acc, file) => acc + weightOf(file), 0);
    assert.ok(sum >= 90 && sum <= 110, `expected balanced bin weight, got ${sum}`);
  }
});

test('classify-changes fails open on non-PR, empty diffs, and workflow edits; skips code lane on docs-only PRs', () => {
  assert.equal(isDocsOnlyPath('docs/guide.md'), true);
  assert.equal(isDocsOnlyPath('docs/zh-CN/guide.md'), true);
  assert.equal(isDocsOnlyPath('README.md'), true);
  assert.equal(isDocsOnlyPath('README.zh-CN.md'), true);
  assert.equal(isDocsOnlyPath('AGENTS.md'), true);
  assert.equal(isDocsOnlyPath('CONTRIBUTING.md'), true);
  assert.equal(isDocsOnlyPath('CHANGELOG.md'), true);
  assert.equal(isDocsOnlyPath('LICENSE'), true);
  assert.equal(isDocsOnlyPath('src/server.ts'), false);
  assert.equal(isDocsOnlyPath('.github/workflows/check.yml'), false);
  assert.equal(isDocsOnlyPath('scripts/check-docs-i18n.ts'), false);

  assert.equal(
    classifyChanges({ eventName: 'pull_request', changedFiles: ['docs/setup.md', 'CHANGELOG.md'] })
      .code,
    false,
  );
  assert.equal(
    classifyChanges({
      eventName: 'pull_request',
      changedFiles: ['docs/setup.md', '.github/workflows/check.yml'],
    }).code,
    true,
  );
  assert.equal(classifyChanges({ eventName: 'pull_request', changedFiles: [] }).code, true);
  assert.equal(classifyChanges({ eventName: 'pull_request', changedFiles: null }).code, true);
  assert.equal(classifyChanges({ eventName: 'push', changedFiles: ['docs/setup.md'] }).code, true);
  assert.equal(
    classifyChanges({ eventName: 'workflow_dispatch', changedFiles: ['docs/setup.md'] }).code,
    true,
  );
});

test('required-results enforces strict code jobs when codeLane=true and allows skipped test jobs on docs-only PRs', () => {
  const allGreen = {
    detect: { result: 'success' },
    guards: { result: 'success' },
    'test-linux': { result: 'success' },
    'test-os': { result: 'success' },
    'test-macos': { result: 'success' },
    'test-arm': { result: 'success' },
  };
  assert.equal(evaluateRequiredResults(allGreen, true).ok, true);

  const docsSkipped = {
    detect: { result: 'success' },
    guards: { result: 'success' },
    'test-linux': { result: 'skipped' },
    'test-os': { result: 'skipped' },
    'test-macos': { result: 'skipped' },
    'test-arm': { result: 'skipped' },
  };
  assert.equal(evaluateRequiredResults(docsSkipped, false).ok, true);
  assert.equal(evaluateRequiredResults(docsSkipped, true).ok, false);

  const failedGuards = {
    ...docsSkipped,
    guards: { result: 'failure' },
  };
  assert.equal(evaluateRequiredResults(failedGuards, false).ok, false);

  const cancelledOs = {
    ...allGreen,
    'test-os': { result: 'cancelled' },
  };
  assert.equal(evaluateRequiredResults(cancelledOs, true).ok, false);
});

test('repo guards detect case collisions, CRLF text files, and oversized blobs while passing on current repo', async () => {
  assert.equal(findCaseCollisions(['docs/Readme.md', 'docs/readme.md']).length, 1);
  assert.equal(findCaseCollisions(['src/a.ts', 'src/b.ts']).length, 0);
  assert.equal(hasCrlfInTextBuffer(Buffer.from('hello\r\nworld\r\n')), true);
  assert.equal(hasCrlfInTextBuffer(Buffer.from('hello\nworld\n')), false);
  assert.equal(hasCrlfInTextBuffer(Buffer.from([0x89, 0x50, 0x00, 0x0d, 0x0a])), false);

  const dir = await mkdtemp(join(tmpdir(), 'loom-repo-guards-'));
  try {
    await writeFile(join(dir, 'ok.ts'), 'export const ok = true;\n');
    await writeFile(join(dir, 'bad.ts'), 'export const bad = true;\r\n');
    await writeFile(join(dir, 'big.bin'), Buffer.alloc(128, 0));
    const issues = checkRepoGuards(dir, ['ok.ts', 'bad.ts', 'big.bin'], 64);
    assert.deepEqual(
      issues.map((issue) => `${issue.kind}:${issue.path}`),
      ['crlf:bad.ts', 'blob-size:big.bin'],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Current workspace itself must be clean.
  assert.deepEqual(checkRepoGuards(root), []);
});

test('GitHub Actions workflows follow SHA pinning, minimal permissions, timeouts, concurrency, and clean-worktree rules', () => {
  const workflowFiles = readdirSync(workflowsDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  assert.ok(workflowFiles.length >= 3, 'expected check.yml, docs.yml, and release.yml');

  const actionFiles: string[] = [];
  for (const entry of readdirSync(actionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(actionsDir, entry.name, 'action.yml');
    actionFiles.push(candidate);
  }

  const allYamlFiles = [
    ...workflowFiles.map((name) => ({
      label: `.github/workflows/${name}`,
      path: join(workflowsDir, name),
    })),
    ...actionFiles.map((path) => ({ label: path.slice(root.length + 1), path })),
  ];

  // 1. Every external `uses:` must be pinned to a 40-char commit SHA; no `secrets: inherit`.
  for (const { label, path } of allYamlFiles) {
    const content = readFileSync(path, 'utf8');
    assert.doesNotMatch(
      content,
      /^\s*secrets:\s*inherit\b/m,
      `${label} must not use secrets: inherit`,
    );
    for (const match of content.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
      const ref = match[1] as string;
      if (ref.startsWith('./')) continue;
      assert.match(
        ref,
        /^[^@]+@[0-9a-f]{40}$/,
        `${label} must pin external action "${ref}" to a 40-char commit SHA`,
      );
    }
  }

  // 2. Every workflow declares permissions and every job declares timeout-minutes.
  for (const name of workflowFiles) {
    const content = readFileSync(join(workflowsDir, name), 'utf8');
    assert.match(content, /^permissions:\s*$/m, `${name} must declare explicit permissions`);
    const jobs = parseTopLevelJobs(content);
    assert.ok(jobs.size > 0, `${name} must declare at least one job`);
    for (const [jobId, body] of jobs) {
      assert.match(
        body,
        /^\s{4}timeout-minutes:\s*\d+/m,
        `${name} job "${jobId}" must declare timeout-minutes`,
      );
    }
  }

  // 3. Check workflow invariants: read-only permissions, PR-only cancellation, clean worktree,
  //    and single aggregate gate covering every test/guard job.
  const checkYaml = readFileSync(join(workflowsDir, 'check.yml'), 'utf8');
  assert.doesNotMatch(checkYaml, /write\b/, 'check.yml must remain read-only');
  assert.match(
    checkYaml,
    /cancel-in-progress:\s*\$\{\{\s*github\.event_name == 'pull_request'\s*\}\}/,
    'check.yml must only cancel pull_request runs, never pushes to main',
  );
  const checkJobs = parseTopLevelJobs(checkYaml);
  for (const jobId of ['guards', 'test-linux', 'test-os', 'test-macos', 'test-arm', 'coverage']) {
    const body = checkJobs.get(jobId);
    assert.ok(body, `check.yml missing expected job "${jobId}"`);
    assert.match(
      body,
      /uses:\s*\.\/\.github\/actions\/check-clean-worktree\s*$/m,
      `check.yml job "${jobId}" must end with check-clean-worktree`,
    );
  }
  const gateBody = checkJobs.get('all-checks-pass');
  assert.ok(gateBody, 'check.yml must define all-checks-pass gate job');
  for (const required of ['detect', 'guards', 'test-linux', 'test-os', 'test-macos', 'test-arm']) {
    assert.match(
      gateBody,
      new RegExp(`^\\s+-\\s+${required}\\s*$`, 'm'),
      `all-checks-pass must depend on "${required}"`,
    );
  }

  // 4. Release workflow never cancels in-flight releases and checks clean worktree before publish.
  const releaseYaml = readFileSync(join(workflowsDir, 'release.yml'), 'utf8');
  assert.match(
    releaseYaml,
    /cancel-in-progress:\s*false/,
    'release.yml must never cancel releases',
  );
  const releaseCleanIdx = releaseYaml.indexOf('./.github/actions/check-clean-worktree');
  const publishIdx = releaseYaml.indexOf('npm publish');
  assert.ok(
    releaseCleanIdx > 0 && releaseCleanIdx < publishIdx,
    'release.yml must check clean worktree before npm publish',
  );
});
