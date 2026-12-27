// Source checkouts load the TypeScript plugin; npm packages load the compiled JS.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = new URL('./opencode/plugin.ts', import.meta.url);
const target = existsSync(fileURLToPath(source))
  ? source
  : new URL('../dist/extensions/opencode/plugin.js', import.meta.url);
const plugin = await import(target.href);

export const createOpenCodePlugin = plugin.createOpenCodePlugin;
export const OPENCODE_PLUGIN_ID = plugin.OPENCODE_PLUGIN_ID;
export default plugin.default;
