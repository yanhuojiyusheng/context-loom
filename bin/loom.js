#!/usr/bin/env node
// Source checkouts run the TS CLI directly; npm packages ship compiled JS in dist/.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error(`Context Loom requires Node.js 24 or newer (running ${process.versions.node}).`);
  process.exit(1);
}

const sourceCli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const builtCli = fileURLToPath(new URL('../dist/src/cli.js', import.meta.url));
const cli = existsSync(sourceCli) ? sourceCli : builtCli;
if (!existsSync(cli)) {
  console.error('Context Loom CLI is missing. Run "pnpm build" in a source checkout.');
  process.exit(1);
}
const child = spawn(process.execPath, [cli, ...process.argv.slice(2)], { stdio: 'inherit' });
const signals =
  process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
const handlers = signals.map((signal) => {
  const forward = () => child.kill(signal);
  process.on(signal, forward);
  return [signal, forward];
});
function stopForwarding() {
  for (const [signal, forward] of handlers) process.off(signal, forward);
}
child.on('error', (error) => {
  stopForwarding();
  console.error(error);
  process.exitCode = 1;
});
child.on('exit', (code, signal) => {
  stopForwarding();
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
