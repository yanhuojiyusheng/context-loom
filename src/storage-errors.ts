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

/**
 * A queued write expired before it reached the worker (no write was started), or after dispatch
 * where its outcome is unknown. Callers must not replay the dispatched case blindly.
 */
export class StorageDeadlineError extends Error {
  /** True when the write may already have reached storage; its result is unknown. */
  readonly dispatched: boolean;
  constructor(dispatched = false) {
    super(
      dispatched
        ? 'Storage write deadline expired while running'
        : 'Storage write deadline expired before dispatch',
    );
    this.name = 'StorageDeadlineError';
    this.dispatched = dispatched;
  }
}

export function isDispatchedDeadlineError(error: unknown): boolean {
  return (error as { dispatched?: unknown } | undefined)?.dispatched === true;
}

/** Missing bodies must be reported instead of displaying a silently shortened history. */
export class PiEntryBodyMissingError extends Error {
  readonly entryId: string;
  constructor(entryId: string) {
    super(`Pi history entry ${entryId} has no stored body; the stored history is incomplete`);
    this.name = 'PiEntryBodyMissingError';
    this.entryId = entryId;
  }
}

// Name-based checks: the worker boundary rebuilds errors, so `instanceof` does not survive it.
export function isPiEntryBodyMissingError(error: unknown): boolean {
  return (error as Error | undefined)?.name === 'PiEntryBodyMissingError';
}

/**
 * The caller's expected history revision no longer matches the active generation, so continuing a
 * paged read would splice two versions of the history together. The name is kept verbatim by
 * `storageErrorInfo`, so the worker boundary still delivers an identifiable error.
 */
export class PiRevisionMismatchError extends Error {
  readonly expected: string;
  readonly actual: string;
  constructor(expected: string, actual: string) {
    super(
      `Pi history changed during the batch read (expected revision ${expected}, now ${actual})`,
    );
    this.name = 'PiRevisionMismatchError';
    this.expected = expected;
    this.actual = actual;
  }
}

export function isPiRevisionMismatch(error: unknown): boolean {
  return (error as Error | undefined)?.name === 'PiRevisionMismatchError';
}

/** A bounded calculation was invalidated by sync; keep the previous snapshot and retry later. */
export class SessionCostHistoryChangedError extends Error {
  constructor() {
    super('Session history changed during cost calculation; background refresh is pending');
    this.name = 'SessionCostHistoryChangedError';
  }
}

export function isSessionCostHistoryChanged(error: unknown): boolean {
  return (error as Error | undefined)?.name === 'SessionCostHistoryChangedError';
}
