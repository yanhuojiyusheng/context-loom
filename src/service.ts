import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import { access, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { dataDirectoryLocked } from './data-directory-lock.ts';
import { DiagnosticLog, directoryKey as diagnosticDirectoryKey } from './diagnostic-log.ts';
import { localFetch } from './local-fetch.ts';
import { projectRoot, runtimeModulePath } from './runtime-paths.ts';
import {
  coordinateServiceStart,
  managedServiceProcess,
  processAlive,
  processStart,
  releaseServiceStart,
  sameAliveProcess,
} from './service-startup.ts';
import { defaultWriteQueueLimits } from './write-queue.ts';

export { projectRoot };

function isExecutableBinary(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the Node.js executable for spawning the background Loom server.
 * When running inside Node.js, reuse `process.execPath`; when running inside a Bun runtime or
 * compiled Bun binary (such as OpenCode), resolve `node` on PATH so Loom still launches under Node.
 */
export function resolveNodeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  versions: Record<string, string | undefined> = process.versions,
  execPath: string = process.execPath,
): string {
  if (!versions.bun) return execPath;
  const rawPath = env.PATH ?? env.Path ?? '';
  const pathSep = platform === 'win32' ? ';' : delimiter;
  const dirs = rawPath
    .split(pathSep)
    .map((entry) => entry.trim().replace(/^"(.*)"$/u, '$1'))
    .filter(Boolean);
  const extensions =
    platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((ext) => ext.trim())
          .filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      if (platform === 'win32' && ext) {
        const lower = join(dir, `node${ext.toLowerCase()}`);
        if (isExecutableBinary(lower, platform)) return lower;
        const raw = join(dir, `node${ext}`);
        if (raw !== lower && isExecutableBinary(raw, platform)) return raw;
        continue;
      }
      const candidate = join(dir, ext ? `node${ext}` : 'node');
      if (isExecutableBinary(candidate, platform)) return candidate;
    }
  }
  return 'node';
}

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
  const configured = process.env.LOOM_DATA_DIR;
  return resolve(
    configured === undefined || configured.trim() === ''
      ? join(homedir(), '.context-loom')
      : configured,
  );
}

