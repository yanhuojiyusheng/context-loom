import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { TIME_WINDOWED_GOOGLE_MODELS } from '../src/cost.ts';

const execFileAsync = promisify(execFile);
const projectRoot = fileURLToPath(new URL('..', import.meta.url));

test('sync-prices preserves all time-windowed Google base prices and updates other models', async () => {
  const base = await mkdtemp(join(tmpdir(), 'loom-prices-window-'));
  const root = join(base, 'project');
  const script = join(root, 'scripts', 'sync-prices.ts');
  const pricesPath = join(root, 'src', 'prices.json');
  const dataDir = join(base, 'data');
  await mkdir(join(root, 'scripts'), { recursive: true });
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await copyFile(join(projectRoot, 'scripts', 'sync-prices.ts'), script);
  await copyFile(join(projectRoot, 'src', 'prices.json'), pricesPath);

  try {
    const original = JSON.parse(await readFile(pricesPath, 'utf8')) as {
      providers: { google: Record<string, unknown> };
    };
    const protectedBasePrices = new Map<string, unknown>();
    for (const id of TIME_WINDOWED_GOOGLE_MODELS) {
      const rates = original.providers.google[id];
      assert.ok(rates, `prices.json is missing time-windowed Google model ${id}`);
      protectedBasePrices.set(id, rates);
    }

    const replacement = { input: 99, output: 99, cacheRead: 99, cacheWrite: 99 };
    const updatedRates = { input: 7, output: 8, cacheRead: 9, cacheWrite: 10 };
    const updatableId = 'gemini-2.5-flash';
    const apiModels: Record<string, { id: string; cost: typeof replacement }> = {};
    for (const id of TIME_WINDOWED_GOOGLE_MODELS) {
      apiModels[`chat:${id}`] = { id, cost: replacement };
    }
    apiModels[`chat:${updatableId}`] = { id: updatableId, cost: updatedRates };
    await writeFile(
      join(dataDir, 'google.json'),
      JSON.stringify({ 'google-generative-ai': apiModels }),
      'utf8',
    );

    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const { stdout } = await execFileAsync(process.execPath, [script, dataDir], {
      cwd: root,
      env,
      encoding: 'utf8',
    });
    assert.match(stdout, /^Synced src\/prices\.json:/);

    const synced = JSON.parse(await readFile(pricesPath, 'utf8')) as {
      providers: { google: Record<string, unknown> };
    };
    for (const [id, rates] of protectedBasePrices) {
      assert.deepEqual(
        synced.providers.google[id],
        rates,
        `time-windowed Google base price changed for ${id}`,
      );
    }
    assert.deepEqual(synced.providers.google[updatableId], updatedRates);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
