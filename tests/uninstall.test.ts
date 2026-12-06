import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installPi } from '../src/install.ts';
import { projectRoot } from '../src/service.ts';

test('uninstall removes only the managed shim and succeeds again without starting a service', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-uninstall-'));
  try {
    const target = await installPi(join(projectRoot, 'extensions/pi.ts'), root);
    const other = join(root, 'extensions/other.ts');
    writeFileSync(other, 'user extension');
    const run = () =>
      spawnSync(process.execPath, [join(projectRoot, 'src/cli.ts'), 'uninstall', 'pi'], {
        env: { ...process.env, PI_CODING_AGENT_DIR: root, LOOM_URL: 'invalid' },
        encoding: 'utf8',
      });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(existsSync(target), false);
    assert.equal(readFileSync(other, 'utf8'), 'user extension');
    assert.equal(run().status, 0);
    writeFileSync(target, '// Managed by Context Loom impostor\nuser content');
    assert.notEqual(run().status, 0);
    assert.equal(readFileSync(target, 'utf8'), '// Managed by Context Loom impostor\nuser content');
    // A symlink pointing at a managed-looking file must never be unlinked.
    rmSync(target);
    const outside = join(root, 'outside.ts');
    writeFileSync(outside, '// Managed by Context Loom\nexport default {};\n');
    symlinkSync(outside, target);
    assert.notEqual(run().status, 0);
    assert.equal(existsSync(outside), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
