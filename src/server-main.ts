import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listen, shutdownServer } from './server-listen.ts';
import { serviceOptions, shutdownTokenPath, storageQueueOptions } from './service.ts';

const options = serviceOptions();
const queueOptions = storageQueueOptions();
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
  await rm(shutdownTokenPath(options.dataDir), { force: true });
  process.exit(result === 'ok' ? 0 : 1);
}
// Windows has no SIGTERM, so `loom stop` asks for shutdown over HTTP with this token.
const shutdownToken = randomUUID();
const server = await listen({
  ...options,
  queueOptions,
  shutdownToken,
  onShutdown: () => void stop(),
  port: Number(new URL(options.baseUrl).port),
});
// Written only after binding: a losing contender must not overwrite the winner's token.
await writeFile(shutdownTokenPath(options.dataDir), shutdownToken, { mode: 0o600 });
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
