import { resolve } from 'node:path';
import { createLoomServer } from './server.ts';

const port = Number(process.env.LOOM_PORT ?? 18900);
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw new Error('LOOM_PORT must be 1–65535');
const dataDir = resolve(process.env.LOOM_DATA_DIR ?? '.context-loom');
const server = createLoomServer({ dataDir });
server.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Context Loom: http://127.0.0.1:${port}`);
  console.log(`Records: ${dataDir}`);
});
