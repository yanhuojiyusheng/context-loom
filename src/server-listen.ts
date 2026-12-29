import { timingSafeEqual } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { lockDataDirectory } from './data-directory-lock.ts';
import { createLoomServer, isLocalhostHost } from './server.ts';
import { type ServiceOptions, shutdownTokenPath } from './service.ts';
import type { WriteQueueOptions } from './write-queue.ts';

function tokensEqual(received: string | string[] | undefined, expected: string): boolean {
  if (typeof received !== 'string') return false;
  const a = Buffer.from(received, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function listen({
  baseUrl,
  dataDir,
  queueOptions,
  shutdownToken,
  onShutdown,
}: ServiceOptions & {
  port: number;
  queueOptions?: WriteQueueOptions;
  /** When set, POST /api/shutdown with this token asks the process to stop. */
  shutdownToken?: string;
  onShutdown?: () => void;
}) {
  // Bind before opening storage: a losing contender must never run recovery.
  let readyLoom: ReturnType<typeof createLoomServer> | undefined;
  let closing = false;
  let startupError: string | undefined;
  let settleStartup!: () => void;
  const startup = new Promise<void>((resolve) => {
    settleStartup = resolve;
  });
  const server = createServer(async (req, res) => {
    // Windows has no SIGTERM, so an authenticated request is the only portable way to ask
    // the service to flush its write queue before exiting.
    const host = req.headers.host ?? '';
    const sameHost = isLocalhostHost(host);
    const sameOrigin = !req.headers.origin || req.headers.origin === `http://${host}`;
    if (
      shutdownToken &&
      req.method === 'POST' &&
      (req.url ?? '').split('?')[0] === '/api/shutdown'
    ) {
      const expectedPid = req.headers['x-loom-pid'];
      if (
        !sameHost ||
        !sameOrigin ||
        !tokensEqual(req.headers['x-loom-shutdown'], shutdownToken) ||
        (expectedPid !== undefined && expectedPid !== String(process.pid))
      ) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('stopping');
      setImmediate(() => onShutdown?.());
      return;
    }
    if (closing) {
      res.writeHead(503, { connection: 'close' });
      res.end('Context Loom is stopping');
      return;
    }
    // A `loom` process probing this port identifies itself. Answering right away lets it see
    // "still starting" and retry, instead of mistaking us for a foreign listener or hanging
    // until its timeout. Ordinary requests keep waiting for storage as before.
    if (!readyLoom && req.headers['x-loom-probe'] === '1') {
      if (!sameHost || !sameOrigin) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          service: 'context-loom',
          protocolVersion: 1,
          starting: startupError === undefined,
          failed: startupError !== undefined,
          ...(startupError !== undefined && { error: startupError }),
          pid: process.pid,
          dataDir: resolve(dataDir),
        }),
      );
      return;
    }
    await startup;
    if (res.destroyed) return;
    if (readyLoom) {
      readyLoom.emit('request', req, res);
    } else {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Context Loom failed to start');
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(new URL(baseUrl).port || 80), '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  } catch (error) {
    // The caller decides how to report it; the raw system error and its code stay attached.
    Object.assign(error as object, { startupStage: 'bind' });
    throw error;
  }
  // Port 0 asks the OS for a free port; the bound address is what callers must use from here on.
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  let loom: ReturnType<typeof createLoomServer> | undefined;
  let releaseLock: (() => void) | undefined;
  try {
    releaseLock = lockDataDirectory(dataDir);
    // Publish the token while holding the data-directory lock so `loom stop` can authenticate
    // during slow startup, including foreground and non-Linux launches. A losing contender must
    // never touch the winner's token.
    if (shutdownToken) await writeFile(shutdownTokenPath(dataDir), shutdownToken, { mode: 0o600 });
    loom = createLoomServer({ dataDir, ...(queueOptions && { queueOptions }) });
    await loom.ready();
    loom.startSync();
    loom.startOfflineReplay();
    loom.startTrashCleanup();
    loom.startAutoCompact();
    readyLoom = loom;
    settleStartup();
  } catch (error) {
    startupError = error instanceof Error ? error.message : String(error);
    settleStartup();
    try {
      await loom?.shutdown();
    } catch (cleanupError) {
      console.error(
        'Loom cleanup failed after startup error:',
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      );
    } finally {
      try {
        if (releaseLock && shutdownToken) {
          await rm(shutdownTokenPath(dataDir), { force: true }).catch((cleanupError: unknown) => {
            console.error(
              'Loom shutdown token cleanup failed after startup error:',
              cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            );
          });
        }
      } finally {
        try {
          releaseLock?.();
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    }
    throw error;
  }
  server.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
    onShutdown?.();
  });
  console.log(`Context Loom: ${origin}`);
  console.log(`Records: ${resolve(dataDir)}`);
  return Object.assign(server, {
    origin,
    beginShutdown: () => {
      closing = true;
      loom.beginShutdown();
    },
    interruptResponses: loom.interruptResponses,
    shutdown: async (timeoutMs?: number) => {
      try {
        await loom.shutdown(timeoutMs);
      } finally {
        try {
          if (shutdownToken) await rm(shutdownTokenPath(dataDir), { force: true });
        } finally {
          releaseLock?.();
        }
      }
    },
  });
}

/** Bound the response drain so unfinished captures still have time to reach storage. */
export async function shutdownServer(
  server: Server & {
    beginShutdown?: () => void;
    interruptResponses?: () => void;
    shutdown?: (timeoutMs?: number) => Promise<void>;
  },
  timeoutMs = 60_000,
): Promise<void> {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let responseTimer: ReturnType<typeof setTimeout> | undefined;
  let stage = 'draining HTTP connections';
  const closeIdle = setInterval(() => server.closeIdleConnections(), 100);
  const drain = async () => {
    server.keepAliveTimeout = 1;
    server.beginShutdown?.();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeIdleConnections();
      responseTimer = setTimeout(
        () => {
          try {
            server.interruptResponses?.();
          } catch (error) {
            reject(error);
          } finally {
            server.closeAllConnections();
          }
        },
        Math.min(30_000, timeoutMs / 2),
      );
    });
    clearTimeout(responseTimer);
    stage = 'flushing storage and stopping background work';
    const remainingMs = Math.max(500, Math.floor(timeoutMs - (performance.now() - started)));
    await server.shutdown?.(remainingMs);
  };
  try {
    const draining = drain();
    draining.catch(() => {});
    await Promise.race([
      draining,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          server.closeAllConnections();
          reject(
            new Error(
              `Graceful shutdown timed out after ${timeoutMs / 1000}s while ${stage}; records may be lost`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearInterval(closeIdle);
    clearTimeout(responseTimer);
    clearTimeout(timer);
  }
}
