import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function isSourceRuntime(moduleUrl: string | URL = import.meta.url): boolean {
  return fileURLToPath(moduleUrl).endsWith('.ts');
}

export const projectRoot = fileURLToPath(
  new URL(isSourceRuntime() ? '../' : '../../', import.meta.url),
);

export function runtimeSiblingUrl(
  relativeBase: string,
  moduleUrl: string | URL = import.meta.url,
): URL {
  return new URL(`${relativeBase}${isSourceRuntime(moduleUrl) ? '.ts' : '.js'}`, moduleUrl);
}

export function runtimeModulePath(
  relativeBase: string,
  root = projectRoot,
  moduleUrl: string | URL = import.meta.url,
): string {
  const source = isSourceRuntime(moduleUrl);
  return join(root, source ? `${relativeBase}.ts` : `dist/${relativeBase}.js`);
}
