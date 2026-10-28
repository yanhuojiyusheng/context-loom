import { join } from 'node:path';
import { installPi } from './install.ts';
import { ensureService, projectRoot, serviceOptions } from './service.ts';

const usage = `Context Loom ${projectRoot}
Usage:
  loom                 Start the local service (default) and open the panel URL
  loom install pi      Register the pi extension, then start the service
  loom status          Show the running service identity
  loom serve           Run the service in the foreground`;

async function main(args: string[]): Promise<void> {
  const [command, target] = args;
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(usage);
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
  } else if (command !== undefined && command !== 'status' && command !== 'serve') {
    console.error(`Unknown command: ${command}\n\n${usage}`);
    process.exitCode = 1;
    return;
  }

  if (command === 'serve') {
    await import('./server-main.ts');
    return;
  }

  const info = await ensureService(options);
  console.log(`service: ${info.service} v${info.protocolVersion} · pid ${info.pid}`);
  console.log(`panel: ${options.baseUrl}`);
  console.log(`records: ${info.dataDir}`);
}

await main(process.argv.slice(2));
