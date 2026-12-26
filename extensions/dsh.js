// Source checkouts load the TypeScript plugin; npm packages load the compiled JS.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = new URL('./dsh/plugin.ts', import.meta.url);
const target = existsSync(fileURLToPath(source))
  ? source
  : new URL('../dist/extensions/dsh/plugin.js', import.meta.url);
const plugin = await import(target.href);

export const name = plugin.name;
export const inject = plugin.inject;
export const Config = plugin.Config;
export const apply = plugin.apply;
export default plugin.default;