export function serviceOptions() {
  const explicit = process.env.LOOM_URL || undefined;
  const configuredPort = process.env.LOOM_PORT;
  const port = Number(
    configuredPort === undefined || configuredPort.trim() === '' ? 18900 : configuredPort,
  );
  // 0 asks the OS for a free port. Only a foreground `serve` may use it: it reports the real
  // address once bound, and a fixed port would race any other process between probe and bind.
  if (!explicit && (!Number.isInteger(port) || port < 0 || port > 65535))
    throw Object.assign(new Error('LOOM_PORT must be 0–65535'), { code: 'LOOM_INVALID_PORT' });
  return {
    baseUrl: localAddress(explicit ?? `http://127.0.0.1:${port}`).origin,
    dataDir: configuredDataDir(),
    cliPath: runtimeModulePath('src/cli'),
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
export type ProbeResult =
  | { kind: 'ready'; info: ServiceInfo }
  | { kind: 'starting'; pid?: number; dataDir?: string }
  | { kind: 'none' };

const defaultProbeTimeoutMs = 700;
// A freshly started service can block its event loop briefly (e.g. first history sync).
// Retry timed-out default probes within this bounded window; refused connections and foreign
// HTTP listeners still resolve on the first attempt.
const probeTimeoutRetryWindowMs = 4000;

type ProbeAttempt = ProbeResult | { kind: 'timeout' };

async function probeStateOnce(baseUrl: string, timeoutMs: number): Promise<ProbeAttempt> {
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await localFetch(`${baseUrl}/api/status`, {
      signal,
      redirect: 'error',
      headers: { 'x-loom-probe': '1' },
    });
  } catch {
    return signal.aborted ? { kind: 'timeout' } : { kind: 'none' };
  }
  let info: Partial<ServiceInfo & { starting: boolean; failed: boolean; error: string }> = {};
  try {
    info = await response.json();
  } catch {
    if (signal.aborted) return { kind: 'timeout' };
    /* incompatible listener */
  }
  // A contender owns the port but has not finished opening storage: not ours to call yet,
  // and not a foreign listener either — report "starting" so the caller can wait patiently.
  if (info.service === 'context-loom' && info.protocolVersion === 1 && info.failed === true)
    throw Object.assign(
      new Error(`Loom failed to start: ${info.error ?? 'unknown startup error'}`),
      {
        code: 'LOOM_STARTUP_REPORTED_FAILURE',
      },
    );
  if (info.service === 'context-loom' && info.starting === true) {
    return {
      kind: 'starting',
      ...(typeof info.pid === 'number' ? { pid: info.pid } : {}),
      ...(typeof info.dataDir === 'string' ? { dataDir: info.dataDir } : {}),
    };
  }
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
  return { kind: 'ready', info: info as ServiceInfo };
}

async function probeState(baseUrl: string, timeout?: number): Promise<ProbeResult> {
  const timeoutMs = Math.max(1, Math.floor(timeout ?? defaultProbeTimeoutMs));
  const retry =
    timeout === undefined
      ? { until: performance.now() + probeTimeoutRetryWindowMs, address: new URL(baseUrl) }
      : undefined;
  for (;;) {
    const result = await probeStateOnce(baseUrl, timeoutMs);
    if (result.kind !== 'timeout') return result;
    if (!retry || performance.now() >= retry.until) return { kind: 'none' };
    // Only retry when a local listener actually exists; an unresponsive or refused port without
    // one must resolve immediately instead of waiting out the retry window.
    if ((await probeListener(retry.address)) !== 'connected') return { kind: 'none' };
  }
}

async function probe(baseUrl: string, timeout?: number): Promise<ServiceInfo | null> {
  const result = await probeState(baseUrl, timeout);
  return result.kind === 'ready' ? result.info : null;
}
function probeOptions(baseUrl: string) {
  return localAddress(baseUrl).origin;
}
export async function findService(baseUrl: string, timeout?: number): Promise<ServiceInfo | null> {
  return probe(probeOptions(baseUrl), timeout);
}
/**
 * Offline commands only need to know whether Loom is running. A foreign HTTP listener on the
 * configured port is not Loom, so treat LOOM_PORT_OCCUPIED as not running; the data directory
 * lock still prevents concurrent database access.
 */
export async function findServiceForOffline(
  baseUrl: string,
  timeout?: number,
): Promise<ServiceInfo | null> {
  try {
    return await findService(baseUrl, timeout);
  } catch (error) {
    if (errorCode(error) === 'LOOM_PORT_OCCUPIED') return null;
    throw error;
  }
}
type ListenProbe = 'connected' | 'refused' | 'timeout' | 'error';

async function probeListener(address: URL): Promise<ListenProbe> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: address.hostname, port: Number(address.port || 80) });
    const finish = (value: ListenProbe) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(200);
    socket.once('connect', () => finish('connected'));
    socket.once('error', (error) =>
      finish(errorCode(error) === 'ECONNREFUSED' ? 'refused' : 'error'),
    );
    socket.once('timeout', () => finish('timeout'));
  });
}
const serviceLogRotateBytes = 2 * 1024 * 1024;

async function openServiceOutput(path: string) {
  const file = await open(path, 'a', 0o600);
  try {
    const { size, mode } = await file.stat();
    if (process.platform !== 'win32' && (mode & 0o777) !== 0o600) await file.chmod(0o600);
    if (size < serviceLogRotateBytes) return file;
  } catch (error) {
    await file.close();
    throw error;
  }
  await file.close();
  await rename(path, `${path}.1`);
  return open(path, 'a', 0o600);
}

type LaunchOptions = {
  baseUrl: string;
  cliPath: string;
  dataDir?: string;
  /** Override pre-bind readiness timeout in ms (defaults to 8000ms). */
  initialTimeoutMs?: number;
};
type LaunchTrace = {
  stage: string;
  port?: number;
  childPid?: number;
  listenProbe?: ListenProbe;
  outputOffset?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
};

