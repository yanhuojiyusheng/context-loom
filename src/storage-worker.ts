import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { type Completion, type CreateRecord, Storage } from './storage.ts';

if (!parentPort) throw new Error('Storage worker requires a parent');
const port = parentPort;
let storage: Storage;
try {
  mkdirSync(dirname(workerData as string), { recursive: true, mode: 0o700 });
  storage = new Storage(workerData as string);
  storage.recover();
  port.postMessage({ ready: true });
} catch (error) {
  port.postMessage({ ready: false, error: String(error) });
  port.close();
  throw error;
}
port.on('message', ({ id, method, args }: { id: number; method: string; args: unknown[] }) => {
  try {
    let result: unknown;
    switch (method) {
      case 'create':
        result = storage.create(args[0] as CreateRecord);
        break;
      case 'complete':
        result = storage.complete(args[0] as string, args[1] as Completion);
        break;
      case 'list':
        result = storage.list();
        break;
      case 'get':
        result = storage.get(args[0] as string);
        break;
      case 'delete':
        result = storage.delete(args[0] as string);
        break;
      case 'close':
        storage.close();
        port.postMessage({ id });
        port.close();
        return;
      default:
        throw new Error(`Unknown storage operation: ${method}`);
    }
    port.postMessage({ id, result });
  } catch (error) {
    port.postMessage({ id, error: String(error) });
  }
});
