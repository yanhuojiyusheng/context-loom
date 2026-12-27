// Source checkouts load the TypeScript plugin; npm/ClawHub packages load the compiled JS.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = new URL('./openclaw/plugin.ts', import.meta.url);
const target = existsSync(fileURLToPath(source))
  ? source
  : new URL('../dist/extensions/openclaw/plugin.js', import.meta.url);
const plugin = await import(target.href);

export const createOpenClawPlugin = plugin.createOpenClawPlugin;
export const OPENCLAW_PLUGIN_ID = plugin.OPENCLAW_PLUGIN_ID;
export default plugin.default;