/**
 * Map a failure to the reason code shown by `loom logs`. Only codes this build can prove are
 * returned; anything else reports the stage alone rather than guessing.
 */
export function startupFailureReason(trace: LaunchTrace, error: unknown): string | undefined {
  const code = errorCode(error);
  if (code === 'LOOM_PORT_OCCUPIED') return 'port_occupied';
  if (code === 'LOOM_STARTUP_REPORTED_FAILURE') return 'probe_failed';
  if (code === 'LOOM_DIRECTORY_LOCKED') return 'directory_locked';
  if (code === 'LOOM_INVALID_PORT') return 'invalid_port';
  if (code === 'LOOM_INVALID_ADDRESS' || code === 'ERR_INVALID_URL') return 'invalid_address';
  if (code === 'EADDRINUSE') return 'port_occupied';
  if (trace.stage === 'spawn' || trace.stage === 'cli_access' || trace.stage === 'open_output')
    return 'launch_failed';
  if (trace.stage === 'directory_mismatch') return 'directory_mismatch';
  if (trace.stage === 'child_exited') return 'child_exited';
  if (trace.stage === 'ready_timeout' || trace.stage === 'await_ready') return 'ready_timeout';
  if (trace.stage === 'directory_locked') return 'directory_locked';
  if (trace.stage === 'configuration') return undefined;
  return undefined;
}

function startupField(trace: LaunchTrace, key: keyof LaunchTrace): unknown {
  return trace[key];
}

export async function writeStartupFailure(
  dataDir: string,
  trace: LaunchTrace,
  error: unknown,
  started: number,
) {
  const log = new DiagnosticLog(
    join(dataDir, 'startup.jsonl'),
    join(homedir(), '.context-loom-startup.jsonl'),
  );
  const reason = startupFailureReason(trace, error);
  log.writeDiagnostic({
    event: 'startup_failed',
    directoryKey: diagnosticDirectoryKey(dataDir),
    ...(reason ? { reason } : {}),
    stage: trace.stage,
    ...(startupField(trace, 'port') === undefined ? {} : { port: trace.port as number }),
    ...(trace.childPid ? { childPid: trace.childPid } : {}),
    ...(trace.listenProbe ? { listenProbe: trace.listenProbe } : {}),
    ...(trace.outputOffset === undefined ? {} : { outputOffset: trace.outputOffset }),
    ...(trace.exitCode === undefined || trace.exitCode === null
      ? {}
      : { exitCode: trace.exitCode }),
    ...(trace.signal === undefined || trace.signal === null ? {} : { signal: trace.signal }),
    elapsedMs: Math.round(performance.now() - started),
    ...(trace.childPid ? { output: 'service.log' as const } : {}),
    error,
  });
  await log.flush(150);
}

/** Failure keys this process saw and has not yet logged a recovery for; bounded to 32 entries. */
const failedTargets = new Map<string, true>();

function targetKey(dataDir: string, port: number): string {
  return `${resolve(dataDir)}|${port}`;
}

/** Remember this process' last startup failure so a later recovery can be logged exactly once. */
export function noteStartupFailure(dataDir: string, baseUrl: string): void {
  let port: number;
  try {
    port = Number(new URL(baseUrl).port || 80);
  } catch {
    return;
  }
  const key = targetKey(dataDir, port);
  failedTargets.delete(key);
  failedTargets.set(key, true);
  while (failedTargets.size > 32) {
    const oldest = failedTargets.keys().next().value;
    if (oldest === undefined) break;
    failedTargets.delete(oldest);
  }
}

/**
 * Log exactly one `startup_ready`: either the child this call actually spawned answered, or a
 * target that failed earlier in this process answers now. A healthy service reused on the first
 * probe is routine and stays silent, so `loom` in a fresh shell does not rewrite the log.
 */
