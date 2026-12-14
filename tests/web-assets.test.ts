import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createLoomServer } from '../src/server.ts';

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}

async function layout() {
  const root = await mkdtemp(join(tmpdir(), 'loom-web-'));
  await mkdir(join(root, 'web'));
  await mkdir(join(root, 'dist/web'), { recursive: true });
  return root;
}

test('a missing web build renders a readable message instead of a blank page', async () => {
  const root = await layout();
  const loom = createLoomServer({ dataDir: join(root, 'data'), webRoot: root });
  const base = await listen(loom);
  try {
    const response = await fetch(`${base}/app.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/javascript/);
    assert.equal(response.headers.get('x-loom-build'), 'missing');
    assert.match(await response.text(), /pnpm build/);
  } finally {
    await close(loom);
    await rm(root, { recursive: true, force: true });
  }
});

test('a current build is served while a stale build is flagged and warned about', async () => {
  const root = await layout();
  const source = join(root, 'web/app.ts');
  const built = join(root, 'dist/web/app.js');
  await writeFile(source, 'export const value = 1;\n');
  await writeFile(built, 'console.log("built");\n');
  // 秒级精度足够：先写源码，再写产物，产物更新。
  await utimes(source, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  await utimes(built, new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'));
  const loom = createLoomServer({ dataDir: join(root, 'data'), webRoot: root });
  const base = await listen(loom);
  try {
    const current = await fetch(`${base}/app.js`);
    assert.equal(current.status, 200);
    assert.equal(current.headers.get('x-loom-build'), 'ready');
    assert.equal(await current.text(), 'console.log("built");\n');

    // 只改源码不重新构建：仍提供旧产物，但要明确提示。
    await writeFile(source, 'export const value = 2;\n');
    await utimes(source, new Date('2026-01-03T00:00:00Z'), new Date('2026-01-03T00:00:00Z'));
    const stale = await fetch(`${base}/app.js`);
    assert.equal(stale.status, 200);
    assert.equal(stale.headers.get('x-loom-build'), 'stale');
    assert.equal(await stale.text(), 'console.log("built");\n');
    const status = await (await fetch(`${base}/api/status`)).json();
    assert.match(status.warnings.join(' '), /pnpm build/);

    // 重新构建后警告自动清除。
    await utimes(built, new Date('2026-01-04T00:00:00Z'), new Date('2026-01-04T00:00:00Z'));
    const recovered = await fetch(`${base}/app.js`);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.headers.get('x-loom-build'), 'ready');
    const recoveredStatus = await (await fetch(`${base}/api/status`)).json();
    assert.doesNotMatch(recoveredStatus.warnings.join(' '), /pnpm build/);
  } finally {
    await close(loom);
    await rm(root, { recursive: true, force: true });
  }
});

test('multi-module web scripts are served safely and checked for staleness', async () => {
  const root = await layout();
  const appTs = join(root, 'web/app.ts');
  const modTs = join(root, 'web/format.ts');
  const appJs = join(root, 'dist/web/app.js');
  const modJs = join(root, 'dist/web/format.js');
  await writeFile(appTs, "import { ok } from './format.js'; console.log(ok);\n");
  await writeFile(modTs, 'export const ok = true;\n');
  await writeFile(appJs, "import { ok } from './format.js'; console.log(ok);\n");
  await writeFile(modJs, 'export const ok = true;\n');
  const t1 = new Date('2026-01-01T00:00:00Z');
  const t2 = new Date('2026-01-02T00:00:00Z');
  const t3 = new Date('2026-01-03T00:00:00Z');
  await utimes(appTs, t1, t1);
  await utimes(modTs, t1, t1);
  await utimes(appJs, t2, t2);
  await utimes(modJs, t2, t2);
  const loom = createLoomServer({ dataDir: join(root, 'data'), webRoot: root });
  const base = await listen(loom);
  try {
    const entry = await fetch(`${base}/app.js`);
    assert.equal(entry.headers.get('x-loom-build'), 'ready');
    const sub = await fetch(`${base}/format.js`);
    assert.equal(sub.status, 200);
    assert.match(sub.headers.get('content-type') ?? '', /text\/javascript/);
    assert.equal(await sub.text(), 'export const ok = true;\n');

    const missing = await fetch(`${base}/nonexistent.js`);
    assert.equal(missing.status, 404);
    const traversal = await fetch(`${base}/../package.json`);
    assert.equal(traversal.status, 404);

    // 仅子模块源码变新，入口校验也要识别为 stale。
    await utimes(modTs, t3, t3);
    const stale = await fetch(`${base}/app.js`);
    assert.equal(stale.headers.get('x-loom-build'), 'stale');
  } finally {
    await close(loom);
    await rm(root, { recursive: true, force: true });
  }
});
