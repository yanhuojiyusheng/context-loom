import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { lockDataDirectory } from './data-directory-lock.ts';
import { followDiagnostics, parseDiagnosticViewArgs } from './diagnostic-view.ts';
import { followLogs } from './follow-logs.ts';
import { ensureHermesAuthToken } from './hermes-auth.ts';
import { installPi, uninstallPi } from './install.ts';
import { localFetch } from './local-fetch.ts';
import { runtimeModulePath } from './runtime-paths.ts';
import {
  configuredDataDir,
  ensureService,
  findServiceForOffline,
  findServiceReportingFailure,
  probeServiceReportingFailure,
  projectRoot,
  reportServiceProbeFailure,
  reportStartupConfigurationError,
  type ServiceInfo,
  type ServiceOptions,
  type StoppedService,
  serviceOptions,
  stopService,
} from './service.ts';
import { Storage, verifyBackup } from './storage.ts';
import { compactStorage, previewCompactStorage } from './storage-compact.ts';
import {
  migrateStorage,
  preflightRollback,
  recoverMigration,
  rollbackMigration,
} from './storage-migration.ts';
import { assertVersionZeroMigratable } from './storage-migration-legacy.ts';
import { assertNoPendingMigration } from './storage-migration-state.ts';
import { assertOfflineStorageReadable, storageSchemaVersion } from './storage-schema.ts';
import {
  deleteBackup,
  deleteMigrationArtifact,
  requireDataDirectory,
  storageReport,
} from './storage-space.ts';
import { runWrapCommand, wrapUsage } from './wrap.ts';

const usage = `Context Loom ${projectRoot}
Usage:
  loom                 Start the local service (or reuse it) and print the panel URL
  loom start           Start the service, or report the one already running
  loom stop            Stop the running service
  loom restart         Stop the service, then start it again
  loom install pi      Register the pi extension, then start the service
  loom uninstall pi    Remove the managed pi extension (keep records and service)
  loom pair hermes     Print the local pairing command for the Hermes Agent plugin
  loom status          Show the running service identity (never starts it)
  loom logs [--source <s>] [--since <d>] [--id <id>] [--dir <path>] [--json|--raw]   Follow diagnostics
  loom serve           Run the service in the foreground
  loom wrap [--agent <id>] [--upstream <url>] [--no-start] [--] <cmd> [args...]
                       Launch an agent with proxy env vars injected (no config file edits)
  loom storage report                  Show database, logs, backups and migration artifacts (no database scan)
  loom storage backups                 List managed backup files
  loom storage delete-backup <name> [--confirm]   Preview or delete exactly one backup offline
  loom storage delete-artifact <name> [--confirm] Preview or delete one migration artifact offline
  loom storage migrate [--confirm]      Preview or migrate offline, retaining original database
  loom storage compact [--confirm]      Preview or losslessly compact database offline (zstd + VACUUM)
  loom storage recover                 Finish an interrupted, verified migration offline
  loom storage rollback [--confirm]     Roll back offline only while database contents are unchanged
  loom compact [--confirm]              Alias for "loom storage compact [--confirm]"
  loom backup <file>   Copy the record database to a new file (service must be stopped)
  loom prune --before <date> [--confirm] Preview or delete finished records older than an ISO date
  loom prune --keep <n> [--confirm]      Preview or keep only the newest n finished records`;

function portOf(options: ServiceOptions): string {
  return new URL(options.baseUrl).port || '80';
}
function report(info: ServiceInfo, options: ServiceOptions, state: string): void {
  console.log(
    `service: ${info.service} v${info.protocolVersion} · pid ${info.pid} · port ${portOf(options)} · ${state}`,
  );
  console.log(`panel: ${options.baseUrl}`);
  console.log(`records: ${info.dataDir}`);
}
function reportStopped(stopped: StoppedService, options: ServiceOptions): void {
  console.log(`service: stopped · pid ${stopped.pid} · port ${portOf(options)}`);
  if (stopped.cooldownWarning !== undefined)
    console.warn(`Could not clear startup cooldown: ${stopped.cooldownWarning}`);
  if (stopped.receipt.status === 'unconfirmed')
    console.warn('Graceful shutdown receipt unavailable');
  if (stopped.receipt.status === 'failed')
    throw new Error(`Loom shutdown failed: ${stopped.receipt.error}`);
}
async function dataSize(dir: string): Promise<number> {
  let total = 0;
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    const stat = await lstat(path);
    if (stat.isDirectory()) total += await dataSize(path);
    else if (stat.isFile()) total += stat.size;
  }
  return total;
}

