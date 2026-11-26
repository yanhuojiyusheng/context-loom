import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

export interface RpcEvent {
  type: string;
  id?: string;
  success?: boolean;
  messages?: Array<{ stopReason?: string }>;
  assistantMessageEvent?: { type: string; delta?: string };
}

/** Keep non-protocol output for failure diagnostics without dropping subsequent events. */
export function readRpcOutput(
  input: Readable,
  onEvent: (event: RpcEvent) => void,
  onDiagnostic: (line: string) => void,
): void {
  createInterface({ input, crlfDelay: Infinity }).on('line', (line) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      onDiagnostic(line);
      return;
    }
    if (value && typeof value === 'object' && 'type' in value && typeof value.type === 'string') {
      onEvent(value as RpcEvent);
    } else {
      onDiagnostic(line);
    }
  });
}
