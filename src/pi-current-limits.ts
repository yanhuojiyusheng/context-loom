// Shared by the file reader, optional runtime reporter and HTTP endpoint for a single snapshot.
export const piCurrentMaxBytes = 512 * 1024 * 1024;
// Pi JSONL session files are streamed line by line and may span many compactions or image results.
export const defaultPiMaxFileBytes = 2 * 1024 * 1024 * 1024;

export function configuredPiMaxFileBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.LOOM_PI_MAX_FILE_BYTES;
  if (raw === undefined || raw === '') return defaultPiMaxFileBytes;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1)
    throw new Error('LOOM_PI_MAX_FILE_BYTES must be a positive safe integer');
  return value;
}

export function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024 && bytes % (1024 * 1024 * 1024) === 0)
    return `${bytes / (1024 * 1024 * 1024)} GiB`;
  if (bytes >= 1024 * 1024) return `${Number((bytes / (1024 * 1024)).toFixed(1))} MiB`;
  if (bytes >= 1024) return `${Number((bytes / 1024).toFixed(1))} KiB`;
  return `${bytes} B`;
}