async function reportDataSize(dir: string): Promise<void> {
  try {
    const bytes = await dataSize(dir);
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    console.log(`data size: ${Number(value.toFixed(1))} ${units[unit]} (${bytes} bytes)`);
  } catch (error) {
    console.log(`data size: unknown (${error instanceof Error ? error.message : String(error)})`);
  }
}

function noArgs(command: string, args: string[]): void {
  if (args.length !== 1) throw new Error(`Usage: loom ${command}`);
}

/**
 * The record database is owned by the running service; offline commands refuse to touch it
 * while that process is alive, then hold the same directory lock the service uses.
 */
async function withOfflineDatabase<T>(
  options: ServiceOptions,
  run: (path: string) => T,
): Promise<T> {
  const running = await findServiceForOffline(options.baseUrl);
  if (running) throw new Error(`Service is running (pid ${running.pid}); run "loom stop" first.`);
  requireDataDirectory(options.dataDir);
  const database = join(options.dataDir, 'loom.sqlite');
  assertNoPendingMigration(database);
  if (!existsSync(database)) throw new Error(`No record database at ${database}`);
  const release = lockDataDirectory(options.dataDir);
  try {
    return run(database);
  } finally {
    release();
  }
}

function requireRecordDatabase(dataDir: string): void {
  requireDataDirectory(dataDir);
  const database = join(dataDir, 'loom.sqlite');
  assertNoPendingMigration(database);
  if (!existsSync(database)) throw new Error(`No record database at ${database}`);
}

function assertMigratePreviewSchema(database: string): void {
  let fileStat: Stats;
  try {
    fileStat = statSync(database);
  } catch {
    throw new Error(`No record database at ${database}`);
  }
  if (!fileStat.isFile()) throw new Error(`Not a SQLite database: ${database}`);
  const bytes = Buffer.alloc(100);
  const fd = openSync(database, 'r');
  try {
    if (
      readSync(fd, bytes, 0, 100, 0) !== 100 ||
      bytes.toString('utf8', 0, 16) !== 'SQLite format 3\0'
    )
      throw new Error(`Not a SQLite database: ${database}`);
  } finally {
    closeSync(fd);
  }
  const version = bytes.readUInt32BE(60);
  if (version > storageSchemaVersion) throw new Error(`Unsupported database version ${version}`);
  if (version === storageSchemaVersion)
    throw new Error(`Database schema ${version} is already up to date; no migration needed`);
  if (version === 0) assertVersionZeroMigratable(database, storageSchemaVersion);
}

function withOfflineStorage<T>(options: ServiceOptions, run: (storage: Storage) => T): Promise<T> {
  return withOfflineDatabase(options, (path) => {
    assertOfflineStorageReadable(path);
    const storage = new Storage(path);
    try {
      return run(storage);
    } finally {
      storage.close();
    }
  });
}

