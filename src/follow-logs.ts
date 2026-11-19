import { type FileHandle, open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const recentLines = 20;
const chunkSize = 64 * 1024;

// Scan backward so a large service.log can be opened without reading it all.
async function recentStart(file: FileHandle, size: number, buffer: Buffer): Promise<number> {
  let lines = 0;
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - buffer.length);
    const { bytesRead } = await file.read(buffer, 0, end - start, start);
    for (let index = bytesRead - 1; index >= 0; index--) {
      const position = start + index;
      if (position !== size - 1 && buffer[index] === 10 && ++lines === recentLines)
        return position + 1;
    }
    end = start;
  }
  return 0;
}

function writeOutput(data: string | Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(data, (error) => (error ? reject(error) : resolve()));
  });
}

export async function followLogs(paths: string[]): Promise<void> {
  const logs = paths.map((path) => ({ path, identity: '', offset: 0, error: '' }));
  const buffer = Buffer.alloc(chunkSize);
  let initial = true;
  let activePath = '';
  for (;;) {
    for (const log of logs) {
      try {
        // Close between polls so readers do not keep rotated logs open.
        const file = await open(log.path, 'r');
        try {
          const stat = await file.stat();
          if (!stat.isFile())
            throw Object.assign(new Error('Expected a log file'), { code: 'EISDIR' });
          const identity = `${stat.dev}:${stat.ino}`;
          if (initial) log.offset = await recentStart(file, stat.size, buffer);
          else if (identity !== log.identity || stat.size < log.offset) log.offset = 0;
          log.identity = identity;
          log.error = '';
          while (log.offset < stat.size) {
            const length = Math.min(buffer.length, stat.size - log.offset);
            const { bytesRead } = await file.read(buffer, 0, length, log.offset);
            if (!bytesRead) break;
            if (activePath !== log.path) {
              await writeOutput(`${activePath ? '\n' : ''}==> ${log.path} <==\n`);
              activePath = log.path;
            }
            await writeOutput(buffer.subarray(0, bytesRead));
            log.offset += bytesRead;
          }
        } finally {
          await file.close();
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (code === 'ENOENT') continue;
        if (!['ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'EBUSY'].includes(code)) throw error;
        if (log.error !== code) console.error(`Unable to read ${log.path} (${code}), retrying`);
        log.error = code;
      }
    }
    initial = false;
    await delay(250);
  }
}
