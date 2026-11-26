import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const version = '1.6.1';
const packageName = '@earendil-works/pi-coding-agent';
const dir = await mkdtemp(join(tmpdir(), 'loom-real-pi-'));
try {
  let cli = process.env.PI_CLI;
  if (!cli) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const result = spawnSync(
      npm,
      [
        'install',
        '--prefix',
        dir,
        '--no-save',
        '--no-package-lock',
        '--no-audit',
        '--no-fund',
        `${packageName}@${version}`,
      ],
      { shell: process.platform === 'win32', stdio: 'inherit' },
    );
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'Could not install the pinned Pi version');
    cli = join(dir, 'node_modules', packageName, 'dist', 'bundle', 'cli.js');
  }
  cli = resolve(cli);
  const actual = execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8' }).trim();
  assert.equal(actual, version, 'The real Pi check requires the pinned version');
  console.log(`Real Pi ${actual} · ${process.platform}/${process.arch} · Node ${process.version}`);
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('./e2e-pi.ts', import.meta.url))],
    {
      env: { ...process.env, PI_CLI: cli },
      stdio: 'inherit',
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(dir, { recursive: true, force: true });
}
