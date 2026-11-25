import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { lockDataDirectory } from './data-directory-lock.ts';
import { createLoomServer } from './server.ts';
import type { ServiceOptions } from './service.ts';
import type { WriteQueueOptions } from './write-queue.ts';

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
  let startupError: string | undefined;
  let settleStartup!: () => void;
  const startup = new Promise<void>((resolve) => {
    settleStartup = resolve;
  });
  const server = createServer(async (req, res) => {
    // Windows has no SIGTERM, so an authenticated request is the only portable way to ask
    // the service to flush its write queue before exiting.
    if (
      shutdownToken &&
      req.method === 'POST' &&
      (req.url ?? '').split('?')[0] === '/api/shutdown'
    ) {
      const host = req.headers.host ?? '';
      const sameHost = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host);
      const sameOrigin = !req.headers.origin || req.headers.origin === `http://${host}`;
      const expectedPid = req.headers['x-loom-pid'];
      if (
        !sameHost ||
        !sameOrigin ||
        req.headers['x-loom-shutdown'] !== shutdownToken ||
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
    // A `loom` process probing this port identifies itself. Answering right away lets it see
    // "still starting" and retry, instead of mistaking us for a foreign listener or hanging
    // until its timeout. Ordinary requests keep waiting for storage as before.
    if (!readyLoom && req.headers['x-loom-probe'] === '1') {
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
  let loom: ReturnType<typeof createLoomServer> | undefined;
  let releaseLock: (() => void) | undefined;
  try {
    releaseLock = lockDataDirectory(dataDir);
    loom = createLoomServer({ dataDir, ...(queueOptions && { queueOptions }) });
    await loom.ready();
    loom.startSync();
    readyLoom = loom;
    settleStartup();
  } catch (error) {
    startupError = error instanceof Error ? error.message : String(error);
    settleStartup();
    try {
      await loom?.shutdown();
    } finally {
      try {
        releaseLock?.();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
    throw error;
  }
  server.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  console.log(`Context Loom: ${baseUrl}`);
  console.log(`Records: ${resolve(dataDir)}`);
  return Object.assign(server, {
    shutdown: async () => {
      try {
        await loom.shutdown();
      } finally {
        releaseLock?.();
      }
    },
  });
}

/** Stop accepting requests, drain responses, then flush the storage queue. */
export async function shutdownServer(
  server: Server & { shutdown?: () => Promise<void> },
  timeoutMs = 60_000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closeIdle = setInterval(() => server.closeIdleConnections(), 100);
  const drain = async () => {
    server.keepAliveTimeout = 1;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeIdleConnections();
    });
    await server.shutdown?.();
  };
  try {
    await Promise.race([
      drain(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          server.closeAllConnections();
          reject(new Error('Graceful shutdown timed out after 60s; records may be lost'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearInterval(closeIdle);
    if (timer) clearTimeout(timer);
  }
}
