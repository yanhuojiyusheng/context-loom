import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { listen, shutdownServer } from './server-listen.ts';
import {
  serviceOptions,
  shutdownTokenPath,
  storageQueueOptions,
  writeStartupFailure,
} from './service.ts';

const started = performance.now();
// `LOOM_PORT=0` lets the OS pick a free port, which avoids a probe-then-bind race. Only the
// foreground command can use it: it prints the bound address, while `loom start` needs the address
// before it launches the child.
const options = serviceOptions();
const port = Number(new URL(options.baseUrl).port || 80);
const queueOptions = storageQueueOptions();
let stopping = false;
let stopRequested = false;
let tokenWritten: Promise<void> = Promise.resolve();
let server: Awaited<ReturnType<typeof listen>> | undefined;
async function stop() {
  if (!server) {
    stopRequested = true;
    return;
  }
  if (stopping) return;
  stopping = true;
  // Remove our token while we still hold the data-directory lock.
  await tokenWritten.catch(() => {});
  await rm(shutdownTokenPath(options.dataDir), { force: true }).catch((error: unknown) => {
    console.error('Could not remove shutdown token:', error);
  });
  let result = 'ok';
  try {
    await shutdownServer(server);
  } catch (error) {
    result = error instanceof Error ? error.message : String(error);
    console.error(result);
  }
  try {
    await writeFile(join(options.dataDir, `.shutdown-${process.pid}`), result, { mode: 0o600 });
  } catch (error) {
    console.error('Could not report shutdown result:', error);
    result = 'Could not report shutdown result';
  }
  process.exit(result === 'ok' ? 0 : 1);
}

/**
 * A managed child reports through the fixed IPC pair so the launcher can attribute the failure to
 * this spawn; a foreground `loom serve` writes the same event itself. Both keep the real error.
 */
async function reportStartupFailure(error: unknown): Promise<void> {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const stage =
    (error as { startupStage?: string } | undefined)?.startupStage === 'bind'
      ? 'bind'
      : code === 'LOOM_DIRECTORY_LOCKED'
        ? 'directory_locked'
        : 'configuration';
  const bound =
    stage === 'bind' ? { stage: 'bind' as const, code: code ?? 'EADDRINUSE' } : undefined;
  const locked =
    stage === 'directory_locked'
      ? { stage: 'directory_locked' as const, code: 'LOOM_DIRECTORY_LOCKED' }
      : undefined;
  const signal = bound ?? locked;
  if (signal && process.channel && process.connected && process.send) {
    try {
      process.send(signal);
      return;
    } catch {
      // Fall through: a broken channel still gets a local diagnostic.
    }
  }
  await writeStartupFailure(
    options.dataDir,
    { stage, ...(Number.isInteger(port) && port > 0 ? { port } : {}) },
    error,
    started,
  );
}

// Register handlers before listen() so a signal during slow SQLite recovery triggers clean shutdown.
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
if (process.platform !== 'win32') process.on('SIGHUP', () => void stop());

// Windows has no SIGTERM, so `loom stop` asks for shutdown over HTTP with this token.
const shutdownToken = randomUUID();
try {
  server = await listen({
    ...options,
    queueOptions,
    shutdownToken,
    onShutdown: () => void stop(),
    port,
  });
} catch (error) {
  await reportStartupFailure(error);
  // Keep the human-readable cause on stderr too: for a managed child it lands in service.log,
  // which the launcher points at with outputOffset.
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
if (stopRequested) {
  await stop();
}
tokenWritten = writeFile(shutdownTokenPath(options.dataDir), shutdownToken, { mode: 0o600 });
try {
  await tokenWritten;
} catch (error) {
  console.error(
    'Could not write shutdown token:',
    error instanceof Error ? error.message : String(error),
  );
  if (!stopping && server) await shutdownServer(server).catch(() => {});
  process.exit(1);
}
