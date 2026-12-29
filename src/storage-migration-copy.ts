import { closeSync, openSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { inflateSync } from 'node:zlib';
import { projectPiEntry } from './pi-entry-projection.ts';
import { jsonHash, projectRecordResponse } from './storage-codec.ts';
import { ContentStore } from './storage-content.ts';
import { type LegacyRecordRow, migrateRecordRow } from './storage-migration-records.ts';
import {
  createStorageSchema,
  lastMigratableSchemaVersion,
  storageSchemaVersion,
} from './storage-schema.ts';
import { SnapshotStore, snapshotUnits } from './storage-snapshots.ts';

/**
 * 离线迁移的核心步骤：把 schema 10 或 11 的只读源库复制成当前 schema 的全新目标库，并提供独立逐条核验。
 *
 * 这里不处理版本发布（rename/fsync/恢复标记）、备份和空间管理，也不接受已被占用的目标路径：
 * 调用方（后续的迁移发布器）负责停服、目录锁和临时文件命名。复制与核验是两个独立函数，
 * 发布器可以先 `migrateStorageCopy()` 再 `verifyStorageCopy()`，在发布前拿到逐条比对的证据。
 *
 * 源库以 `readOnly` 打开并立即 `BEGIN`，整个复制读取同一个快照，不会写入源库（也不会建表、
 * 建索引或改 user_version）。目标库用排他方式新建，失败时删除自己刚建的文件，不留下半成品。
 */

export type CopiedTable =
  | 'records'
  | 'units'
  | 'refs'
  | 'pi_roots'
  | 'pi_sources'
  | 'pi_generations'
  | 'pi_entries'
  | 'pi_hidden'
  | 'pi_sync_state'
  | 'request_costs'
  | 'pi_costs';

/**
 * 派生缓存：目标库保持空表，按新库当前的缓存版本重算。它们不含原始输入，只存可由
 * pi_entries / pi_costs / records / request_costs 再算出来的结果，所以不复制。
 */
export type ClearedTable = 'pi_cost_views' | 'request_cost_unavailable' | 'session_cost_totals';

export type MigrationCopyReport = {
  sourceVersion: number;
  targetVersion: number;
  batchSize: number;
  /** Target physical rows; refs now belong to incremental snapshots. */
  copied: Record<CopiedTable, number>;
  cleared: Record<ClearedTable, number>;
};

export type MigrationVerification = {
  sourceVersion: number;
  targetVersion: number;
  /** Source logical rows; refs are validated against the complete request manifests. */
  compared: Record<CopiedTable, number>;
  cleared: Record<ClearedTable, number>;
  integrity: string;
};

export interface MigrationCopyOptions {
  /** 每批从源库读取的行数；必须为正整数。 */
  batchSize?: number;
  onProgress?: (phase: string) => void;
}

export const defaultMigrationBatchSize = 4096;

const copiedTableOrder: readonly CopiedTable[] = [
  'records',
  'units',
  'refs',
  'pi_roots',
  'pi_sources',
  'pi_generations',
  'pi_entries',
  'pi_hidden',
  'pi_sync_state',
  'request_costs',
  'pi_costs',
];

const clearedTableOrder: readonly ClearedTable[] = [
  'pi_cost_views',
  'request_cost_unavailable',
  'session_cost_totals',
];

/** schema 10 应有的全部表；源库出现别的表说明它不是认识的版本 10，拒绝以免丢掉数据。 */
const schema10Tables: readonly string[] = [...copiedTableOrder, ...clearedTableOrder].sort();

const schema11Tables: readonly string[] = [
  ...schema10Tables.filter((table) => table !== 'pi_entries'),
  'pi_entries',
  'pi_entry_bodies',
].sort();

/** Additive metadata tables introduced within schema 12; older v12 targets may lack them. */
const additiveSchema12Tables = [
  'deleted_requests',
  'loom_settings',
  'context_edits',
  'context_presets',
  'pi_cleaned_sessions',
  'dsh_sources',
  'dsh_cleaned_sessions',
  'dsh_sync_state',
  'agent_sources',
  'agent_cleaned_sessions',
  'agent_sync_state',
] as const;
const additiveSchema12TableSet: ReadonlySet<string> = new Set(additiveSchema12Tables);

const schema12Tables: readonly string[] = [
  ...schema11Tables,
  'content_objects',
  'content_chunks',
  'content_parts',
  'request_snapshots',
  'pi_payloads',
  ...additiveSchema12Tables,
].sort();

type SqlValue = null | number | bigint | string | Uint8Array;
type Row = Record<string, SqlValue>;

const recordColumns = [
  'session_id',
  'branch_id',
  'created_at',
  'status',
  'error',
  'summary',
  'request',
  'forwarded_request',
  'response',
  'raw_response',
  'question',
] as const;

const piProjectionColumns = [
  'role',
  'model',
  'response_model',
  'response_id',
  'name',
  'first_text',
  'preview',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'cache_write_1h_tokens',
  'has_cache_write_1h',
  'total_tokens',
  'text_fields',
] as const;

/** 投影列的 `json_extract` 路径；核验时直接按旧库 SQL 语义重算期望值。 */
const piProjectionPaths: Readonly<Record<string, string>> = {
  role: '$.message.role',
  model: '$.message.model',
  response_model: '$.message.responseModel',
  response_id: '$.message.responseId',
  name: '$.name',
  input_tokens: '$.message.usage.input',
  output_tokens: '$.message.usage.output',
  cache_read_tokens: '$.message.usage.cacheRead',
  cache_write_tokens: '$.message.usage.cacheWrite',
  cache_write_1h_tokens: '$.message.usage.cacheWrite1h',
  total_tokens: '$.message.usage.totalTokens',
};

/**
 * 旧库查询里 `first_text` / `preview` 的等价定义：`content[0].text` 只接受字符串，
 * 否则退回到字符串形态的 `message.content`（与 `projectPiEntry` 的判断顺序一致）。
 */
const firstTextExpr = `CASE WHEN json_type(raw, '$.message.content[0].text') = 'text'
  THEN json_extract(raw, '$.message.content[0].text')
  ELSE CASE WHEN json_type(raw, '$.message.content') = 'text'
    THEN json_extract(raw, '$.message.content') END END`;

const simpleTables: readonly {
  table: CopiedTable;
  columns: readonly string[];
  key: readonly string[];
}[] = [
  { table: 'pi_roots', columns: ['path', 'identity'], key: ['path'] },
  {
    table: 'pi_sources',
    columns: ['id', 'session_id', 'path', 'root', 'identity', 'status', 'active_generation'],
    key: ['id'],
  },
  {
    table: 'pi_generations',
    columns: ['source_id', 'generation', 'offset', 'checkpoint'],
    key: ['source_id', 'generation'],
  },
  {
    table: 'pi_hidden',
    columns: [
      'session_id',
      'source_id',
      'generation',
      'baseline_offset',
      'baseline_identity',
      'baseline_hash',
    ],
    key: ['session_id'],
  },
  {
    table: 'pi_sync_state',
    columns: ['id', 'phase', 'completed', 'failed', 'error', 'failures'],
    key: ['id'],
  },
  { table: 'request_costs', columns: ['record_id', 'snapshot'], key: ['record_id'] },
  {
    table: 'pi_costs',
    columns: ['source_id', 'entry_id', 'content_hash', 'snapshot'],
    key: ['source_id', 'entry_id', 'content_hash'],
  },
];

/**
 * 把 schema 10 源库复制成当前 schema 的新库。源库只读且整个复制在同一个读事务里；目标路径必须
 * 尚不存在。成功返回各表行数与被清空的重算缓存行数，失败时删除刚创建的目标文件。
 */
export function migrateStorageCopy(
  sourcePath: string,
  targetPath: string,
  options: MigrationCopyOptions = {},
): MigrationCopyReport {
  const batchSize = checkedBatchSize(options);
  if (resolve(sourcePath) === resolve(targetPath))
    throw new Error('Migration source and target must be different files');
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  let target: DatabaseSync | undefined;
  let targetCreated = false;
  try {
    source.exec('PRAGMA cache_size=-65536');
    const sourceVersion = userVersion(source);
    checkSourceVersion(sourceVersion);
    expectTableSet(
      source,
      sourceVersion === 10 ? schema10Tables : schema11Tables,
      'source',
      sourceVersion,
    );
    target = createExclusiveTarget(targetPath);
    targetCreated = true;
    target.exec('PRAGMA cache_size=-65536');
    createStorageSchema(target);
    source.exec('BEGIN');
    try {
      const copied = copyAll(source, target, batchSize, options.onProgress);
      const cleared = clearDerivedCaches(source, target);
      source.exec('COMMIT');
      return {
        sourceVersion,
        targetVersion: userVersion(target),
        batchSize,
        copied,
        cleared,
      };
    } catch (error) {
      try {
        source.exec('ROLLBACK');
      } catch {
        // 保留原始错误；回滚失败说明源库连接已不可用，关闭时会再报。
      }
      throw error;
    }
  } catch (error) {
    if (targetCreated) {
      closeQuietly(target);
      target = undefined;
      removeTargetFiles(targetPath);
    }
    throw error;
  } finally {
    closeQuietly(target);
    source.close();
  }
}

/**
 * 逐条核对迁移结果，不做抽样：每张表的行数、records 的响应原文/原始流/投影、pi_entries 的
 * 元信息/原文正文/hash/投影、引用与所有逐列复制表，以及目标库的 integrity_check 和外键。
 *
 * 这里不调用转换函数，而是按 schema 10 的查询语义从源库重算期望值；因此它能发现转换分支漏掉的
 * 损坏，例如 `response IS NULL` 但 `raw_response` 不是合法 deflate 数据的未完成记录。
 */
export function verifyStorageCopy(
  sourcePath: string,
  targetPath: string,
  options: MigrationCopyOptions = {},
): MigrationVerification {
  const batchSize = checkedBatchSize(options);
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  const target = new DatabaseSync(targetPath, { readOnly: true });
  try {
    source.exec('PRAGMA cache_size=-65536');
    target.exec('PRAGMA cache_size=-65536');
    const sourceVersion = userVersion(source);
    checkSourceVersion(sourceVersion);
    const targetVersion = userVersion(target);
    if (targetVersion !== storageSchemaVersion)
      throw new Error(
        `Migration target is schema version ${targetVersion}, expected ${storageSchemaVersion}`,
      );
    expectTableSet(
      source,
      sourceVersion === 10 ? schema10Tables : schema11Tables,
      'source',
      sourceVersion,
    );
    // Version 12 targets prepared by older releases may lack newer additive metadata tables.
    const presentAdditive = additiveSchema12Tables.filter((table) =>
      Boolean(
        target.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name = ?").get(table),
      ),
    );
    const presentAdditiveSet: ReadonlySet<string> = new Set(presentAdditive);
    expectTableSet(
      target,
      schema12Tables.filter(
        (table) => !additiveSchema12TableSet.has(table) || presentAdditiveSet.has(table),
      ),
      'target',
      storageSchemaVersion,
    );
    source.exec('BEGIN');
    try {
      options.onProgress?.('verify target integrity');
      const integrity = String(target.prepare('PRAGMA integrity_check').get()?.integrity_check);
      if (integrity !== 'ok') throw new Error(`Migration target integrity_check: ${integrity}`);
      options.onProgress?.('verify target foreign keys');
      const violations = target.prepare('PRAGMA foreign_key_check').all();
      if (violations.length > 0)
        throw new Error(
          `Migration target has ${violations.length} foreign key violation(s), first: ${JSON.stringify(violations[0])}`,
        );

      for (const table of presentAdditive) {
        if (countRows(target, table) !== 0)
          throw new Error(
            `Migration target ${table} should be empty: legacy sources have no ${table} rows`,
          );
      }
      const compared = emptyCounts();
      compared.units = verifyUnits(source, target, batchSize, options.onProgress);
      compared.records = verifyRecords(source, target, batchSize, options.onProgress);
      compared.refs = verifyReferences(source, target, batchSize, options.onProgress);
      for (const spec of simpleTables)
        compared[spec.table] = verifyTable(source, target, spec, batchSize, options.onProgress);
      compared.pi_entries = verifyPiEntries(source, target, batchSize, options.onProgress);

      const cleared = emptyClearedCounts();
      for (const table of clearedTableOrder) {
        cleared[table] = countRows(source, table);
        const targetRows = countRows(target, table);
        if (targetRows !== 0)
          throw new Error(
            `Migration target derived cache ${table} should be empty for recomputation, found ${targetRows} row(s)`,
          );
      }
      return { sourceVersion, targetVersion, compared, cleared, integrity };
    } finally {
      try {
        source.exec('COMMIT');
      } catch {
        // 只读事务；连接关闭同样会释放快照。
      }
    }
  } finally {
    target.close();
    source.close();
  }
}

/**
 * 复制顺序跟着外键走：records → units/refs → pi_roots/pi_sources/pi_generations → pi_entries。
 * pi_entries 放在最后，它的 generation 与外键目标必须先存在。
 */
function copyAll(
  source: DatabaseSync,
  target: DatabaseSync,
  batchSize: number,
  progress?: (phase: string) => void,
): Record<CopiedTable, number> {
  const copied = emptyCounts();
  copied.units = copyUnits(source, target, batchSize, progress);
  copied.records = copyRecords(source, target, batchSize, progress);
  copied.refs = countRows(target, 'refs');
  for (const spec of simpleTables)
    copied[spec.table] = copyTable(source, target, spec, batchSize, progress);
  copied.pi_entries = copyPiEntries(source, target, batchSize, progress);
  return copied;
}

function copyUnits(
  source: DatabaseSync,
  target: DatabaseSync,
  batchSize: number,
  progress?: (phase: string) => void,
): number {
  const select = source.prepare(
    'SELECT rowid AS _rowid,id,scope,kind,hash,content FROM units WHERE rowid>? ORDER BY rowid LIMIT ?',
  );
  const insert = target.prepare('INSERT INTO units(id,scope,kind,hash,content) VALUES(?,?,?,?,?)');
  const content = new ContentStore(target);
  let cursor = 0,
    copied = 0;
  for (;;) {
    const rows = readBatch(select, cursor, batchSize);
    if (!rows.length) return copied;
    inTransaction(target, () => {
      for (const row of rows) {
        const text = inflateText(row.content, `units id=${row.id} content`);
        parseJson(text, `units id=${row.id} content`);
        insert.run(
          value(row, 'id'),
          value(row, 'scope'),
          value(row, 'kind'),
          value(row, 'hash'),
          content.put(text),
        );
      }
    });
    cursor = batchCursor(rows);
    copied += rows.length;
    progress?.(`copy units: ${copied} rows`);
  }
}

function verifyUnits(
  source: DatabaseSync,
  target: DatabaseSync,
  batchSize: number,
  progress?: (phase: string) => void,
): number {
  expectSameCount(source, target, 'units');
  const select = source.prepare(
    'SELECT rowid AS _rowid,id,scope,kind,hash,content FROM units WHERE rowid>? ORDER BY rowid LIMIT ?',
  );
  const lookup = target.prepare('SELECT id,scope,kind,hash,content FROM units WHERE id=?');
  const content = new ContentStore(target);
  let cursor = 0,
    compared = 0;
  for (;;) {
    const rows = readBatch(select, cursor, batchSize);
    if (!rows.length) return compared;
    for (const row of rows) {
      const saved = lookup.get(value(row, 'id'));
      const label = `units id=${row.id}`;
      if (!saved) throw new Error(`${label} is missing from the target database`);
      for (const column of ['id', 'scope', 'kind', 'hash'])
        expectSameValue(label, column, saved[column], row[column]);
      expectSameValue(
        label,
        'content',
        content.read(Number(saved.content)),
        inflateText(row.content, `${label} source content`),
      );
    }
    cursor = batchCursor(rows);
    compared += rows.length;
    progress?.(`verify units: ${compared} rows`);
  }
}

function verifyReferences(
  source: DatabaseSync,
  target: DatabaseSync,
  batchSize: number,
  progress?: (phase: string) => void,
): number {
  const records = source.prepare(
    'SELECT rowid AS _rowid,id,request,forwarded_request FROM records WHERE rowid>? ORDER BY rowid LIMIT ?',
  );
  const references = source.prepare('SELECT unit_id FROM refs WHERE record_id=? ORDER BY unit_id');
  let cursor = 0,
    compared = 0;
  for (;;) {
    const rows = readBatch(records, cursor, batchSize);
    if (!rows.length) break;
    for (const row of rows) {
      const expected = new Set([
        ...snapshotUnits(String(row.request)),
        ...snapshotUnits(String(row.forwarded_request)),
      ]);
      const actual = references.all(value(row, 'id')).map((ref) => Number(ref.unit_id));
      if (
        !isDeepStrictEqual(
          actual,
          [...expected].sort((a, b) => a - b),
        )
      )
        throw new Error(`refs for record ${row.id} differ from its logical request references`);
      compared += actual.length;
    }
    cursor = batchCursor(rows);
    progress?.(`verify refs: ${compared} rows`);
  }
  expectSameValue('refs', 'source count', countRows(source, 'refs'), compared);
  const content = new ContentStore(target),
    snapshots = new SnapshotStore(target, content);
  const own = target.prepare('SELECT unit_id FROM refs WHERE snapshot_id=? ORDER BY unit_id');
  for (const row of target.prepare('SELECT id,parent_id FROM request_snapshots').iterate()) {
    const expected = snapshotUnits(snapshots.read(Number(row.id)));
    if (row.parent_id !== null)
      for (const id of snapshotUnits(snapshots.read(Number(row.parent_id)))) expected.delete(id);
    const actual = own.all(Number(row.id)).map((ref) => Number(ref.unit_id));
    if (
      !isDeepStrictEqual(
        actual,
        [...expected].sort((a, b) => a - b),
      )
    )
      throw new Error(`snapshot ${row.id} refs differ from its incremental references`);
  }
  const reachable = Number(
    target
      .prepare(`WITH RECURSIVE reachable(id) AS (
    SELECT request FROM records UNION SELECT forwarded_request FROM records
    UNION SELECT s.parent_id FROM request_snapshots s JOIN reachable r ON s.id=r.id WHERE s.parent_id IS NOT NULL
  ) SELECT count(*) AS n FROM reachable`)
      .get()?.n,
  );
  expectSameValue(
    'request_snapshots',
    'reachable count',
    reachable,
    countRows(target, 'request_snapshots'),
  );
  return compared;
}

function copyRecords(
  source: DatabaseSync,
  target: DatabaseSync,
  batchSize: number,
  progress?: (phase: string) => void,
): number {
  const version = userVersion(source);
  const extra = version === 11 ? ',raw_shared,response_model,response_usage' : '';
  const select = source.prepare(
    'SELECT rowid AS _rowid,id,' +
      recordColumns.join(',') +
      extra +
      ' FROM records WHERE rowid>? ORDER BY rowid LIMIT ?',
  );
  const insert = target.prepare(
    'INSERT INTO records(id,' +
      recordColumns.join(',') +
      ',raw_shared,response_model,response_usage) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const content = new ContentStore(target),
    snapshots = new SnapshotStore(target, content);
  let cursor = 0,
    copied = 0;
  for (;;) {
    const rows = readBatch(select, cursor, batchSize);
    if (!rows.length) return copied;
    inTransaction(target, () => {
      for (const row of rows)
        withRowContext(`records id=${row.id}`, () => {
          const migrated =
            version === 10
              ? migrateRecordRow(legacyRecordRow(row))
              : {
                  ...legacyRecordRow({ ...row, response: null, raw_response: null }),
                  response: blobOrNull(row.response),
                  raw_response: blobOrNull(row.raw_response),
                  raw_shared: Number(row.raw_shared),
                  response_model: nullableText(row.response_model),
                  response_usage: nullableText(row.response_usage),
                };
          const scope =
            migrated.session_id === null
              ? `request:${migrated.id}`
              : `session:${migrated.session_id}`;
          insert.run(
            migrated.id,
            migrated.session_id,
            migrated.branch_id,
            migrated.created_at,
            migrated.status,
            migrated.error,
            migrated.summary,
            snapshots.save(scope, migrated.request),
            snapshots.save(scope, migrated.forwarded_request),
            migrated.response === null
              ? null
              : content.put(inflateText(migrated.response, 'response'), { chunk: false }),
            migrated.raw_response === null
              ? null
              : content.put(inflateText(migrated.raw_response, 'raw_response'), { chunk: false }),
            migrated.question ?? null,
            migrated.raw_shared,
            migrated.response_model,
            migrated.response_usage,
          );
        });
    });
    cursor = batchCursor(rows);
    copied += rows.length;
    progress?.(`copy records: ${copied} rows`);
  }
}

function legacyRecordRow(row: Row): LegacyRecordRow {
  return {
    id: String(row.id),
    session_id: nullableText(row.session_id),
    branch_id: nullableText(row.branch_id),
    created_at: String(row.created_at),
    status: String(row.status),
    error: nullableText(row.error),
    summary: String(row.summary),
    request: String(row.request),
    forwarded_request: String(row.forwarded_request),
    response: nullableText(row.response),
    raw_response: blobOrNull(row.raw_response),
    question: nullableText(row.question),
  };
}

/**
 * Pi 原文按字节保存为内容对象，hash 与旧库 sha256(rawText) 克隆身份一致。
 * schema 11 的压缩正文只在只读源连接上还原；投影与在线写入路径使用同一函数。
 */
function copyPiEntries(
  source: DatabaseSync,
  target: DatabaseSync,
  batchSize: number,
  progress?: (phase: string) => void,
): number {
  const select = source.prepare(
    `SELECT rowid AS _rowid, source_id, generation, id, parent_id, type, timestamp, offset, raw
    FROM ${piSourceTable(source)} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
  );
  const content = new ContentStore(target);
  const insert = target.prepare(
    `INSERT INTO pi_entries (source_id, generation, id, parent_id, type, timestamp, offset, hash,
      role, model, response_model, response_id, name, first_text, preview, input_tokens,
      output_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens,
      has_cache_write_1h, total_tokens, text_fields, provider)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertBody = target.prepare(
    'INSERT INTO pi_entry_bodies (source_id, generation, id, body) VALUES (?, ?, ?, ?)',
  );
  let cursor = 0;
  let copied = 0;
  for (;;) {
    const rows = readBatch(select, cursor, batchSize);
    if (rows.length === 0) return copied;
    inTransaction(target, () => {
      for (const row of rows) {
        const rawText = String(value(row, 'raw'));
        const key = `${String(value(row, 'source_id'))}/${String(value(row, 'generation'))}/${String(value(row, 'id'))}`;
        const entry = parseJson(rawText, `pi_entries ${key} raw`);
        const hash = jsonHash(rawText);
        const projection = projectPiEntry(entry);
        insert.run(
          value(row, 'source_id'),
          value(row, 'generation'),
          value(row, 'id'),
          value(row, 'parent_id'),
          value(row, 'type'),
          value(row, 'timestamp'),
          value(row, 'offset'),
          hash,
          projection.role,
          projection.model,
          projection.responseModel,
          projection.responseId,
          projection.name,
          projection.firstText,
          projection.preview,
          projection.input,
          projection.output,
          projection.cacheRead,
          projection.cacheWrite,
          projection.cacheWrite1h,
          projection.hasCacheWrite1h,
          projection.totalTokens,
          projection.textFields,
          projection.provider,
        );
        insertBody.run(
          value(row, 'source_id'),
          value(row, 'generation'),
          value(row, 'id'),
          content.put(rawText),
        );
      }
    });
    cursor = batchCursor(rows);
    copied += rows.length;
    progress?.(`copy pi_entries: ${copied} rows`);
  }
}

/** 逐列原样复制：这些表不改变行形状，直接搬列值（BLOB 也按字节保留）。 */
function copyTable(
  source: DatabaseSync,
  target: DatabaseSync,
  spec: { table: CopiedTable; columns: readonly string[] },
  batchSize: number,
  progress?: (phase: string) => void,
): number {
  const { table, columns } = spec;
  const select = source.prepare(
    `SELECT rowid AS _rowid, ${columns.join(', ')} FROM ${table}
    WHERE rowid > ? ORDER BY rowid LIMIT ?`,
  );
  const insert = target.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  );
  let cursor = 0;
  let copied = 0;
  for (;;) {
    const rows = readBatch(select, cursor, batchSize);
    if (rows.length === 0) return copied;
    inTransaction(target, () => {
      for (const row of rows) insert.run(...columns.map((column) => value(row, column)));
    });
    cursor = batchCursor(rows);
    copied += rows.length;
    progress?.(`copy ${table}: ${copied} rows`);
  }
}

/** 派生缓存显式清空（新建目标本来就是空表），返回源库中被放弃的行数供迁移报告使用。 */
function clearDerivedCaches(
  source: DatabaseSync,
  target: DatabaseSync,
): Record<ClearedTable, number> {
  const cleared = emptyClearedCounts();
  inTransaction(target, () => {
    for (const table of clearedTableOrder) {
      cleared[table] = countRows(source, table);
      target.prepare(`DELETE FROM ${table}`).run();
    }
  });
  return cleared;
}

function verifyRecords(
  source: DatabaseSync,
  target: DatabaseSync,
  batchSize: number,
  progress?: (phase: string) => void,
): number {
  expectSameCount(source, target, 'records');
  const version = userVersion(source);
  const select = source.prepare(
    'SELECT rowid AS _rowid,id,' +
      recordColumns.join(',') +
      (version === 11 ? ',raw_shared,response_model,response_usage' : '') +
      ' FROM records WHERE rowid>? ORDER BY rowid LIMIT ?',
  );
  const lookup = target.prepare(
    'SELECT ' +
      recordColumns.join(',') +
      ',raw_shared,response_model,response_usage FROM records WHERE id=?',
  );
  const content = new ContentStore(target),
    snapshots = new SnapshotStore(target, content);
  let cursor = 0,
    compared = 0;
  for (;;) {
    const rows = readBatch(select, cursor, batchSize);
    if (!rows.length) return compared;
    for (const row of rows) {
      const label = `records id=${row.id}`;
      const saved = lookup.get(value(row, 'id')) as Row | undefined;
      if (!saved) throw new Error(`${label} is missing from the target database`);
      for (const column of recordColumns)
        if (!['request', 'forwarded_request', 'response', 'raw_response'].includes(column))
          expectSameValue(label, column, saved[column], row[column]);
      const scope = row.session_id === null ? `request:${row.id}` : `session:${row.session_id}`;
      for (const id of [saved.request, saved.forwarded_request])
        expectSameValue(
          label,
          'snapshot scope',
          target.prepare('SELECT scope FROM request_snapshots WHERE id=?').get(Number(id))?.scope,
          scope,
        );
      expectSameValue(label, 'request', snapshots.read(Number(saved.request)), row.request);
      expectSameValue(
        label,
        'forwarded_request',
        snapshots.read(Number(saved.forwarded_request)),
        row.forwarded_request,
      );
      verifyRecordPayload(label, row, saved, content, version);
    }
    cursor = batchCursor(rows);
    compared += rows.length;
    progress?.(`verify records: ${compared} rows`);
  }
}

/**
 * records 的正文核验：响应原文逐字相等，原始流解压后逐字相等，投影按响应自身的 model/usage
 * 重算，raw_shared 只在两份文本确实一致时为 1。
 */
function verifyRecordPayload(
  label: string,
  sourceRow: Row,
  targetRow: Row,
  content: ContentStore,
  version: number,
): void {
  const sourceResponse =
    sourceRow.response === null
      ? null
      : version === 10
        ? String(sourceRow.response)
        : inflateText(sourceRow.response, `${label} source response`);
  let expectedRaw =
    sourceRow.raw_response === null
      ? null
      : inflateText(sourceRow.raw_response, `${label} source raw_response`);
  let parsed: unknown = null;
  if (sourceResponse !== null) parsed = parseJson(sourceResponse, `${label} source response`);
  const rawField =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).raw
      : undefined;
  if (version === 11 && Number(sourceRow.raw_shared) === 1) {
    if (typeof rawField !== 'string' || sourceRow.raw_response !== null)
      throw new Error(`${label} has invalid shared raw response`);
    expectedRaw = rawField;
  }
  if (sourceResponse === null) expectSameValue(label, 'response', targetRow.response, null);
  else
    expectSameValue(
      label,
      'response text',
      content.read(Number(targetRow.response)),
      sourceResponse,
    );
  const shared =
    sourceResponse !== null &&
    expectedRaw !== null &&
    typeof rawField === 'string' &&
    rawField === expectedRaw;
  expectSameValue(label, 'raw_shared', targetRow.raw_shared, shared ? 1 : 0);
  if (shared || expectedRaw === null)
    expectSameValue(label, 'raw_response', targetRow.raw_response, null);
  else {
    if (targetRow.raw_response === null) throw new Error(`${label}: raw_response text missing`);
    expectSameValue(
      label,
      'raw_response text',
      content.read(Number(targetRow.raw_response)),
      expectedRaw,
    );
  }
  const projection =
    sourceResponse === null ? { model: null, usage: null } : projectRecordResponse(parsed);
  expectSameValue(label, 'response_model', targetRow.response_model, projection.model);
  expectSameValue(label, 'response_usage', targetRow.response_usage, projection.usage);
  if (version === 11) {
    expectSameValue(label, 'source response_model', sourceRow.response_model, projection.model);
    expectSameValue(label, 'source response_usage', sourceRow.response_usage, projection.usage);
  }
}

function verifyTable(
  source: DatabaseSync,
  target: DatabaseSync,
  spec: { table: CopiedTable; columns: readonly string[]; key: readonly string[] },
  batchSize: number,
  progress?: (phase: string) => void,
): number {
  const { table, columns, key } = spec;
  expectSameCount(source, target, table);
  const select = (db: DatabaseSync) =>
    db.prepare(`SELECT rowid AS _rowid, ${columns.join(', ')} FROM ${table}
      WHERE rowid > ? ORDER BY rowid LIMIT ?`);
  const sourceSelect = select(source);
  const targetSelect = select(target);
  let sourceCursor = 0;
  let targetCursor = 0;
  let compared = 0;
  // copyTable inserts in source rowid order. Compare both streams in that same order;
  // rowids themselves may have gaps or be renumbered, and are not part of the content.
  // This avoids millions of random primary-key lookups in large refs tables.
  for (;;) {
    const rows = readBatch(sourceSelect, sourceCursor, batchSize);
    const targetRows = readBatch(targetSelect, targetCursor, batchSize);
    if (rows.length !== targetRows.length)
      throw new Error(`${table}: ordered batch length differs from the source`);
    if (rows.length === 0) return compared;
    for (const [index, sourceRow] of rows.entries()) {
      const label = `${table} ${key.map((column) => `${column}=${String(sourceRow[column])}`).join(', ')}`;
      const targetRow = targetRows[index];
      for (const column of columns)
        expectSameValue(label, column, targetRow?.[column], sourceRow[column]);
    }
    sourceCursor = batchCursor(rows);
    targetCursor = batchCursor(targetRows);
    compared += rows.length;
    progress?.(`verify ${table}: ${compared} rows`);
  }
}

/**
 * pi_entries 的核验不调用 projectPiEntry：期望值直接按 schema 10 的 `json_extract` 语义从源库
 * 重算，再和目标列比较，同时检查正文解压后与原文逐字相同、hash 是原文的 SHA-256。
 */
function verifyPiEntries(
  source: DatabaseSync,
  target: DatabaseSync,
  batchSize: number,
  progress?: (phase: string) => void,
): number {
  expectSameCount(source, target, 'pi_entries');
  // SQLite substr() treats NUL as the end of TEXT. Tool output can contain NUL (for example
  // Windows UTF-16 output decoded as UTF-8), so count Unicode characters independently in JS.
  source.function('migration_text_preview', { deterministic: true }, (value) => {
    if (typeof value !== 'string') return null;
    let end = 0;
    let count = 0;
    for (const character of value) {
      if (count === 1000) break;
      end += character.length;
      count++;
    }
    return value.slice(0, end);
  });
  const projectionSelect = Object.entries(piProjectionPaths)
    .map(
      ([column, path]) =>
        `json_type(raw, '${path}') AS ${column}_json_type, typeof(json_extract(raw, '${path}')) AS ${column}_class, json_extract(raw, '${path}') AS ${column}_value`,
    )
    .join(',\n');
  const projection = source.prepare(
    `SELECT ${projectionSelect},
      migration_text_preview(${firstTextExpr}) AS first_text_value,
      json_type(raw, '$.message.usage.cacheWrite1h') AS has_cache_write_1h_type,
      json_type(raw, '$.message.provider') AS message_provider_type,
      json_extract(raw, '$.message.provider') AS message_provider_value,
      json_type(raw, '$.provider') AS provider_type,
      json_extract(raw, '$.provider') AS provider_value
    FROM (SELECT ? AS raw)`,
  );
  // A flattened source-11 subquery would inflate its BLOB once per projection expression.
  // Read each raw value once, then bind it to the independent SQL projection verifier.
  const select = source.prepare(
    `SELECT rowid AS _rowid, source_id, generation, id, parent_id, type, timestamp, offset, raw
    FROM ${piSourceTable(source)} WHERE rowid > ? ORDER BY rowid LIMIT ?`,
  );
  const content = new ContentStore(target);
  const sourceProjection =
    userVersion(source) === 11
      ? source.prepare(
          'SELECT hash,' +
            piProjectionColumns.join(',') +
            ' FROM pi_entries WHERE source_id=? AND generation=? AND id=?',
        )
      : null;
  const targetColumns = [
    ...piProjectionColumns.map((column) => `e.${column}`),
    ...piProjectionColumns.map((column) => `typeof(e.${column}) AS ${column}_class`),
    'e.provider',
    'b.body',
  ];
  const lookup = target.prepare(
    `SELECT e.source_id, e.generation, e.id, e.parent_id, e.type, e.timestamp, e.offset, e.hash,
      ${targetColumns.join(', ')}
    FROM pi_entries e
    LEFT JOIN pi_entry_bodies b
      ON b.source_id = e.source_id AND b.generation = e.generation AND b.id = e.id
    WHERE e.source_id = ? AND e.generation = ? AND e.id = ?`,
  );
  const metadata = ['parent_id', 'type', 'timestamp', 'offset'] as const;
  let cursor = 0;
  let compared = 0;
  for (;;) {
    const rows = readBatch(select, cursor, batchSize);
    if (rows.length === 0) return compared;
    for (const sourceRow of rows) {
      const key = `${String(value(sourceRow, 'source_id'))}/${String(value(sourceRow, 'generation'))}/${String(value(sourceRow, 'id'))}`;
      const label = `pi_entries ${key}`;
      const targetRow = lookup.get(
        value(sourceRow, 'source_id'),
        value(sourceRow, 'generation'),
        value(sourceRow, 'id'),
      ) as Row | undefined;
      if (!targetRow) throw new Error(`${label} is missing from the target database`);
      expectSameValue(label, 'source_id', targetRow.source_id, sourceRow.source_id);
      expectSameValue(label, 'generation', targetRow.generation, sourceRow.generation);
      expectSameValue(label, 'id', targetRow.id, sourceRow.id);
      for (const column of metadata)
        expectSameValue(label, column, targetRow[column], sourceRow[column]);

      const rawText = String(value(sourceRow, 'raw'));
      const projected = projection.get(rawText) as Row;
      expectSameValue(label, 'hash', targetRow.hash, jsonHash(rawText));
      const body = value(targetRow, 'body');
      if (body === null)
        throw new Error(`${label} has no pi_entry_bodies body in the target database`);
      const decoded = content.read(Number(body));
      if (sourceProjection) {
        const saved = sourceProjection.get(
          value(sourceRow, 'source_id'),
          value(sourceRow, 'generation'),
          value(sourceRow, 'id'),
        );
        for (const column of ['hash', ...piProjectionColumns])
          expectSameValue(label, `source ${column}`, targetRow[column], saved?.[column]);
      }
      if (decoded !== rawText)
        throw new Error(`${label} body does not inflate to the source raw text`);

      for (const [column] of Object.entries(piProjectionPaths)) {
        const jsonType = textOrNull(projected[`${column}_json_type`]);
        const expected = expectedProjectionValue(jsonType, projected[`${column}_value`]);
        if (!sameProjectionValue(jsonType, expected, targetRow[column]))
          throw new Error(
            `${label}: ${column} differs from the source json_extract value (expected ${render(expected)}, found ${render(targetRow[column])})`,
          );
        expectSameValue(
          label,
          `${column} storage class`,
          normalizeClass(textOrNull(targetRow[`${column}_class`])),
          expectedColumnClass(jsonType, textOrNull(projected[`${column}_class`])),
        );
      }
      expectSameValue(label, 'first_text', targetRow.first_text, projected.first_text_value);
      expectSameValue(label, 'preview', targetRow.preview, projected.first_text_value);
      const providerCandidate =
        projected.message_provider_type === 'text'
          ? String(projected.message_provider_value)
          : projected.provider_type === 'text'
            ? String(projected.provider_value)
            : '';
      expectSameValue(label, 'provider', targetRow.provider, providerCandidate.trim());
      const hasCacheWrite1h = projected.has_cache_write_1h_type === null ? 0 : 1;
      expectSameValue(label, 'has_cache_write_1h', targetRow.has_cache_write_1h, hasCacheWrite1h);
      const textFields = ['role', 'model', 'response_model', 'response_id'].reduce(
        (mask, field, bit) => mask | (projected[`${field}_json_type`] === 'text' ? 1 << bit : 0),
        0,
      );
      expectSameValue(label, 'text_fields', targetRow.text_fields, textFields);
    }
    cursor = batchCursor(rows);
    compared += rows.length;
    progress?.(`verify pi_entries: ${compared} rows`);
  }
}

/** `json_extract` 的标量结果：布尔保持为文本 `true`/`false`，对象/数组保留 JSON 文本。 */
function expectedProjectionValue(jsonType: string | null, value: unknown): unknown {
  switch (jsonType) {
    case null:
    case 'null':
      return null;
    case 'true':
      return 'true';
    case 'false':
      return 'false';
    default:
      return value;
  }
}

function sameProjectionValue(jsonType: string | null, expected: unknown, actual: unknown): boolean {
  if (jsonType === 'object' || jsonType === 'array') {
    if (typeof expected !== 'string' || typeof actual !== 'string') return false;
    try {
      return isDeepStrictEqual(JSON.parse(expected), JSON.parse(actual));
    } catch {
      return false;
    }
  }
  return sameValue(expected, actual);
}

/**
 * 目标列的 SQLite 存储类必须和旧 `json_extract` 结果一致；只有 integer/real 的区别放宽，
 * 因为 JS 数字无法区分 `5` 与 `5.0`，而旧库的费用判断本来就接受这两种类型。
 */
function expectedColumnClass(jsonType: string | null, sourceClass: string | null): string {
  if (jsonType === 'true' || jsonType === 'false') return 'text';
  if (jsonType === null || jsonType === 'null') return 'null';
  return normalizeClass(sourceClass);
}

function normalizeClass(value: string | null): string {
  if (value === 'integer' || value === 'real') return 'number';
  return value ?? 'null';
}

function checkSourceVersion(version: number): void {
  if (version !== 10 && version !== lastMigratableSchemaVersion)
    throw new Error(
      'Unsupported migration source schema version ' +
        version +
        ': expected 10 or ' +
        lastMigratableSchemaVersion,
    );
}

/** Present schema11's independently compressed bodies as the same raw input schema10 had. */
function piSourceTable(source: DatabaseSync): string {
  if (userVersion(source) === 10) return 'pi_entries';
  source.function('migration_inflate', (body) => inflateText(body, 'source pi_entry_bodies'));
  return '(SELECT e.rowid AS rowid,e.source_id,e.generation,e.id,e.parent_id,e.type,e.timestamp,e.offset,migration_inflate(b.body) AS raw FROM pi_entries e LEFT JOIN pi_entry_bodies b ON b.source_id=e.source_id AND b.generation=e.generation AND b.id=e.id)';
}

function createExclusiveTarget(path: string): DatabaseSync {
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error(`Migration target already exists, refusing to overwrite: ${path}`);
    throw error;
  }
  return new DatabaseSync(path);
}

