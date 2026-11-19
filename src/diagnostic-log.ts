import { appendFile, mkdir, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

const maxFileBytes = 2 * 1024 * 1024;
const maxPending = 1024;
const batchSize = 128;
const retryMs = 5000;

// Worker errors carry codes separately. Messages and stacks can embed request content.
export function diagnosticError(error: unknown) {
  const { code, errcode, name } = (error ?? {}) as {
    code?: unknown;
    errcode?: unknown;
    name?: unknown;
  };
  const safeCode =
    typeof code === 'string' && /^(?:E[A-Z0-9_]{1,47}|LOOM_[A-Z_]{1,42})$/.test(code);
  return {
    ...(safeCode ? { code } : {}),
    ...(!safeCode &&
    typeof name === 'string' &&
    /^(?:Error|TypeError|RangeError|SyntaxError|AbortError|TimeoutError)$/.test(name)
      ? { type: name }
      : {}),
    ...(typeof errcode === 'number' && Number.isSafeInteger(errcode)
      ? { sqliteCode: errcode }
      : {}),
  };
}

async function append(path: string, data: string): Promise<void> {
  try {
    if ((await stat(path)).size + Buffer.byteLength(data) > maxFileBytes)
      await rename(path, `${path}.1`);
  } catch (error) {
    // A different launcher may have just rotated the startup log.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await appendFile(path, data, { mode: 0o600 });
}

/** Bounded, best-effort diagnostics. Callers supply only approved metadata. */
export class DiagnosticLog {
  private readonly lines: string[] = [];
  private pending: Promise<void> | undefined;
  private dropped = 0;
  private retryAt = 0;

  private readonly path: string;
  private readonly fallbackPath: string | undefined;

  constructor(path: string, fallbackPath?: string) {
    this.path = path;
    this.fallbackPath = fallbackPath;
  }

  private line(event: string, fields: Record<string, unknown>): string {
    return `${JSON.stringify({ time: new Date().toISOString(), pid: process.pid, event, ...fields })}\n`;
  }

  write(event: string, fields: Record<string, unknown>): void {
    if (this.lines.length >= maxPending || Date.now() < this.retryAt) {
      this.dropped++;
      return;
    }
    this.lines.push(this.line(event, fields));
    this.pending ??= new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.drain());
  }

  private async drain(): Promise<void> {
    try {
      while (this.lines.length) {
        const batch = this.lines.splice(0, batchSize);
        const dropped = this.dropped;
        this.dropped = 0;
        const data = batch.join('') + (dropped ? this.line('log_dropped', { count: dropped }) : '');
        try {
          await mkdir(dirname(this.path), { recursive: true });
          await append(this.path, data);
        } catch (error) {
          if (this.fallbackPath) {
            try {
              await append(this.fallbackPath, data);
              continue;
            } catch {
              // Both files are unavailable. Report one safe sample below.
            }
          }
          this.dropped += dropped + batch.length + this.lines.length;
          this.lines.length = 0;
          this.retryAt = Date.now() + retryMs;
          console.error(
            `[loom] Diagnostic log unavailable (${JSON.stringify(diagnosticError(error))}), dropped ${this.dropped} entries. First event: ${batch[0]?.trimEnd()}`,
          );
        }
      }
    } finally {
      this.pending = undefined;
    }
  }

  async flush(timeoutMs = 500): Promise<void> {
    if (!this.pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
}