async function reportStartupReady(
  dataDir: string,
  port: number,
  spawnedPid: number | undefined,
  info: ServiceInfo,
): Promise<void> {
  const key = targetKey(dataDir, port);
  const recovered = failedTargets.delete(key);
  const spawned = spawnedPid !== undefined && info.pid === spawnedPid;
  if (!recovered && !spawned) return;
  const log = new DiagnosticLog(
    join(dataDir, 'startup.jsonl'),
    join(homedir(), '.context-loom-startup.jsonl'),
  );
  log.writeDiagnostic({
    event: 'startup_ready',
    reason: 'probe_ready',
    directoryKey: diagnosticDirectoryKey(dataDir),
    ...(Number.isSafeInteger(port) && port > 0 && port <= 65535 ? { port } : {}),
  });
  await log.flush(150);
}

/** Report a failed launch attempt triggered outside `ensureService` (e.g. a pre-probe). */
async function reportIfLaunchFailure(error: unknown, baseUrl: string): Promise<void> {
  const code = errorCode(error);
  if (code !== 'LOOM_PORT_OCCUPIED' && code !== 'LOOM_STARTUP_REPORTED_FAILURE') return;
  let port: number;
  try {
    port = Number(new URL(baseUrl).port || 80);
  } catch {
    return;
  }
  noteStartupFailure(configuredDataDir(), baseUrl);
  await writeStartupFailure(
    configuredDataDir(),
    { stage: 'probe', port },
    error,
    performance.now(),
  );
}

/** `probeState()` fails when the port belongs to another program: that never launched ours. */
export async function probeServiceReportingFailure(baseUrl: string): Promise<ProbeResult> {
  try {
    return await probeState(probeOptions(baseUrl));
  } catch (error) {
    await reportIfLaunchFailure(error, baseUrl);
    throw error;
  }
}

/** `findService()` fails when the port belongs to another program: that never launched ours. */
export async function findServiceReportingFailure(baseUrl: string): Promise<ServiceInfo | null> {
  const result = await probeServiceReportingFailure(baseUrl);
  return result.kind === 'ready' ? result.info : null;
}

/**
 * Report a pre-probe failure (`port_occupied`, reported startup failure) from any CLI entrypoint.
 * Only codes this build can prove are logged; other errors keep their old exit path.
 */
