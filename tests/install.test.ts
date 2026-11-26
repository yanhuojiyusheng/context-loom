import assert from 'node:assert/strict';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { installPi } from '../src/install.ts';

const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
const tempDirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'loom-install-'));
  tempDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
});
const makeExtension = (dir: string): string => {
  const file = join(dir, 'dist', 'extensions', 'pi.js');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'export default function pi() {}\n');
  return file;
};

test('installs a loadable shim at the agent extensions path and returns it', async () => {
  const root = tempDir();
  const extensionFile = makeExtension(root);
  const agentDir = join(root, 'agent dir');

  const installed = await installPi(extensionFile, agentDir);

  assert.equal(installed, resolve(join(agentDir, 'extensions', 'context-loom.ts')));
  const shim = readFileSync(installed, 'utf8');
  assert.match(shim, /^\/\/ Managed by Context Loom/);
  assert.ok(
    shim.includes(pathToFileURL(resolve(extensionFile)).href),
    'shim must import the resolved extension file URL',
  );
  const mod = (await import(pathToFileURL(installed).href)) as { default: unknown };
  assert.equal(typeof mod.default, 'function');
});

test('uses PI_CODING_AGENT_DIR when no agent dir is given', async () => {
  const root = tempDir();
  const extensionFile = makeExtension(root);
  const envDir = join(root, 'env agent');
  process.env.PI_CODING_AGENT_DIR = envDir;

  const installed = await installPi(extensionFile);

  assert.equal(installed, resolve(join(envDir, 'extensions', 'context-loom.ts')));
  assert.ok(existsSync(installed));
});

test('reinstalling identical content leaves the file untouched', async () => {
  const root = tempDir();
  const extensionFile = makeExtension(root);
  const agentDir = join(root, 'agent');
  const first = await installPi(extensionFile, agentDir);
  const before = statSync(first).mtimeMs;
  const content = readFileSync(first, 'utf8');

  const second = await installPi(extensionFile, agentDir);

  assert.equal(second, first);
  assert.equal(readFileSync(first, 'utf8'), content);
  assert.equal(statSync(first).mtimeMs, before);
});

test('updates a shim it manages when the extension path changes', async () => {
  const root = tempDir();
  const agentDir = join(root, 'agent');
  const older = makeExtension(join(root, 'older'));
  const newer = makeExtension(join(root, 'newer'));
  await installPi(older, agentDir);

  const installed = await installPi(newer, agentDir);

  const shim = readFileSync(installed, 'utf8');
  assert.ok(shim.includes(pathToFileURL(resolve(newer)).href));
  assert.ok(!shim.includes(pathToFileURL(resolve(older)).href));
});

test('refuses to overwrite an existing file it does not manage', async () => {
  const root = tempDir();
  const extensionFile = makeExtension(root);
  const agentDir = join(root, 'agent');
  const target = join(agentDir, 'extensions', 'context-loom.ts');
  await mkdir(join(agentDir, 'extensions'), { recursive: true });
  await writeFile(target, 'export default "user written";\n');

  await assert.rejects(installPi(extensionFile, agentDir), /refusing to overwrite/i);
  assert.equal(readFileSync(target, 'utf8'), 'export default "user written";\n');
});

test('requires an exact management marker on the first line', async () => {
  const root = tempDir();
  const extensionFile = makeExtension(root);
  const target = join(root, 'extensions', 'context-loom.ts');
  await mkdir(dirname(target));
  const original = '// Managed by Context Loom impostor\nuser extension';
  await writeFile(target, original);
  await assert.rejects(installPi(extensionFile, root), /refusing to overwrite/i);
  assert.equal(await readFile(target, 'utf8'), original);
});

test('refuses a non-regular entry', async () => {
  const root = tempDir();
  const target = join(root, 'extensions', 'context-loom.ts');
  await mkdir(target, { recursive: true });
  assert.ok(statSync(target).isDirectory());
  await assert.rejects(installPi(makeExtension(root), root), /refusing to overwrite/i);
  assert.ok(statSync(target).isDirectory());
});

test('refuses a symlink even when its destination has the management marker', async (t) => {
  const root = tempDir();
  const target = join(root, 'extensions', 'context-loom.ts');
  const destination = join(root, 'user.ts');
  const original = '// Managed by Context Loom\noriginal destination\n';
  await mkdir(dirname(target));
  await writeFile(destination, original);
  try {
    fs.symlinkSync(destination, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.skip('creating symbolic links requires privileges on this host');
    return;
  }
  await assert.rejects(installPi(makeExtension(root), root), /refusing to overwrite/i);
  assert.equal(fs.readlinkSync(target), destination);
  assert.equal(await readFile(destination, 'utf8'), original);
});

test('refuses an entry replaced after the management marker is read', async (t) => {
  const root = tempDir();
  const older = makeExtension(join(root, 'older'));
  const newer = makeExtension(join(root, 'newer'));
  const target = await installPi(older, root);
  const parked = join(root, 'original.ts');
  const original = await readFile(target, 'utf8');
  const replacement = '// Managed by Context Loom\nreplacement file\n';
  let replaced = false;
  const readOriginal = readFileSync;
  const hook = t.mock.method(
    fs,
    'readFileSync',
    (path: fs.PathOrFileDescriptor, options: 'utf8') => {
      const result = readOriginal(path, options);
      if (!replaced && result === original) {
        replaced = true;
        fs.renameSync(target, parked);
        writeFileSync(target, replacement);
      }
      return result;
    },
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(installPi(newer, root), /refusing to overwrite/i);
    assert.equal(replaced, true);
    assert.equal(await readFile(target, 'utf8'), replacement);
    assert.equal(await readFile(parked, 'utf8'), original);
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
});

test('keeps other extensions and settings untouched', async () => {
  const root = tempDir();
  const extensionFile = makeExtension(root);
  const agentDir = join(root, 'agent');
  const extensionsDir = join(agentDir, 'extensions');
  await mkdir(extensionsDir, { recursive: true });
  await writeFile(join(extensionsDir, 'other.ts'), 'export default 1;\n');
  const settings = join(agentDir, 'settings.json');
  await writeFile(settings, '{"theme":"dark"}\n');

  await installPi(extensionFile, agentDir);

  assert.equal(await readFile(join(extensionsDir, 'other.ts'), 'utf8'), 'export default 1;\n');
  assert.equal(await readFile(settings, 'utf8'), '{"theme":"dark"}\n');
  assert.deepEqual((await readdir(extensionsDir)).sort(), ['context-loom.ts', 'other.ts']);
});

test('rejects a missing extension file', async () => {
  const root = tempDir();

  await assert.rejects(installPi(join(root, 'nope', 'pi.js'), join(root, 'agent')), /pi\.js/);
  assert.ok(!existsSync(join(root, 'agent', 'extensions', 'context-loom.ts')));
});

test('concurrent installs converge on one shim without error or stray files', async () => {
  const root = tempDir();
  const extensionFile = makeExtension(root);
  const agentDir = join(root, 'agent');

  const results = await Promise.all(
    Array.from({ length: 8 }, () => installPi(extensionFile, agentDir)),
  );

  assert.equal(new Set(results).size, 1);
  const names = (await readdir(join(agentDir, 'extensions'))).sort();
  assert.deepEqual(names, ['context-loom.ts']);
  assert.ok(
    readFileSync(results[0] as string, 'utf8').includes(pathToFileURL(resolve(extensionFile)).href),
  );
});