function removeTargetFiles(path: string): void {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    try {
      unlinkSync(`${path}${suffix}`);
    } catch {
      // 文件可能从未创建或已被 SQLite 删除。
    }
  }
}

function closeQuietly(db: DatabaseSync | undefined): void {
  try {
    if (db?.isOpen) db.close();
  } catch {
    // 关闭失败不应掩盖复制本身的错误。
  }
}

/** 行级转换的错误补上主键，迁移失败时能指出是哪条记录无法核验。 */
function withRowContext<T>(label: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw new Error(`${label}: ${(error as Error).message}`);
  }
}

function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 事务可能已经因约束失败自动回滚。
    }
    throw error;
  }
}

/** Stop at the byte budget too; a single oversize row still has to be read intact. */
function readBatch(select: StatementSync, cursor: number, batchSize: number): Row[] {
  const rows: Row[] = [];
  let bytes = 0;
  for (const row of select.iterate(cursor, batchSize)) {
    rows.push(row as Row);
    for (const field of Object.values(row)) {
      if (typeof field === 'string') bytes += Buffer.byteLength(field);
      else if (field instanceof Uint8Array) bytes += field.byteLength;
    }
    if (bytes >= 8 * 1024 * 1024) break;
  }
  return rows;
}

function checkedBatchSize(options: MigrationCopyOptions): number {
  const batchSize = options.batchSize ?? defaultMigrationBatchSize;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1)
    throw new Error(`Migration batch size must be a positive integer, got ${batchSize}`);
  return batchSize;
}

function userVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version);
}

function tableNames(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[]
  )
    .map((row) => String(row.name))
    .sort();
}

function expectTableSet(
  db: DatabaseSync,
  expected: readonly string[],
  label: string,
  version: number,
): void {
  const actual = tableNames(db);
  if (!isDeepStrictEqual(actual, [...expected]))
    throw new Error(
      `${label} database tables do not match schema ${version}: found [${actual.join(', ')}], expected [${[...expected].join(', ')}]`,
    );
}

function countRows(db: DatabaseSync, table: string): number {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n);
}

function expectSameCount(source: DatabaseSync, target: DatabaseSync, table: CopiedTable): void {
  const sourceRows = countRows(source, table);
  const targetRows = countRows(target, table);
  if (sourceRows !== targetRows)
    throw new Error(
      `Table ${table} has ${targetRows} row(s) in the target but ${sourceRows} in the source`,
    );
}

function batchCursor(rows: Row[]): number {
  const last = rows[rows.length - 1];
  if (!last) throw new Error('Empty copy batch');
  return Number(last._rowid);
}

function expectSameValue(label: string, column: string, actual: unknown, expected: unknown): void {
  if (!sameValue(actual, expected))
    throw new Error(
      `${label}: ${column} differs (expected ${render(expected)}, found ${render(actual)})`,
    );
}

