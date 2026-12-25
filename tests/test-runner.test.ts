import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { projectRoot } from '../src/service.ts';

const execFileAsync = promisify(execFile);
const runner = join(projectRoot, 'scripts', 'test.ts');

async function runRunner(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [runner, ...args], {
      cwd: projectRoot,
      env,
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

test('default test runner outputs only a one-line summary on pass and suppresses passing logs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-runner-pass-'));
  const file = join(dir, 'ok.test.ts');
  await writeFile(
    file,
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('alpha passes quietly', () => { console.log('NOISY_PASS_LOG'); assert.equal(1 + 1, 2); });",
      "test('beta passes quietly', () => { console.error('NOISY_PASS_ERR'); assert.ok(true); });",
    ].join('\n'),
  );
  try {
    const compact = await runRunner([file]);
    assert.equal(compact.code, 0, compact.stderr);
    assert.equal(compact.stderr, '');
    assert.match(
      compact.stdout.trim(),
      /^PASS 2 passed \(0 skipped\) in .+ \[1 files, 1 workers\]$/,
    );
    assert.doesNotMatch(compact.stdout, /alpha passes quietly|NOISY_PASS_LOG|NOISY_PASS_ERR/);

    const verbose = await runRunner(['-v', file]);
    assert.equal(verbose.code, 0, verbose.stderr);
    assert.match(verbose.stdout, /alpha passes quietly/);
    assert.match(verbose.stdout, /beta passes quietly/);
    assert.match(verbose.stdout, /NOISY_PASS_LOG/);
    assert.match(verbose.stdout, /NOISY_PASS_ERR/);

    const filtered = await runRunner(['-t', 'alpha', '-j', '2', file]);
    assert.equal(filtered.code, 0, filtered.stderr);
    assert.match(filtered.stdout.trim(), /^PASS 1 passed \(0 skipped\)/);

    // pnpm may forward the `--` separator; options after it must still be parsed.
    const forwardedVerbose = await runRunner(['--', '-v', file]);
    assert.equal(forwardedVerbose.code, 0, forwardedVerbose.stderr);
    assert.match(forwardedVerbose.stdout, /alpha passes quietly/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('default test runner fails when a suite hook throws', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-runner-suite-'));
  const file = join(dir, 'suite.test.ts');
  await writeFile(
    file,
    [
      "import { after, describe, test } from 'node:test';",
      "describe('suite', () => {",
      "  test('passes', () => {});",
      "  after(() => { throw new Error('suite hook boom'); });",
      '});',
    ].join('\n'),
  );
  try {
    const result = await runRunner([file]);
    assert.equal(result.code, 1);
    assert.match(result.stdout.trim(), /^FAIL 1 failed, 1 passed \(0 skipped\)/);
    assert.match(result.stderr, /suite hook boom/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('default test runner reports suite hook failures alongside test failures and cancellations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-runner-suite-mixed-'));
  const afterFile = join(dir, 'after-fail.test.ts');
  const beforeFile = join(dir, 'before-fail.test.ts');
  await writeFile(
    afterFile,
    [
      "import assert from 'node:assert/strict';",
      "import { after, describe, test } from 'node:test';",
      "describe('suite', () => {",
      "  test('fails', () => { assert.equal(1, 2); });",
      "  after(() => { throw new Error('after hook boom'); });",
      '});',
    ].join('\n'),
  );
  await writeFile(
    beforeFile,
    [
      "import { before, describe, test } from 'node:test';",
      "describe('suite', () => {",
      "  before(() => { throw new Error('before hook boom'); });",
      "  test('cancelled', () => {});",
      '});',
    ].join('\n'),
  );
  try {
    const afterResult = await runRunner([afterFile]);
    assert.equal(afterResult.code, 1);
    assert.match(afterResult.stdout.trim(), /^FAIL 2 failed, 0 passed \(0 skipped\)/);
    assert.match(afterResult.stderr, /1 !== 2/);
    assert.match(afterResult.stderr, /after hook boom/);

    const beforeResult = await runRunner([beforeFile]);
    assert.equal(beforeResult.code, 1);
    assert.match(beforeResult.stdout.trim(), /^FAIL 2 failed, 0 passed \(0 skipped\)/);
    assert.match(beforeResult.stderr, /before hook boom/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('default test runner prints failing test details and captured output only for failed files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-runner-fail-'));
  const okFile = join(dir, 'ok.test.ts');
  const badFile = join(dir, 'bad.test.ts');
  await writeFile(
    okFile,
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('healthy test', () => { console.log('HEALTHY_LOG'); assert.ok(true); });",
    ].join('\n'),
  );
  await writeFile(
    badFile,
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "test('broken test', () => { console.error('BROKEN_DIAG'); assert.equal(2, 3); });",
    ].join('\n'),
  );
  try {
    const alias = join(dir, 'alias-bad.test.ts');
    await symlink(badFile, alias);
    const result = await runRunner(['-j', '2', okFile, alias]);
    assert.equal(result.code, 1);
    assert.match(result.stdout.trim(), /^FAIL 1 failed, 1 passed \(0 skipped\)/);
    assert.match(result.stderr, /broken test/);
    assert.match(result.stderr, /BROKEN_DIAG/);
    assert.doesNotMatch(result.stderr + result.stdout, /healthy test|HEALTHY_LOG/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
