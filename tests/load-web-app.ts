import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

function resolveTsTarget(fromFile: string, specifier: string): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw new Error(`Unsupported bare specifier in web module ${fromFile}: ${specifier}`);
  }
  const base = specifier.endsWith('.js') ? `${specifier.slice(0, -3)}.ts` : specifier;
  return resolve(dirname(fromFile), base);
}

function parseImportBindings(raw: string): string {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const match = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
      return match ? `${match[1]}: ${match[2]}` : part;
    })
    .join(', ');
}

function transformModuleSource(
  filePath: string,
  jsSource: string,
): { code: string; deps: Array<{ specifier: string; resolved: string }> } {
  const deps: Array<{ specifier: string; resolved: string }> = [];
  const exportsList: Array<{ exported: string; local: string }> = [];
  const reexports: Array<{ specifier: string; pairs: Array<{ exported: string; local: string }> }> =
    [];

  const track = (specifier: string) => {
    const resolved = resolveTsTarget(filePath, specifier);
    deps.push({ specifier, resolved });
    return resolved;
  };

  let code = jsSource;

  // Side-effect import: import './foo.js';
  code = code.replace(/^import\s+['"]([^'"]+)['"]\s*;?/gm, (_m, specifier: string) => {
    const resolved = track(specifier);
    return `__require(${JSON.stringify(resolved)});`;
  });

  // Namespace import: import * as foo from './foo.js';
  code = code.replace(
    /^import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+['"]([^'"]+)['"]\s*;?/gm,
    (_m, name: string, specifier: string) => {
      const resolved = track(specifier);
      return `const ${name} = __require(${JSON.stringify(resolved)});`;
    },
  );

  // Named import (single or multi-line): import { a, b as c } from './foo.js';
  code = code.replace(
    /^import\s*\{([\s\S]*?)\}\s*from\s+['"]([^'"]+)['"]\s*;?/gm,
    (_m, bindings: string, specifier: string) => {
      const resolved = track(specifier);
      return `const { ${parseImportBindings(bindings)} } = __require(${JSON.stringify(resolved)});`;
    },
  );

  // Re-export: export { a, b as c } from './foo.js';
  code = code.replace(
    /^export\s*\{([\s\S]*?)\}\s*from\s+['"]([^'"]+)['"]\s*;?/gm,
    (_m, bindings: string, specifier: string) => {
      const resolved = track(specifier);
      const pairs = bindings
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const match = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
          return match
            ? { local: match[1] as string, exported: match[2] as string }
            : { local: part, exported: part };
        });
      reexports.push({ specifier: resolved, pairs });
      return '';
    },
  );

  // Local export list: export { a, b as c };
  code = code.replace(/^export\s*\{([\s\S]*?)\}\s*;?/gm, (_m, bindings: string) => {
    for (const part of bindings.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const match = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(trimmed);
      if (match) exportsList.push({ local: match[1] as string, exported: match[2] as string });
      else exportsList.push({ local: trimmed, exported: trimmed });
    }
    return '';
  });

  // Exported declarations: export [async] function / class / const / let
  code = code.replace(
    /^export\s+(async\s+function|function|class|const|let)\s+([A-Za-z_$][\w$]*)/gm,
    (_m, kind: string, name: string) => {
      exportsList.push({ local: name, exported: name });
      return `${kind} ${name}`;
    },
  );

  const footer: string[] = [];
  for (const { exported, local } of exportsList) {
    footer.push(
      `Object.defineProperty(__exports, ${JSON.stringify(exported)}, { enumerable: true, get: () => ${local} });`,
    );
  }
  for (const { specifier, pairs } of reexports) {
    footer.push(`{ const __re = __require(${JSON.stringify(specifier)});`);
    for (const { exported, local } of pairs) {
      footer.push(
        `  Object.defineProperty(__exports, ${JSON.stringify(exported)}, { enumerable: true, get: () => __re[${JSON.stringify(local)}] });`,
      );
    }
    footer.push('}');
  }

  return {
    code: footer.length ? `${code}\n${footer.join('\n')}\n` : code,
    deps,
  };
}

/**
 * Compile `web/app.ts` and its relative TS modules once into a plain JS script
 * executable inside `vm.runInNewContext` without experimental ESM flags or bundlers.
 */
export async function loadWebAppSource(
  entry: URL | string = new URL('../web/app.ts', import.meta.url),
): Promise<string> {
  const entryPath = typeof entry === 'string' ? resolve(entry) : fileURLToPath(entry);
  const modules = new Map<string, string>();
  const queue = [entryPath];
  while (queue.length) {
    const current = queue.shift();
    if (!current || modules.has(current)) continue;
    const tsSource = await readFile(current, 'utf8');
    const jsSource = stripTypeScriptTypes(tsSource);
    const { code, deps } = transformModuleSource(current, jsSource);
    modules.set(current, code);
    for (const dep of deps) {
      if (!modules.has(dep.resolved)) queue.push(dep.resolved);
    }
  }
  const depEntries = [...modules.entries()]
    .filter(([id]) => id !== entryPath)
    .map(([id, body]) => `  ${JSON.stringify(id)}: function(__require, __exports) {\n${body}\n  }`)
    .join(',\n');
  const entryCode = modules.get(entryPath) ?? '';
  // 子模块跑在各自闭包中隔离作用域；入口模块留在顶层，兼容测试尾部直接读取入口绑定。
  return [
    'const __webModules = {',
    depEntries,
    '};',
    'const __webCache = Object.create(null);',
    'function __require(id) {',
    '  if (id in __webCache) return __webCache[id];',
    '  const factory = __webModules[id];',
    '  if (!factory) throw new Error("Missing web module: " + id);',
    '  const exports = Object.create(null);',
    '  __webCache[id] = exports;',
    '  factory(__require, exports);',
    '  return exports;',
    '}',
    'const __exports = Object.create(null);',
    entryCode,
  ].join('\n');
}

export function runWebApp(compiledSource: string, sandbox: Record<string, unknown>): void {
  runInNewContext(compiledSource, sandbox);
}
