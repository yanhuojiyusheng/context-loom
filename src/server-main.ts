import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listen, shutdownServer } from './server-listen.ts';
import { serviceOptions, storageQueueOptions } from './service.ts';

const options = serviceOptions();
const queueOptions = storageQueueOptions();
const server = await listen({
  ...options,
  queueOptions,
  port: Number(new URL(options.baseUrl).port),
});
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  let result = 'ok';
  try {
    await shutdownServer(server);
  } catch (error) {
    result = error instanceof Error ? error.message : String(error);
    console.error(result);
  }
  try {
    await writeFile(join(options.dataDir, `.shutdown-${process.pid}`), result);
  } catch (error) {
    console.error('Could not report shutdown result:', error);
    result = 'Could not report shutdown result';
  }
  process.exit(result === 'ok' ? 0 : 1);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
