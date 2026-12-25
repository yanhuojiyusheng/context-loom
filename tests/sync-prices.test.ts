import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { projectRoot } from '../src/service.ts';

const execFileAsync = promisify(execFile);

test('sync-prices resolves prices.json when the project path contains spaces', async () => {
  const base = await mkdtemp(join(tmpdir(), 'loom-prices-'));
  const root = join(base, 'a b');
  const script = join(root, 'scripts', 'sync-prices.ts');
  const prices = join(root, 'src', 'prices.json');
  const dataDir = join(base, 'data');
  await mkdir(join(root, 'scripts'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await copyFile(join(projectRoot, 'scripts', 'sync-prices.ts'), script);
  await copyFile(join(projectRoot, 'src', 'prices.json'), prices);
  const before = await readFile(prices, 'utf8');
  try {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const { stdout } = await execFileAsync(process.execPath, [script, dataDir], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
    assert.match(stdout, /^Synced src\/prices\.json:/);
    assert.equal(await readFile(prices, 'utf8'), before);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