function sameValue(actual: unknown, expected: unknown): boolean {
  if (actual instanceof Uint8Array || expected instanceof Uint8Array) {
    return (
      actual instanceof Uint8Array &&
      expected instanceof Uint8Array &&
      Buffer.compare(Buffer.from(actual), Buffer.from(expected)) === 0
    );
  }
  if (typeof actual === 'bigint' || typeof expected === 'bigint')
    return String(actual) === String(expected);
  return actual === expected;
}

function inflateText(body: unknown, label: string): string {
  if (!(body instanceof Uint8Array)) throw new Error(`${label} is not a BLOB`);
  try {
    return inflateSync(body).toString('utf8');
  } catch (error) {
    throw new Error(`${label} is not valid deflate data: ${(error as Error).message}`);
  }
}

function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${(error as Error).message}`);
  }
}

/** 取一个必定存在的列；缺失说明 SQL 与 schema 不一致，直接报错而不是绑定 undefined。 */
function value(row: Row, column: string): SqlValue {
  const found = row[column];
  if (found === undefined) throw new Error(`Column ${column} is missing from the migration row`);
  return found;
}

function nullableText(value: unknown): string | null {
  return value === null ? null : String(value);
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function blobOrNull(value: unknown): Uint8Array | null {
  if (value === null) return null;
  if (value instanceof Uint8Array) return value;
  throw new Error('Expected a BLOB value');
}

function render(value: unknown): string {
  if (value instanceof Uint8Array) return `<${value.length} bytes>`;
  if (typeof value === 'bigint') return `${value}n`;
  return JSON.stringify(value) ?? String(value);
}

function emptyCounts(): Record<CopiedTable, number> {
  return {
    records: 0,
    units: 0,
    refs: 0,
    pi_roots: 0,
    pi_sources: 0,
    pi_generations: 0,
    pi_entries: 0,
    pi_hidden: 0,
    pi_sync_state: 0,
    request_costs: 0,
    pi_costs: 0,
  };
}

function emptyClearedCounts(): Record<ClearedTable, number> {
  return { pi_cost_views: 0, request_cost_unavailable: 0, session_cost_totals: 0 };
}