export function reportServiceProbeFailure(error: unknown, baseUrl: string): Promise<void> {
  return reportIfLaunchFailure(error, baseUrl);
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
  const target = options ?? serviceOptions();
  try {
    return await ensureServiceReady(target, dataDir, trace);
  } catch (error) {
    noteStartupFailure(dataDir, target.baseUrl);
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
  if (trace.port === 0) {
    throw Object.assign(new Error('Port 0 requires the foreground `loom serve` command'), {
      code: 'LOOM_INVALID_PORT',
    });
  }
  trace.stage = 'probe';
  const checkDirectory = (info: ServiceInfo) => {
    if (options.dataDir && resolve(info.dataDir) !== dataDir) {
      trace.stage = 'directory_mismatch';
      throw new Error('Loom is already running with a different data directory');
    }
    return info;
  };
  const existing = await probe(address.origin);
  if (existing) {
    const confirmed = checkDirectory(existing);
    await reportStartupReady(dataDir, trace.port, undefined, confirmed);
    return confirmed;
  }
  const logPath = join(dataDir, 'service.log');
  let startup: { pid: number; logStart: number } | undefined;
  let launchedHere = false;
  let launchOutput: { dev: number; ino: number } | undefined;
  let spawnError: Error | undefined;
  let waitingForDirectory = false;
  // A child we spawned can name the exact bind or directory-lock failure over IPC. That evidence
  // outranks the generic probe/exit guess, because the probe only sees "someone else answered".
  let childSignal: { stage: 'bind' | 'directory_locked'; code: string } | undefined;
  let probeFailure: unknown;
  let spawned: import('node:child_process').ChildProcess | undefined;
  let signalArrived!: () => void;
  const signalReceived = new Promise<void>((resolve) => {
    signalArrived = resolve;
  });
  const releaseChild = () => {
    if (!spawned) return;
    spawned.removeAllListeners('message');
    try {
      if (spawned.connected) spawned.disconnect();
    } catch {
      /* the child may have exited already */
    }
    spawned = undefined;
  };
  const startedAt = performance.now();
  const initialTimeoutMs =
    options.initialTimeoutMs !== undefined &&
    Number.isFinite(options.initialTimeoutMs) &&
    options.initialTimeoutMs > 0
      ? options.initialTimeoutMs
      : 8000;
  // Once a live Context Loom process has bound the port and answered `starting: true`, storage
  // recovery or index creation on a large database may legitimately take longer than initialTimeoutMs.
  const startingTimeoutMs = 60_000;
  let deadline = startedAt + initialTimeoutMs;
  let sawStarting = false;
  let startingPid: number | undefined;
  // A probe can fail because an external listener answered first, or because our own child lost
  // the bind race. Only a running child of ours has authority to name the real cause, so keep
  // waiting for its IPC report instead of blaming the transient foreign answer.
  const probeOrChildEvidence = async (): Promise<ProbeResult> => {
    try {
      return await probeState(
        address.origin,
        Math.min(2000, Math.max(1, Math.floor(deadline - performance.now()))),
      );
    } catch (error) {
      if (!startup) throw error;
      if (childSignal) return { kind: 'none' };
      if (!processAlive(startup.pid)) return { kind: 'none' };
      probeFailure = error;
      return { kind: 'none' };
    }
  };
  try {
    while (performance.now() < deadline) {
      if (spawnError) {
        trace.stage = 'spawn';
        throw spawnError;
      }
      // A bound listener can be slow or still opening storage. Give it time without spawning.
      trace.stage = startup || sawStarting ? 'await_ready' : 'probe';
      const result = await probeOrChildEvidence();
      if (result.kind === 'ready') {
        const confirmed = checkDirectory(result.info);
        await reportStartupReady(
          dataDir,
          trace.port,
          launchedHere ? startup?.pid : undefined,
          confirmed,
        );
        return confirmed;
      }
      if (result.kind === 'starting') {
        if (options.dataDir && result.dataDir && resolve(result.dataDir) !== dataDir) {
          trace.stage = 'directory_mismatch';
          throw new Error('Loom is already running with a different data directory');
        }
        sawStarting = true;
        if (result.pid !== undefined) startingPid = result.pid;
        deadline = Math.max(deadline, startedAt + startingTimeoutMs);
      } else if (sawStarting && startingPid !== undefined && !processAlive(startingPid)) {
        break;
      }
      // The child already named its failure; no probe can improve on that evidence.
      if (childSignal) break;
      if (!startup && !sawStarting) trace.listenProbe = await probeListener(address);
      // A timed-out TCP probe is inconclusive. The child's exclusive bind safely arbitrates it.
      if (!startup && !sawStarting && trace.listenProbe !== 'connected') {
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
          // Rotate within the launch coordinator so competing starts don't rotate twice.
          const log = await openServiceOutput(logPath);
          try {
            const { dev, ino, size: logStart } = await log.stat();
            launchOutput = { dev, ino };
            trace.stage = 'spawn';
            const child = spawn(resolveNodeExecutable(), [options.cliPath, 'serve'], {
              detached: true,
              windowsHide: true,
              // The extra IPC fd lets the child report one fixed bind/lock failure; stdout and
              // stderr still go to service.log so a crash keeps its original output.
              stdio: ['ignore', log.fd, log.fd, 'ipc'],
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
            child.on('message', (message) => {
              if (childSignal || !message || typeof message !== 'object') return;
              const { stage, code } = message as { stage?: unknown; code?: unknown };
              if (stage === 'bind' && code === 'EADDRINUSE')
                childSignal = { stage: 'bind', code: 'EADDRINUSE' };
              else if (stage === 'directory_locked' && code === 'LOOM_DIRECTORY_LOCKED')
                childSignal = { stage: 'directory_locked', code: 'LOOM_DIRECTORY_LOCKED' };
              else return;
              signalArrived();
            });
            child.unref();
            spawned = child;
            if (!child.pid) throw new Error('Unable to launch Loom process');
            launchedHere = true;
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
      if (startup && !processAlive(startup.pid)) {
        // Read whatever the child managed to send before it exited.
        let ipcTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            signalReceived,
            new Promise((resolve) => {
              ipcTimer = setTimeout(resolve, 300);
            }),
          ]);
        } finally {
          clearTimeout(ipcTimer);
        }
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } finally {
    releaseChild();
  }
  const startingExited = sawStarting && startingPid !== undefined && !processAlive(startingPid);
  const incompatibleListener =
    !startup &&
    !sawStarting &&
    !waitingForDirectory &&
    !childSignal &&
    trace.listenProbe === 'connected';
  trace.stage = childSignal
    ? childSignal.stage
    : waitingForDirectory
      ? 'directory_locked'
      : (startup && !processAlive(startup.pid)) || startingExited
        ? 'child_exited'
        : incompatibleListener
          ? 'probe'
          : 'ready_timeout';
  let diagnostic = waitingForDirectory
    ? `Data directory is still in use: ${dataDir}; another service or offline Loom command may still be using it`
    : startingExited
      ? `Service process ${startingPid} exited before becoming ready`
      : sawStarting
        ? `Service is still initializing storage after ${Math.round((performance.now() - startedAt) / 1000)}s${startingPid ? ` (pid ${startingPid})` : ''}`
        : '';
  if (!diagnostic && probeFailure && !childSignal)
    diagnostic = probeFailure instanceof Error ? probeFailure.message : String(probeFailure);
  if (startup) {
    const output = await open(logPath, 'r').catch(() => undefined);
    if (output)
      try {
        const { dev, ino, size } = await output.stat();
        if (!launchOutput || (dev === launchOutput.dev && ino === launchOutput.ino)) {
          const position = Math.max(startup.logStart, size - 8192);
          const buffer = Buffer.alloc(Math.max(0, size - position));
          const { bytesRead } = await output.read(buffer, 0, buffer.length, position);
          diagnostic = buffer.subarray(0, bytesRead).toString('utf8').trim() || diagnostic;
        }
      } finally {
        await output.close();
      }
  }
  releaseChild();
  if (incompatibleListener)
    throw Object.assign(
      new Error(`Port occupied by a non-HTTP or incompatible service: ${address.origin}`),
      { code: 'LOOM_PORT_OCCUPIED' },
    );
  const logHint = startup
    ? `inspect ${logPath}`
    : 'inspect startup diagnostics with loom logs --source startup';
  throw Object.assign(
    new Error(`Loom did not become ready; ${logHint}${diagnostic ? `\n${diagnostic}` : ''}`),
    childSignal ? { code: childSignal.code } : {},
  );
}
/**
 * Ask a service to stop over HTTP. This is the only portable option on Windows, where
 * `process.kill` cannot deliver SIGTERM and the graceful path would never run.
 */
async function requestShutdown(
  baseUrl: string,
  pid: number,
  token: string,
): Promise<'accepted' | 'rejected' | 'unknown'> {
  try {
    const response = await localFetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { 'x-loom-shutdown': token, 'x-loom-pid': String(pid) },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    await response.arrayBuffer().catch(() => undefined);
    return response.ok ? 'accepted' : 'rejected';
  } catch {
    return 'unknown';
  }
}
function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}
type ShutdownReceipt =
  | { status: 'confirmed' | 'unconfirmed' }
  | { status: 'failed'; error: string };
export type StoppedService = ServiceInfo & { receipt: ShutdownReceipt; cooldownWarning?: string };

async function shutdownResult(path: string): Promise<ShutdownReceipt> {
  for (let attempt = 0; ; attempt++) {
    let result: string;
    try {
      result = await readFile(path, 'utf8');
    } catch (error) {
      if (errorCode(error) !== 'ENOENT' || attempt === 3) return { status: 'unconfirmed' };
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    await rm(path, { force: true }).catch(() => {});
    return result === 'ok' ? { status: 'confirmed' } : { status: 'failed', error: result };
  }
}

/** Stop the instance in the expected data directory and report its exit separately from its receipt. */
export async function stopService(
  options: ServiceOptions & { expectedPid?: number } = serviceOptions(),
): Promise<StoppedService | null> {
  const baseUrl = probeOptions(options.baseUrl);
  const dataDir = resolve(options.dataDir);
  // Capture the managed identity before reading the token or discovering the listener.
  // A later launch record must never authorize sending a signal to a replacement.
  const original = managedServiceProcess(dataDir, baseUrl);
  const token = (await readFile(shutdownTokenPath(dataDir), 'utf8').catch(() => '')).trim();
  const probed = await probeState(baseUrl);
  const existing: ServiceInfo | null =
    probed.kind === 'ready'
      ? probed.info
      : probed.kind === 'starting' && probed.pid !== undefined && probed.dataDir
        ? {
            service: 'context-loom',
            protocolVersion: 1,
            pid: probed.pid,
            dataDir: probed.dataDir,
          }
        : null;
  if (!existing) {
    if (probed.kind === 'none') {
      const listener = await probeListener(new URL(baseUrl));
      if (listener === 'connected')
        throw Object.assign(
          new Error(`Port occupied by a non-HTTP or incompatible service: ${baseUrl}`),
          { code: 'LOOM_PORT_OCCUPIED' },
        );
    }
    return null;
  }
  const { pid } = existing;
  if (resolve(existing.dataDir) !== dataDir)
    throw new Error('Refusing to stop Loom with a different data directory');
  if (options.expectedPid !== undefined && pid !== options.expectedPid)
    throw new Error(`Refusing to stop Loom pid ${pid}: expected pid ${options.expectedPid}`);
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid)
    throw new Error(`Refusing to stop pid ${pid}: not a Loom service process`);

  const start = processStart(pid);
  const changed = () => new Error('Loom listener changed before shutdown; no signal sent');
  if (original && (original.pid !== pid || original.start !== start)) throw changed();
  const managed = () => {
    if (!original) return false;
    const current = managedServiceProcess(dataDir, baseUrl);
    return current?.pid === original.pid && current.start === original.start;
  };
  const unverified = () =>
    new Error(`Refusing to stop Loom pid ${pid}: cannot verify shutdown identity`);
  if (!token && !managed()) throw unverified();
  const resultPath = join(dataDir, `.shutdown-${pid}`);
  await rm(resultPath, { force: true });
  const outcome = token ? await requestShutdown(baseUrl, pid, token) : 'rejected';
  if (outcome !== 'accepted') {
    const listenerState = await probeState(baseUrl).catch((error: unknown) => {
      if (outcome !== 'unknown') throw error;
      return null;
    });
    const listener =
      listenerState?.kind === 'ready'
        ? listenerState.info
        : listenerState?.kind === 'starting' &&
            listenerState.pid !== undefined &&
            listenerState.dataDir !== undefined
          ? { pid: listenerState.pid, dataDir: listenerState.dataDir }
          : null;
    const matches = listener?.pid === pid && resolve(listener.dataDir) === dataDir;
    if (matches && managed()) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch (error) {
        if (errorCode(error) !== 'ESRCH') throw error;
      }
    } else if (outcome === 'rejected') {
      throw matches ? unverified() : changed();
    }
    // A lost HTTP response may follow a valid shutdown. Track the original process and its receipt.
  }
  for (let attempt = 0; attempt < 650; attempt++) {
    if (!sameAliveProcess(pid, start)) {
      let cooldownWarning: string | undefined;
      try {
        releaseServiceStart(dataDir, baseUrl, pid);
      } catch (error) {
        cooldownWarning = error instanceof Error ? error.message : String(error);
      }
      return {
        ...existing,
        receipt: await shutdownResult(resultPath),
        ...(cooldownWarning === undefined ? {} : { cooldownWarning }),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Loom pid ${pid} did not stop within 65s; records may be lost`);
}
