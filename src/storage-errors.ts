/**
 * SQLite 失败在 worker 与主线程之间只能传可克隆数据；直接 `String(error)` 会丢掉 code/errcode，
 * 上层就无法区分「短暂 BUSY 可重试」和「永久错误不该重试」。这里统一序列化与还原。
 */
export type StorageErrorInfo = {
  name: string;
  message: string;
  code?: string;
  errcode?: number;
  errstr?: string;
};

const busyPrimaryCodes = new Set([5, 6]); // SQLITE_BUSY, SQLITE_LOCKED（含扩展码的低字节）

export function storageErrorInfo(error: unknown): StorageErrorInfo {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error) };
  const shaped = error as Error & { code?: unknown; errcode?: unknown; errstr?: unknown };
  return {
    name: error.name,
    message: error.message,
    ...(typeof shaped.code === 'string' ? { code: shaped.code } : {}),
    ...(typeof shaped.errcode === 'number' ? { errcode: shaped.errcode } : {}),
    ...(typeof shaped.errstr === 'string' ? { errstr: shaped.errstr } : {}),
  };
}

/** Rebuild a worker error without inventing fields the original did not have. */
export function storageError(info: StorageErrorInfo | string): Error {
  const shaped = typeof info === 'string' ? { name: 'Error', message: info } : info;
  const error = new Error(shaped.message);
  error.name = shaped.name;
  const target = error as Error & { code?: string; errcode?: number; errstr?: string };
  if (shaped.code !== undefined) target.code = shaped.code;
  if (shaped.errcode !== undefined) target.errcode = shaped.errcode;
  if (shaped.errstr !== undefined) target.errstr = shaped.errstr;
  return error;
}

/**
 * Only BUSY/LOCKED are worth repeating: SQLite rolled the transaction back, so a retry cannot
 * duplicate a committed write. Constraint, disk and programming errors stay failures.
 */
export function isTransientStorageError(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown })?.errcode;
  if (typeof errcode === 'number') return busyPrimaryCodes.has(errcode & 0xff);
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message);
}

/** A queued write expired before it reached the worker; no write was started. */
export class StorageDeadlineError extends Error {
  constructor() {
    super('Storage write deadline expired before dispatch');
    this.name = 'StorageDeadlineError';
  }
}
