import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

function linkType(): 'junction' | 'dir' {
  return process.platform === 'win32' ? 'junction' : 'dir';
}

function npmCli(): string {
  const dir = dirname(process.execPath);
  const candidates = [
    join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('Could not locate npm-cli.js next to the Node.js executable');
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  const { port } = address;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitForStatus(
  base: string,
  child: ReturnType<typeof spawn> | undefined,
  output: () => string,
): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 3000; attempt++) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) break;
    try {
      const response = await fetch(`${base}/api/status`);
      if (response.ok) return (await response.json()) as Record<string, unknown>;
    } catch {
      // The listener is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Installed service did not start:\n${output()}`);
}

interface PackResult {
  filename: string;
  files: { path: string }[];
}

function parsePackResult(stdout: string): PackResult {
  const parsed = JSON.parse(stdout.trim()) as
    | PackResult
    | PackResult[]
    | Record<string, PackResult>;
  if (Array.isArray(parsed)) {
    const first = parsed[0];
    if (!first) throw new Error('npm pack returned no results');
    return first;
  }
  if ('files' in parsed) return parsed as PackResult;
  const first = Object.values(parsed)[0];
  if (!first) throw new Error('npm pack returned no results');
  return first;
}

test('packed npm package runs from node_modules without TypeScript type stripping', async () => {
  const sourceExtension = (await import(pathToFileURL(join(root, 'extensions/pi.js')).href)) as {
    default?: unknown;
  };
  assert.equal(typeof sourceExtension.default, 'function', 'source pi extension must load');

  const workspace = mkdtempSync(join(tmpdir(), 'loom-package-'));
  let child: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown> | undefined;
  let installedLauncher: string | undefined;
  let appEnv: NodeJS.ProcessEnv | undefined;
  let output = '';
  try {
    const source = join(workspace, 'source');
    mkdirSync(source);
    for (const dir of ['bin', 'extensions', 'locale', 'src', 'web']) {
      cpSync(join(root, dir), join(source, dir), { recursive: true });
    }
    mkdirSync(join(source, 'scripts'));
    copyFileSync(join(root, 'scripts', 'build.ts'), join(source, 'scripts', 'build.ts'));
    for (const file of [
      'package.json',
      'cordis.patch.yml',
      'icon.svg',
      'tsconfig.json',
      'tsconfig.build.json',
      'tsconfig.web.json',
      'README.md',
      'README.zh-CN.md',
      'CHANGELOG.md',
      'LICENSE',
    ]) {
      copyFileSync(join(root, file), join(source, file));
    }
    symlinkSync(realpathSync(join(root, 'node_modules')), join(source, 'node_modules'), linkType());

    assert.equal(existsSync(join(source, 'dist')), false, 'source fixture must start without dist');
    mkdirSync(join(source, 'dist', 'web'), { recursive: true });
    writeFileSync(join(source, 'dist', 'web', 'stale.js'), 'stale');
    const packDir = join(workspace, 'pack');
    mkdirSync(packDir);
    const pack = spawnSync(
      process.execPath,
      [npmCli(), 'pack', '--pack-destination', packDir, '--json'],
      {
        cwd: source,
        encoding: 'utf8',
        env: { ...process.env, npm_config_cache: join(workspace, 'npm-cache') },
      },
    );
    assert.equal(pack.status, 0, `npm pack failed:\n${pack.stderr}\n${pack.stdout}`);
    assert.ok(existsSync(join(source, 'dist', 'extensions', 'pi.js')), 'prepack must build dist');
    assert.ok(existsSync(join(source, 'dist', 'src', 'cli.js')));
    assert.ok(existsSync(join(source, 'dist', 'src', 'prices.json')));
    const packed = parsePackResult(pack.stdout);
    const files = packed.files.map((file) => file.path);
    for (const required of [
      'bin/loom.js',
      'cordis.patch.yml',
      'icon.svg',
      'locale/en.json',
      'locale/zh.json',
      'extensions/pi.js',
      'extensions/dsh.js',
      'dist/extensions/pi.js',
      'dist/extensions/dsh/plugin.js',
      'dist/extensions/shared/proxy-transport.js',
      'dist/src/cli.js',
      'dist/src/storage-worker.js',
      'dist/src/pi-detail-worker.js',
      'dist/src/prices.json',
      'dist/src/PI-PRICE-LICENSE.txt',
      'dist/web/app.js',
      'web/index.html',
      'web/style.css',
    ]) {
      assert.ok(files.includes(required), `packed tarball missing ${required}`);
    }
    assert.ok(!files.includes('dist/web/stale.js'), 'packed tarball must not ship stale dist/web');
    for (const file of files) {
      assert.ok(!file.startsWith('src/'), `package must not ship source: ${file}`);
      assert.ok(!file.startsWith('node_modules/'), `package must not ship node_modules: ${file}`);
      assert.ok(!file.endsWith('.ts'), `package must not ship TypeScript: ${file}`);
      assert.ok(!file.endsWith('.tgz'), `package must not pack recursively: ${file}`);
    }
    const tarball = packed.filename;
    assert.ok(existsSync(join(packDir, tarball)), 'npm pack did not create a tarball');

    const app = join(workspace, 'app');
    const installed = join(app, 'node_modules', 'context-loom');
    mkdirSync(installed, { recursive: true });
    const untar = spawnSync(
      'tar',
      ['-xzf', join(packDir, tarball), '-C', installed, '--strip-components=1'],
      { encoding: 'utf8' },
    );
    assert.equal(untar.status, 0, `tar failed:\n${untar.stderr}`);
    for (const dependency of ['gpt-tokenizer', 'image-size']) {
      symlinkSync(
        realpathSync(join(root, 'node_modules', dependency)),
        join(app, 'node_modules', dependency),
        linkType(),
      );
    }

    assert.equal(existsSync(join(installed, 'src')), false, 'package must not ship source TS');
    assert.equal(
      existsSync(join(installed, 'extensions', 'pi.ts')),
      false,
      'package must not ship extension TS',
    );
    assert.ok(existsSync(join(installed, 'extensions', 'pi.js')));
    const installedPackage = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')) as {
      pi: { extensions: string[] };
      dsh: { manifestVersion: number; bundle: { patch: string } };
      icon: string;
    };
    const extensionEntry = installedPackage.pi.extensions[0];
    assert.ok(extensionEntry);
    assert.match(extensionEntry, /\.js$/u, `pi extension must be JS, got ${extensionEntry}`);
    const extensionFile = join(installed, extensionEntry);
    assert.ok(existsSync(extensionFile));
    const extension = (await import(pathToFileURL(extensionFile).href)) as { default?: unknown };
    assert.equal(typeof extension.default, 'function');

    assert.equal(installedPackage.dsh.manifestVersion, 1);
    assert.equal(installedPackage.dsh.bundle.patch, './cordis.patch.yml');
    assert.equal(installedPackage.icon, './icon.svg');
    assert.ok(existsSync(join(installed, 'cordis.patch.yml')));
    assert.ok(existsSync(join(installed, 'icon.svg')));
    assert.ok(existsSync(join(installed, 'locale', 'en.json')));
    assert.ok(existsSync(join(installed, 'locale', 'zh.json')));
    const dshPlugin = (await import(pathToFileURL(join(installed, 'extensions/dsh.js')).href)) as {
      name?: unknown;
      inject?: unknown;
      apply?: unknown;
      Config?: unknown;
    };
    assert.equal(dshPlugin.name, 'context-loom');
    assert.deepEqual(dshPlugin.inject, ['llm']);
    assert.equal(typeof dshPlugin.apply, 'function');
    assert.equal(dshPlugin.Config, undefined);
    const cost = (await import(pathToFileURL(join(installed, 'dist/src/cost.js')).href)) as object;
    assert.ok(cost, 'prices.json must load from the installed package');
    for (const worker of ['storage-worker.js', 'pi-detail-worker.js']) {
      assert.ok(existsSync(join(installed, 'dist', 'src', worker)), `missing ${worker}`);
    }

    const home = join(app, 'home');
    mkdirSync(home, { recursive: true });
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: join(app, 'pi-agent'),
      LOOM_DATA_DIR: join(app, 'data'),
    };
    const launcher = join(installed, 'bin', 'loom.js');
    installedLauncher = launcher;
    const help = spawnSync(process.execPath, [launcher, '--help'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(help.status, 0, `installed launcher failed:\n${help.stderr}`);
    assert.match(help.stdout, /Usage:/u);

    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const serviceEnv = { ...env, LOOM_URL: base };
    appEnv = serviceEnv;
    const notRunning = spawnSync(process.execPath, [launcher, 'status'], {
      encoding: 'utf8',
      env: serviceEnv,
    });
    assert.equal(notRunning.status, 0, `status failed:\n${notRunning.stderr}`);
    assert.match(notRunning.stdout, /not running/u);

    child = spawn(process.execPath, [launcher, 'serve'], {
      cwd: app,
      env: serviceEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    exited = once(child, 'exit');
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk;
    });
    const status = await waitForStatus(base, child, () => output);
    assert.equal(status.service, 'context-loom');

    const requests = await fetch(`${base}/api/requests?limit=1`);
    assert.equal(requests.status, 200);
    await requests.arrayBuffer();
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<!doctype html>/iu);
    assert.doesNotMatch(output, /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/u);
    assert.doesNotMatch(output, /Cannot find module.*\.ts|Unknown file extension/i);

    child.kill();
    await exited;
    child = undefined;

    const started = spawnSync(process.execPath, [launcher, 'start'], {
      encoding: 'utf8',
      env: serviceEnv,
    });
    assert.equal(started.status, 0, `start failed:\n${started.stderr}\n${started.stdout}`);
    const parse = spawnSync(process.execPath, [launcher, 'status'], {
      encoding: 'utf8',
      env: serviceEnv,
    });
    assert.equal(parse.status, 0, `status failed:\n${parse.stderr}`);
    assert.match(parse.stdout, /running/u);

    const installedPi = spawnSync(process.execPath, [launcher, 'install', 'pi'], {
      encoding: 'utf8',
      env: serviceEnv,
    });
    assert.equal(
      installedPi.status,
      0,
      `install pi failed:\n${installedPi.stderr}\n${installedPi.stdout}`,
    );
    const shim = join(app, 'pi-agent', 'extensions', 'context-loom.ts');
    assert.ok(existsSync(shim), 'install pi must write the managed shim');
    assert.match(readFileSync(shim, 'utf8'), /dist\/extensions\/pi\.js/u);

    const stopped = spawnSync(process.execPath, [launcher, 'stop'], {
      encoding: 'utf8',
      env: serviceEnv,
    });
    assert.equal(stopped.status, 0, `stop failed:\n${stopped.stderr}`);
    assert.match(stopped.stdout, /stopped/u);
  } finally {
    if (installedLauncher && appEnv) {
      spawnSync(process.execPath, [installedLauncher, 'stop'], { encoding: 'utf8', env: appEnv });
    }
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (exited) await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
    rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});
