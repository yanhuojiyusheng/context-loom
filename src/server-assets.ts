import { readdir, readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { readScope } from './read-deadline.ts';
import { json } from './server-http.ts';

export const staleBuildWarning =
  'Web assets are older than web/*.ts: run pnpm build and refresh the page.';

const missingBuildScript =
  "document.body.textContent = 'Web assets are not built yet: run pnpm build in the project directory and refresh the page.';";

// 网页脚本是编译产物；缺失或过期时给页面一句能看懂的话，而不是空白页或 500。
export async function webBuildState(root: string): Promise<'missing' | 'stale' | 'ready'> {
  let appBuiltAt: number;
  try {
    appBuiltAt = (await stat(join(root, 'dist/web/app.js'))).mtimeMs;
  } catch {
    return 'missing';
  }
  try {
    for (const name of await readdir(join(root, 'web'))) {
      if (!name.endsWith('.ts')) continue;
      const sourceAt = (await stat(join(root, 'web', name))).mtimeMs;
      const outPath = join(root, 'dist/web', `${name.slice(0, -3)}.js`);
      let outAt: number;
      try {
        outAt = (await stat(outPath)).mtimeMs;
      } catch {
        return 'stale';
      }
      if (sourceAt > outAt || (name === 'app.ts' && sourceAt > appBuiltAt)) return 'stale';
    }
    return 'ready';
  } catch {
    return 'ready';
  }
}

export function createStaticAssetHandler({
  webRoot,
  warn,
  clearWarning,
}: {
  webRoot: string;
  warn(message: string): void;
  clearWarning(message: string): void;
}) {
  let buildWarning = false;
  return async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> => {
    const scriptMatch = /^\/([a-z0-9-]+)\.js$/.exec(path);
    const asset: [string, string, boolean] | undefined =
      path === '/'
        ? ['index.html', 'text/html; charset=utf-8', false]
        : path === '/style.css'
          ? ['style.css', 'text/css; charset=utf-8', false]
          : scriptMatch
            ? [`${scriptMatch[1]}.js`, 'text/javascript; charset=utf-8', true]
            : undefined;
    if (req.method !== 'GET' || !asset) return false;
    const build = path === '/app.js' ? await webBuildState(webRoot) : null;
    readScope.getStore()?.throwIfAborted();
    if (build === 'missing') {
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-loom-build': build,
      });
      res.end(missingBuildScript);
      return true;
    }
    if (build === 'stale' && !buildWarning) {
      buildWarning = true;
      warn(staleBuildWarning);
    } else if (build === 'ready' && buildWarning) {
      buildWarning = false;
      clearWarning(staleBuildWarning);
    }
    let body: Buffer;
    try {
      body = await readFile(join(webRoot, asset[2] ? `dist/web/${asset[0]}` : `web/${asset[0]}`), {
        signal,
      });
    } catch (error) {
      if (asset[2] && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        json(res, 404, { error: 'Not found' });
        return true;
      }
      throw error;
    }
    readScope.getStore()?.throwIfAborted();
    res.writeHead(200, {
      'content-type': asset[1],
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(build ? { 'x-loom-build': build } : {}),
      'content-security-policy':
        "default-src 'self'; img-src 'self' data: http: https:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    });
    res.end(body);
    return true;
  };
}