function assertBackupTargetAvailable(destination: string): void {
  const parent = dirname(destination);
  let parentStat: Stats;
  try {
    parentStat = statSync(parent);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT')
      throw new Error(`Backup target parent directory does not exist: ${parent}`);
    if (code === 'ENOTDIR') throw new Error(`Backup target parent is not a directory: ${parent}`);
    throw new Error(
      `Cannot inspect backup target parent directory: ${parent} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!parentStat.isDirectory())
    throw new Error(`Backup target parent is not a directory: ${parent}`);
  let targetStat: Stats;
  try {
    targetStat = lstatSync(destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    if (code === 'ENOTDIR') throw new Error(`Backup target parent is not a directory: ${parent}`);
    throw new Error(
      `Cannot inspect backup target: ${destination} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (targetStat.isSymbolicLink())
    throw new Error(`Backup target already exists as a symbolic link: ${destination}`);
  throw new Error(`Backup target already exists: ${destination}`);
}

async function backupCommand(options: ServiceOptions, args: string[]): Promise<void> {
  const target = args[0];
  if (args.length !== 1 || !target) throw new Error('Usage: loom backup <file>');
  const destination = resolve(target);
  if (destination === resolve(options.dataDir, 'loom.sqlite'))
    throw new Error('Backup target is the live database');
  assertBackupTargetAvailable(destination);
  await withOfflineStorage(options, (storage) => {
    const temporary = `${destination}.${randomUUID()}.tmp`;
    closeSync(openSync(temporary, 'wx', 0o600));
    try {
      storage.backupTo(temporary);
      const check = verifyBackup(temporary);
      if (check.integrity !== 'ok')
        throw new Error(`Backup integrity check failed: ${check.integrity}`);
      linkSync(temporary, destination);
      console.log(
        `backup: ${destination} · ${statSync(destination).size} bytes · integrity ok · schema v${check.version}`,
      );
    } finally {
      rmSync(temporary, { force: true });
    }
  });
}

async function pruneCommand(options: ServiceOptions, args: string[]): Promise<void> {
  let before: string | undefined;
  let keepLatest: number | undefined;
  let confirm = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === '--confirm') {
      confirm = true;
      continue;
    }
    if (argument !== '--before' && argument !== '--keep')
      throw new Error(`Unknown option: ${argument ?? '<missing>'}`);
    const value = args[++index];
    if (!value) throw new Error(`Missing value for ${argument}`);
    if (argument === '--before') {
      const iso = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z)?$/u.exec(value);
      if (!iso) throw new Error(`Invalid date: ${value}`);
      const canonical = `${iso[1]}T${iso[2] ?? '00:00:00'}.${(iso[3] ?? '').padEnd(3, '0')}Z`;
      const date = new Date(canonical);
      if (!Number.isFinite(date.getTime()) || date.toISOString() !== canonical)
        throw new Error(`Invalid date: ${value}`);
      before = canonical;
    } else {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw new Error(`Invalid count: ${value}`);
      keepLatest = Number(value);
    }
  }
  if ((before === undefined) === (keepLatest === undefined))
    throw new Error('Use exactly one of --before <date> or --keep <n>');
  const policy = {
    ...(before === undefined ? {} : { before }),
    ...(keepLatest === undefined ? {} : { keepLatest }),
  };
  const result = confirm
    ? await withOfflineStorage(options, (storage) => storage.pruneRecords(policy))
    : await withOfflineDatabase(options, (path) => {
        assertOfflineStorageReadable(path);
        return Storage.previewPrune(path, policy);
      });
  const action = confirm ? 'deleted' : 'would delete';
  const markers = confirm ? 'deletion marker(s)' : 'existing deletion markers';
  const note = confirm ? '' : ' · pass --confirm to delete';
  console.log(
    `prune: ${action} ${result.deleted} record(s) · ${result.retainedInProgress} in-progress retained · pi history untouched · ${result.retainedDeletionMarkers} ${markers} retained to prevent deleted requests from reappearing${note}`,
  );
}

