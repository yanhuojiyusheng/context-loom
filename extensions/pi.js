// Source checkouts load the TypeScript extension; npm packages load the compiled JS.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = new URL('./pi.ts', import.meta.url);
const target = existsSync(fileURLToPath(source))
  ? source
  : new URL('../dist/extensions/pi.js', import.meta.url);
const extension = await import(target.href);
export default extension.default;
