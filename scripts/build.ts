import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

for (const dir of ['src', 'extensions', 'web']) {
  rmSync(join(root, 'dist', dir), { recursive: true, force: true });
}

for (const config of ['tsconfig.build.json', 'tsconfig.web.json']) {
  const result = spawnSync(process.execPath, [tsc, '-p', join(root, config)], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

for (const file of ['prices.json', 'PI-PRICE-LICENSE.txt']) {
  const target = join(root, 'dist', 'src', file);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(root, 'src', file), target);
}
