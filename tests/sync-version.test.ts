import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promoteChangelog, readRootVersion, syncVersion } from '../scripts/sync-version.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const syncScript = join(root, 'scripts/sync-version.ts');
const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runSync(args: string[]): { ok: boolean; output: string } {
  try {
    const stdout = execFileSync(process.execPath, [syncScript, ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { ok: true, output: stdout };
  } catch (error) {
    const failed = error as Error & { stdout?: string; stderr?: string };
    return { ok: false, output: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
  }
}

function makeFixture(pkgVersion: string, readmeEn: string, readmeZh: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'loom-sync-version-'));
  tmpDirs.push(dir);
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'context-loom', version: pkgVersion }, null, 2),
  );
  writeFileSync(join(dir, 'README.md'), readmeEn, 'utf8');
  writeFileSync(join(dir, 'README.zh-CN.md'), readmeZh, 'utf8');
  return dir;
}

test('repository README.md and README.zh-CN.md stay in sync with package.json', () => {
  const version = readRootVersion(root);
  const result = syncVersion({ root, check: true });
  assert.equal(result.version, version);
  assert.deepEqual(result.drifted, []);
});

test('sync-version detects drift, updates READMEs, stays idempotent, and reports status', () => {
  const dir = makeFixture(
    '1.2.3-rc.1',
    '# Context Loom\n\nStatus: **v0.1.0** — English summary.\n',
    '# Context Loom\n\nStatus: **v0.0.9** — 中文摘要。\n',
  );

  const drift = runSync(['--check', '--root', dir]);
  assert.equal(drift.ok, false);
  assert.match(drift.output, /README\.md/);
  assert.match(drift.output, /README\.zh-CN\.md/);

  const synced = runSync(['--root', dir]);
  assert.equal(synced.ok, true);
  assert.match(synced.output, /synced v1\.2\.3-rc\.1/);
  assert.match(
    readFileSync(join(dir, 'README.md'), 'utf8'),
    /Status: \*\*v1\.2\.3-rc\.1\*\* — English summary\./,
  );
  assert.match(
    readFileSync(join(dir, 'README.zh-CN.md'), 'utf8'),
    /Status: \*\*v1\.2\.3-rc\.1\*\* — 中文摘要。/,
  );

  const checkAfter = runSync(['--check', '--root', dir]);
  assert.equal(checkAfter.ok, true);
  assert.match(checkAfter.output, /v1\.2\.3-rc\.1/);

  const secondSync = runSync(['--root', dir]);
  assert.equal(secondSync.ok, true);
  assert.match(secondSync.output, /already synced/);

  const shownSynced = runSync(['--show', '--root', dir]);
  assert.equal(shownSynced.ok, true);
  assert.equal(
    shownSynced.output.trim(),
    'v1.2.3-rc.1 (package.json, README.md, README.zh-CN.md in sync)',
  );

  writeFileSync(
    join(dir, 'README.md'),
    '# Context Loom\n\nStatus: **v0.1.0** — drifted.\n',
    'utf8',
  );
  const shownDrifted = runSync(['--show', '--root', dir]);
  assert.equal(shownDrifted.ok, true);
  assert.match(shownDrifted.output, /v1\.2\.3-rc\.1 \(package\.json; drift: README\.md=v0\.1\.0/);
});

test('sync-version fails closed when marker is missing or semver is invalid', () => {
  const missingMarker = makeFixture(
    '0.2.0',
    '# Context Loom\n\nNo status badge here.\n',
    'Status: **v0.1.0**\n',
  );
  const resMissing = runSync(['--root', missingMarker]);
  assert.equal(resMissing.ok, false);
  assert.match(resMissing.output, /README\.md/);

  const invalidPkg = makeFixture('not-a-semver', 'Status: **v0.1.0**\n', 'Status: **v0.1.0**\n');
  const resInvalid = runSync(['--root', invalidPkg]);
  assert.equal(resInvalid.ok, false);
  assert.match(resInvalid.output, /Invalid or missing semver/);
});

test('sync-version --changelog promotes non-empty Unreleased entries idempotently', () => {
  const dir = makeFixture('0.2.0', 'Status: **v0.1.2**\n', 'Status: **v0.1.2**\n');
  writeFileSync(
    join(dir, 'CHANGELOG.md'),
    [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      '### New Features',
      '',
      '- **Awesome feature**: does great things.',
      '',
      '## [0.1.2] - 2026-12-23',
      '',
      '### Fixed',
      '',
      '- Previous fix.',
      '',
    ].join('\n'),
    'utf8',
  );

  const promoted = syncVersion({ root: dir, changelog: true, date: '2026-12-24' });
  assert.equal(promoted.changelogStatus, 'promoted');
  assert.ok(promoted.updated.includes('CHANGELOG.md'));

  const after = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
  assert.match(
    after,
    /# Changelog\n\n## \[Unreleased\]\n\n## \[0\.2\.0\] - 2026-12-24\n\n### New Features/,
  );

  // Re-running is idempotent
  assert.equal(
    promoteChangelog({ root: dir, version: '0.2.0', date: '2026-12-25' }),
    'already-present',
  );

  // Empty Unreleased section is left untouched
  const emptyDir = makeFixture('0.3.0', 'Status: **v0.3.0**\n', 'Status: **v0.3.0**\n');
  writeFileSync(
    join(emptyDir, 'CHANGELOG.md'),
    '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-24\n\n- Old\n',
    'utf8',
  );
  assert.equal(
    promoteChangelog({ root: emptyDir, version: '0.3.0', date: '2026-12-25' }),
    'empty-unreleased',
  );
});
