import { resolve } from 'node:path';
import { createLoomServer } from './server.ts';
import type { ServiceOptions } from './service.ts';

export async function listen({ baseUrl, dataDir }: ServiceOptions & { port: number }) {
  const server = createLoomServer({ dataDir });
  server.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  server.listen(Number(new URL(baseUrl).port || 80), '127.0.0.1', () => {
    console.log(`Context Loom: ${baseUrl}`);
    console.log(`Records: ${resolve(dataDir)}`);
  });
}
