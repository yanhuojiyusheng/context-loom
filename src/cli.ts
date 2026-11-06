import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { installPi, uninstallPi } from './install.ts';
import {
  ensureService,
  findService,
  projectRoot,
  type ServiceInfo,
  type ServiceOptions,
  serviceOptions,
  stopService,
} from './service.ts';

const usage = `Context Loom ${projectRoot}
Usage:
  loom                 Start the local service (or reuse it) and print the panel URL
  loom start           Start the service, or report the one already running
  loom stop            Stop the running service
  loom restart         Stop the service, then start it again
  loom install pi      Register the pi extension, then start the service
  loom uninstall pi    Remove the managed pi extension (keep records and service)
  loom status          Show the running service identity (never starts it)
  loom serve           Run the service in the foreground`;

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

async function main(args: string[]): Promise<void> {
  const [command, target] = args;
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(usage);
    return;
  }

  if (command === 'uninstall') {
    if (target !== 'pi' || args.length !== 2) throw new Error('Usage: loom uninstall pi');
    console.log((await uninstallPi()) ? 'pi extension removed.' : 'pi extension is not installed.');
    console.log('Restart pi to apply. Records and running service are preserved.');
    return;
  }

  const options = serviceOptions();
  if (command === 'install') {
    if (target !== 'pi') {
      throw new Error(`Only "loom install pi" is supported (got: ${target ?? '<missing target>'})`);
    }
    const extensionFile = join(projectRoot, 'extensions', 'pi.ts');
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
    await import('./server-main.ts');
    return;
  }

  if (command === 'status') {
    noArgs('status', args);
    const info = await findService(options.baseUrl);
    if (!info) {
      console.log(`service: not running · port ${portOf(options)}`);
      console.log(`records: ${options.dataDir}`);
    } else {
      report(info, options, 'running');
    }
    await reportDataSize(info?.dataDir ?? options.dataDir);
    return;
  }

  if (command === 'stop') {
    noArgs('stop', args);
    const stopped = await stopService(options);
    console.log(
      stopped
        ? `service: stopped · pid ${stopped.pid} · port ${portOf(options)}`
        : `service: not running · port ${portOf(options)}`,
    );
    return;
  }

  if (command === 'restart') {
    noArgs('restart', args);
    const stopped = await stopService(options);
    if (stopped) console.log(`service: stopped · pid ${stopped.pid} · port ${portOf(options)}`);
    report(await ensureService(options), options, stopped ? 'restarted' : 'started');
    return;
  }

  if (command === 'start') noArgs('start', args);
  const running = await findService(options.baseUrl);
  const service = running ?? (await ensureService(options));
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
      const response = await fetch(`${options.baseUrl}/api/pi/sync`, {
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

await main(process.argv.slice(2));
