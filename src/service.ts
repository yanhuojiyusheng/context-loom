import { spawn } from 'node:child_process';
import { access, mkdir, open, readFile, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDirectoryLocked } from './data-directory-lock.ts';
import { DiagnosticLog, diagnosticError } from './diagnostic-log.ts';
import { coordinateServiceStart, releaseServiceStart } from './service-startup.ts';
import { defaultWriteQueueLimits } from './write-queue.ts';

export const projectRoot = fileURLToPath(new URL('../', import.meta.url));
function localAddress(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw Object.assign(
      new Error('Loom must use local HTTP at 127.0.0.1 without credentials, path or query'),
      { code: 'LOOM_INVALID_ADDRESS' },
    );
  }
  return url;
}
export function configuredDataDir(): string {
  return resolve(process.env.LOOM_DATA_DIR ?? join(homedir(), '.context-loom'));
}

export function serviceOptions() {
  const explicit = process.env.LOOM_URL;
  const port = Number(process.env.LOOM_PORT ?? 18900);
  if (!explicit && (!Number.isInteger(port) || port < 1 || port > 65535))
    throw Object.assign(new Error('LOOM_PORT must be 1–65535'), { code: 'LOOM_INVALID_PORT' });
  return {
    baseUrl: localAddress(explicit ?? `http://127.0.0.1:${port}`).origin,
    dataDir: configuredDataDir(),
    cliPath: join(projectRoot, 'src', 'cli.ts'),
  };
}
export function storageQueueOptions(env: NodeJS.ProcessEnv = process.env) {
  const limit = (name: string, fallback: number) => {
    const raw = env[name];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value))
      throw new Error(`${name} must be a non-negative safe integer`);
    return value;
  };
  return {
    maxBytes: limit('LOOM_QUEUE_MAX_BYTES', defaultWriteQueueLimits.maxBytes),
    maxItems: limit('LOOM_QUEUE_MAX_ITEMS', defaultWriteQueueLimits.maxItems),
  };
}
export interface ServiceInfo {
  service: string;
  protocolVersion: number;
  pid: number;
  dataDir: string;
  capabilities?: string[];
}
/** Per-process shutdown token; `loom stop` reads it to authenticate its request. */
export function shutdownTokenPath(dataDir: string): string {
  return join(dataDir, '.shutdown-token');
}
export interface ServiceOptions {
  baseUrl: string;
  dataDir: string;
  cliPath?: string;
}
async function probe(baseUrl: string, timeout = 700): Promise<ServiceInfo | null> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/status`, {
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
      headers: { 'x-loom-probe': '1' },
    });
  } catch {
    return null;
  }
  let info: Partial<ServiceInfo & { starting: boolean; failed: boolean; error: string }> = {};
  try {
    info = await response.json();
  } catch {
    /* incompatible listener */
  }
  // A contender owns the port but has not finished opening storage: not ours to call yet,
  // and not a foreign listener either — report "not ready" so the caller retries.
  if (info.service === 'context-loom' && info.protocolVersion === 1 && info.failed === true)
    throw Object.assign(
      new Error(`Loom failed to start: ${info.error ?? 'unknown startup error'}`),
      {
        code: 'LOOM_STARTUP_REPORTED_FAILURE',
      },
    );
  if (info.service === 'context-loom' && info.starting === true) return null;
  if (
    !response.ok ||
    info.service !== 'context-loom' ||
    info.protocolVersion !== 1 ||
    typeof info.pid !== 'number' ||
    typeof info.dataDir !== 'string'
  ) {
    throw Object.assign(new Error(`Port occupied by an incompatible service: ${baseUrl}`), {
      code: 'LOOM_PORT_OCCUPIED',
    });
  }
  return info as ServiceInfo;
}
function probeOptions(baseUrl: string) {
  return localAddress(baseUrl).origin;
}
export async function findService(baseUrl: string): Promise<ServiceInfo | null> {
  return probe(probeOptions(baseUrl));
}
async function listening(address: URL): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: address.hostname, port: Number(address.port || 80) });
    const finish = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(200);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(true)); // Unknown is not evidence that the port is free.
  });
}
type LaunchOptions = { baseUrl: string; cliPath: string; dataDir?: string };
type LaunchTrace = {
  stage: string;
  port?: number;
  childPid?: number;
  outputOffset?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
};

async function writeStartupFailure(
  dataDir: string,
  trace: LaunchTrace,
  error: unknown,
  started: number,
) {
  const log = new DiagnosticLog(
    join(dataDir, 'startup.jsonl'),
    join(homedir(), '.context-loom-startup.jsonl'),
  );
  log.write('startup_failed', {
    ...trace,
    elapsedMs: Math.round(performance.now() - started),
    ...(trace.childPid ? { output: 'service.log' } : {}),
    error: diagnosticError(error),
  });
  await log.flush(150);
}

export function reportStartupConfigurationError(error: unknown): Promise<void> {
  return writeStartupFailure(
    configuredDataDir(),
    { stage: 'configuration' },
    error,
    performance.now(),
  );
}

export async function ensureService(options?: LaunchOptions): Promise<ServiceInfo> {
  const started = performance.now();
  const trace: LaunchTrace = { stage: 'configuration' };
  const dataDir = options?.dataDir ? resolve(options.dataDir) : configuredDataDir();
  try {
    return await ensureServiceReady(options ?? serviceOptions(), dataDir, trace);
  } catch (error) {
    await writeStartupFailure(dataDir, trace, error, started);
    throw error;
  }
}

async function ensureServiceReady(
  options: LaunchOptions,
  dataDir: string,
  trace: LaunchTrace,
): Promise<ServiceInfo> {
  const address = localAddress(options.baseUrl);
  trace.port = Number(address.port || 80);
  trace.stage = 'probe';
  const checkDirectory = (info: ServiceInfo) => {
    if (options.dataDir && resolve(info.dataDir) !== dataDir) {
      trace.stage = 'directory_mismatch';
      throw new Error('Loom is already running with a different data directory');
    }
    return info;
  };
  const existing = await probe(address.origin);
  if (existing) return checkDirectory(existing);
  const logPath = join(dataDir, 'service.log');
  let startup: { pid: number; logStart: number } | undefined;
  let spawnError: Error | undefined;
  let waitingForDirectory = false;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (spawnError) {
      trace.stage = 'spawn';
      throw spawnError;
    }
    // A bound listener can be slow or still opening storage. Give it time without spawning.
    trace.stage = startup ? 'await_ready' : 'probe';
    const info = await probe(address.origin, Math.min(2000, Math.max(1, deadline - Date.now())));
    if (info) return checkDirectory(info);
    if (!startup && !(await listening(address))) {
      // Closing the HTTP listener precedes draining storage and releasing the directory lock.
      waitingForDirectory = dataDirectoryLocked(dataDir);
      if (waitingForDirectory) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      trace.stage = 'data_directory';
      await mkdir(dataDir, { recursive: true });
      trace.stage = 'coordinate_launch';
      startup = await coordinateServiceStart(dataDir, address.origin, async () => {
        trace.stage = 'cli_access';
        await access(options.cliPath);
        trace.stage = 'open_output';
        const log = await open(logPath, 'a');
        try {
          const logStart = (await log.stat()).size;
          trace.stage = 'spawn';
          const child = spawn(process.execPath, [options.cliPath, 'serve'], {
            detached: true,
            windowsHide: true,
            stdio: ['ignore', log.fd, log.fd],
            env: {
              ...process.env,
              LOOM_URL: address.origin,
              LOOM_PORT: address.port || '80',
              LOOM_DATA_DIR: dataDir,
            },
            cwd: projectRoot,
          });
          child.on('error', (error) => {
            spawnError = error;
          });
          child.once('exit', (code, signal) => {
            trace.exitCode = code;
            trace.signal = signal;
          });
          child.unref();
          if (!child.pid) throw new Error('Unable to launch Loom process');
          return { pid: child.pid, logStart };
        } finally {
          await log.close();
        }
      });
      if (startup) {
        trace.childPid = startup.pid;
        trace.outputOffset = startup.logStart;
      }
    }
    if (startup && !alive(startup.pid)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  trace.stage = waitingForDirectory
    ? 'directory_locked'
    : startup && !alive(startup.pid)
      ? 'child_exited'
      : 'ready_timeout';
  let diagnostic = waitingForDirectory
    ? `Data directory is still in use: ${dataDir}; another service or offline Loom command may still be using it`
    : '';
  if (startup) {
    const output = await open(logPath, 'r').catch(() => undefined);
    if (output)
      try {
        const size = (await output.stat()).size;
        const position = Math.max(startup.logStart, size - 8192);
        const buffer = Buffer.alloc(Math.max(0, size - position));
        const { bytesRead } = await output.read(buffer, 0, buffer.length, position);
        diagnostic = buffer.subarray(0, bytesRead).toString('utf8').trim();
      } finally {
        await output.close();
      }
  }
  throw new Error(
    `Loom did not become ready; inspect ${logPath}${diagnostic ? `\n${diagnostic}` : ''}`,
  );
}
/**
 * Ask a service to stop over HTTP. This is the only portable option on Windows, where
 * `process.kill` cannot deliver SIGTERM and the graceful path would never run.
 */
async function requestShutdown(baseUrl: string, dataDir: string): Promise<boolean> {
  let token: string;
  try {
    token = (await readFile(shutdownTokenPath(dataDir), 'utf8')).trim();
  } catch {
    return false;
  }
  if (!token) return false;
  try {
    const response = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { 'x-loom-shutdown': token },
      signal: AbortSignal.timeout(5000),
    });
    await response.arrayBuffer().catch(() => undefined);
    return response.ok;
  } catch {
    return false;
  }
}
function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM 说明进程还在，只是不属于当前用户。
    return errorCode(error) === 'EPERM';
  }
}
async function portFree(baseUrl: string): Promise<boolean> {
  try {
    return (await probe(baseUrl)) === null;
  } catch {
    // 端口被别的服务接管了：我们的进程已经不监听这里。
    return false;
  }
}
/**
 * 停掉 `baseUrl` 上的 Loom 服务。没在跑时返回 null；通过 /api/status 确认身份后才发信号，
 * 因此不会误杀端口上的其他程序，也拒绝 pid 明显不属于服务的应答。
 */
export async function stopService(
  options: { baseUrl: string } = serviceOptions(),
): Promise<ServiceInfo | null> {
  const baseUrl = probeOptions(options.baseUrl);
  const existing = await probe(baseUrl);
  if (!existing) return null;
  if (!Number.isInteger(existing.pid) || existing.pid <= 1 || existing.pid === process.pid) {
    throw new Error(`Refusing to stop pid ${existing.pid}: not a Loom service process`);
  }
  const resultPath = join(existing.dataDir, `.shutdown-${existing.pid}`);
  await rm(resultPath, { force: true });
  let asked = false;
  try {
    asked = await requestShutdown(baseUrl, existing.dataDir);
  } catch {
    // 令牌不可读或请求失败时退回信号；下面仍以进程退出和落盘结果为准。
  }
  if (!asked) {
    try {
      process.kill(existing.pid, 'SIGTERM');
    } catch (error) {
      // 进程已经不在了，按已停止处理；EPERM 等其它错误照常抛出。
      if (errorCode(error) !== 'ESRCH') throw error;
    }
  }
  for (let attempt = 0; attempt < 650; attempt++) {
    if (!alive(existing.pid) && (await portFree(baseUrl))) {
      let result: string;
      try {
        result = await readFile(resultPath, 'utf8');
        await rm(resultPath, { force: true });
      } catch {
        throw new Error('Loom stopped without confirming graceful shutdown; records may be lost');
      }
      if (result !== 'ok') throw new Error(`Loom shutdown failed: ${result}`);
      releaseServiceStart(existing.dataDir, baseUrl, existing.pid);
      return existing;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Loom pid ${existing.pid} did not stop within 65s; records may be lost`);
}