async function storageCommand(options: ServiceOptions, args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if ((action === 'report' || action === 'backups') && rest.length === 0) {
    const report = storageReport(options.dataDir);
    console.log(JSON.stringify(action === 'report' ? report : report.backups, null, 2));
    return;
  }
  const confirm = rest.at(-1) === '--confirm';
  const values = confirm ? rest.slice(0, -1) : rest;
  if (
    (action === 'delete-backup' || action === 'delete-artifact') &&
    values.length === 1 &&
    values[0]
  ) {
    const running = await findServiceForOffline(options.baseUrl);
    if (running) throw new Error('Service is running; run "loom stop" first.');
    const remove = action === 'delete-backup' ? deleteBackup : deleteMigrationArtifact;
    console.log(JSON.stringify(remove(options.dataDir, values[0], confirm), null, 2));
    return;
  }
  if (action === 'compact' && values.length === 0) {
    if (!confirm) {
      const preview = await withOfflineDatabase(options, (path) => previewCompactStorage(path));
      console.log(
        JSON.stringify(
          {
            ...preview,
            note: 'Preview only (service must be stopped). Pass --confirm to run lossless zstd compaction and VACUUM.',
          },
          null,
          2,
        ),
      );
      return;
    }
    const result = await withOfflineDatabase(options, (path) =>
      compactStorage(path, { onProgress: (phase) => console.error(`compact: ${phase}`) }),
    );
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (
    (action === 'migrate' || action === 'rollback' || action === 'recover') &&
    values.length === 0
  ) {
    if (action === 'recover' && confirm) throw new Error('Usage: loom storage recover');
    if (action !== 'recover' && !confirm) {
      requireRecordDatabase(options.dataDir);
      if (action === 'rollback') preflightRollback(options.dataDir);
      else if (action === 'migrate')
        assertMigratePreviewSchema(join(options.dataDir, 'loom.sqlite'));
      const report = storageReport(options.dataDir);
      console.log(
        `Preview: ${action} ${join(options.dataDir, 'loom.sqlite')}. Service must be stopped. Pass --confirm to apply.`,
      );
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const running = await findServiceForOffline(options.baseUrl);
    if (running) throw new Error('Service is running; run "loom stop" first.');
    if (action === 'recover') requireDataDirectory(options.dataDir);
    else requireRecordDatabase(options.dataDir);
    const progress = (phase: string) => console.error(`storage: ${phase}`);
    if (action === 'migrate')
      console.log(
        JSON.stringify(migrateStorage(options.dataDir, { onProgress: progress }), null, 2),
      );
    else if (action === 'rollback') {
      rollbackMigration(options.dataDir, { onProgress: progress });
      console.log('rollback complete; former active database retained as pre-rollback backup.');
    } else {
      recoverMigration(options.dataDir);
      console.log('recovery complete (or no pending migration).');
    }
    return;
  }
  throw new Error(
    'Usage: loom storage report|backups|delete-backup <name> [--confirm]|delete-artifact <name> [--confirm]|compact [--confirm]|migrate [--confirm]|recover|rollback [--confirm]',
  );
}

/**
 * Startup-class errors raised outside `ensureService()`. Port occupancy comes from a probe;
 * a bad `LOOM_PORT`/`LOOM_URL` is a configuration failure. Anything else keeps its old exit.
 */
async function reportStartupClassFailure(error: unknown, baseUrl: string): Promise<void> {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'LOOM_PORT_OCCUPIED' || code === 'LOOM_STARTUP_REPORTED_FAILURE')
    await reportServiceProbeFailure(error, baseUrl);
  else if (
    code === 'LOOM_INVALID_PORT' ||
    code === 'LOOM_INVALID_ADDRESS' ||
    code === 'ERR_INVALID_URL'
  )
    await reportStartupConfigurationError(error);
}

/** `serviceOptions()` for read-only commands: report a bad setting, then fail as before. */
async function serviceOptionsReportingFailure() {
  try {
    return serviceOptions();
  } catch (error) {
    await reportStartupConfigurationError(error);
    throw error;
  }
}

async function main(args: string[]): Promise<void> {
  const [command, target] = args;
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(usage);
    return;
  }

  if (command === 'wrap' && (target === '--help' || target === '-h')) {
    console.log(wrapUsage);
    return;
  }

  if (command === 'uninstall') {
    if (target !== 'pi' || args.length !== 2) throw new Error('Usage: loom uninstall pi');
    console.log((await uninstallPi()) ? 'pi extension removed.' : 'pi extension is not installed.');
    console.log('Restart pi to apply. Records and running service are preserved.');
    return;
  }

  if (command === 'logs') {
    const options = parseDiagnosticViewArgs(args.slice(1));
    const dataDir =
      options.directory === undefined
        ? configuredDataDir()
        : resolve(options.directory.replace(/^~(?=$|[\\/])/, () => homedir()));
    const fallback = join(homedir(), '.context-loom-startup.jsonl');
    if (options.mode === 'raw') {
      console.error(
        `Following Loom logs in ${dataDir} and the startup fallback. Press Ctrl+C to exit.`,
      );
      const raw = [
        join(dataDir, 'recording.jsonl'),
        join(dataDir, 'startup.jsonl'),
        join(dataDir, 'service.log'),
        fallback,
      ];
      await followLogs(raw);
      return;
    }
    console.error(
      `Following Loom diagnostics in ${dataDir} and the startup fallback. Press Ctrl+C to exit.`,
    );
    await followDiagnostics(dataDir, fallback, options);
    return;
  }

  // A bad credential-free setting (LOOM_PORT/LOOM_URL) is a startup failure even here, where
  // nothing starts a service: without this the raw stack is the only trace, so `loom logs` --
  // the command that exists to explain startup problems -- would show nothing.
  const options = await serviceOptionsReportingFailure();
  // Only the foreground `serve` may ask the OS for a port: `start` must know the address before it
  // spawns the child, and cannot probe port 0. Checked after parsing so a port-0 LOOM_URL is
  // rejected too, and reported as a configuration failure instead of a raw stack.
  if (command !== 'serve' && Number(new URL(options.baseUrl).port || 80) === 0) {
    const error = Object.assign(new Error('Port 0 requires the foreground `loom serve` command'), {
      code: 'LOOM_INVALID_PORT',
    });
    await reportStartupConfigurationError(error);
    throw error;
  }
  if (command === 'storage') {
    await storageCommand(options, args.slice(1));
    return;
  }
  if (command === 'compact') {
    await storageCommand(options, ['compact', ...args.slice(1)]);
    return;
  }
  if (command === 'backup') {
    await backupCommand(options, args.slice(1));
    return;
  }
  if (command === 'prune') {
    await pruneCommand(options, args.slice(1));
    return;
  }
  if (command === 'wrap') {
    process.exitCode = await runWrapCommand(args.slice(1), options);
    return;
  }
  if (command === 'pair') {
    if (target !== 'hermes' || args.length !== 2) {
      throw new Error('Usage: loom pair hermes');
    }
    const token = ensureHermesAuthToken(options.dataDir);
    console.log('Pair Hermes Agent with this local Context Loom server:');
    console.log(`  hermes loom --pair ${token}`);
    console.log('');
    console.log('Or set LOOM_AUTH_TOKEN in your Hermes profile environment.');
    return;
  }
  if (command === 'install') {
    if (target !== 'pi') {
      throw new Error(`Only "loom install pi" is supported (got: ${target ?? '<missing target>'})`);
    }
    if (args.length !== 2) throw new Error('Usage: loom install pi');
    const extensionFile = runtimeModulePath('extensions/pi');
    const installed = await installPi(extensionFile);
    console.log(`pi extension: ${installed}`);
  } else if (
    command !== undefined &&
    command !== 'status' &&
    command !== 'serve' &&
    command !== 'start' &&
    command !== 'stop' &&
    command !== 'restart'
  ) {
    console.error(`Unknown command: ${command}\n\n${usage}`);
    process.exitCode = 1;
    return;
  }

  if (command === 'serve') {
    noArgs('serve', args);
    await import('./server-main.ts');
    return;
  }

  if (command === 'status') {
    noArgs('status', args);
    const probed = await probeServiceReportingFailure(options.baseUrl);
    if (probed.kind === 'ready') {
      report(probed.info, options, 'running');
    } else if (probed.kind === 'starting') {
      const pid = probed.pid === undefined ? '' : `pid ${probed.pid} · `;
      console.log(`service: starting · ${pid}port ${portOf(options)}`);
      console.log(`panel: ${options.baseUrl}`);
      console.log(`records: ${probed.dataDir ?? options.dataDir}`);
    } else {
      console.log(`service: not running · port ${portOf(options)}`);
      console.log(`records: ${options.dataDir}`);
    }
    await reportDataSize(
      probed.kind === 'ready'
        ? probed.info.dataDir
        : probed.kind === 'starting' && probed.dataDir !== undefined
          ? probed.dataDir
          : options.dataDir,
    );
    return;
  }

  if (command === 'stop') {
    noArgs('stop', args);
    const stopped = await stopService(options);
    if (stopped) reportStopped(stopped, options);
    else console.log(`service: not running · port ${portOf(options)}`);
    return;
  }

  if (command === 'restart') {
    noArgs('restart', args);
    // stopService() probes before stopping; a foreign listener there is a startup-class failure
    // rather than a reason to write nothing.
    let stopped: StoppedService | null;
    try {
      stopped = await stopService(options);
    } catch (error) {
      await reportStartupClassFailure(error, options.baseUrl);
      throw error;
    }
    if (stopped) reportStopped(stopped, options);
    report(await ensureService(options), options, stopped ? 'restarted' : 'started');
    return;
  }

  if (command === 'start') noArgs('start', args);
  const running = await findServiceReportingFailure(options.baseUrl);
  const service =
    running && resolve(running.dataDir) === resolve(options.dataDir)
      ? running
      : await ensureService(options);
  if (command === 'install') {
    if (
      !Array.isArray(service.capabilities) ||
      !service.capabilities.includes('pi-session-sync-v1')
    ) {
      throw new Error(
        'The running service does not support pi history sync. Extension installed; run "loom restart", then "loom install pi" again.',
      );
    }
    try {
      const response = await localFetch(`${options.baseUrl}/api/pi/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'all' }),
        signal: AbortSignal.timeout(2000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      console.log('pi history sync scheduled. View progress in the panel.');
    } catch (error) {
      throw new Error(
        'Unable to schedule pi history sync. Extension installed; inspect the service and retry "loom install pi".',
        { cause: error },
      );
    }
  }
  report(service, options, running ? 'already running' : 'started');
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`loom: ${message}`);
  if (error instanceof Error && error.cause instanceof Error && error.cause.message) {
    console.error(`  cause: ${error.cause.message}`);
  }
  if (process.env.LOOM_DEBUG === '1' && error instanceof Error && error.stack) {
    console.error(error.stack);
  }
  process.exitCode = 1;
}
