import { decodeJson, encodeRecordResponseText, projectRecordResponse } from './storage-codec.ts';

/**
 * 离线迁移时 records 一行的形状转换：旧库的 `response` 是未压缩 JSON 文本（TEXT 或 NULL），
 * `raw_response` 是 deflate 后的原始流（BLOB 或 NULL）。这里只做行级无损转换，不碰数据库、
 * 版本发布或旧表重建。
 *
 * 响应文本是记录的身份：压缩前不重新序列化，所以空格、字段顺序和未知字段都保持原样。
 * `raw_response` 只在解压文本与 `response.raw` 逐字相同时折叠进正文（`raw_shared = 1`），
 * 否则两份都保留。`response IS NULL` 表示响应未完成：正文保持 NULL，已有原始流也必须保留。
 */
export interface LegacyRecordRow {
  id: string;
  session_id: string | null;
  branch_id: string | null;
  created_at: string;
  status: string;
  error: string | null;
  summary: string;
  request: string;
  forwarded_request: string;
  /** 未压缩的完整响应 JSON 文本；NULL 表示记录未完成。 */
  response: string | null;
  /** 旧库已 deflate 的原始响应流；NULL 表示从未保存原始流。 */
  raw_response: Uint8Array | null;
  /** 版本 9 之前没有这一列。 */
  question?: string | null;
}

export interface MigratedRecordRow {
  id: string;
  session_id: string | null;
  branch_id: string | null;
  created_at: string;
  status: string;
  error: string | null;
  summary: string;
  request: string;
  forwarded_request: string;
  /** deflate 后的完整响应 JSON；记录未完成时为 NULL。 */
  response: Uint8Array | null;
  /** 单独保存的 deflate 原始流；共享或从未保存时为 NULL。 */
  raw_response: Uint8Array | null;
  raw_shared: 0 | 1;
  /** 响应自身 `model` / `usage` 的 JSON 文本；缺失时为 NULL。 */
  response_model: string | null;
  response_usage: string | null;
  question: string | null;
}

/**
 * 转换一行旧 records。非 NULL 响应必须是合法 JSON，`raw_response` 必须是合法 deflate 数据，
 * 否则直接抛出——迁移不能带着无法核验的正文继续。
 */
export function migrateRecordRow(row: LegacyRecordRow): MigratedRecordRow {
  const fields = {
    id: row.id,
    session_id: row.session_id,
    branch_id: row.branch_id,
    created_at: row.created_at,
    status: row.status,
    error: row.error,
    summary: row.summary,
    request: row.request,
    forwarded_request: row.forwarded_request,
    question: row.question ?? null,
  };
  if (row.response === null) {
    return {
      ...fields,
      response: null,
      raw_response: row.raw_response,
      raw_shared: 0,
      response_model: null,
      response_usage: null,
    };
  }
  const rawResponse = row.raw_response === null ? null : decodeJson(row.raw_response);
  const encoded = encodeRecordResponseText(row.response, rawResponse);
  const projection = projectRecordResponse(JSON.parse(row.response) as unknown);
  return {
    ...fields,
    response: encoded.response,
    raw_response: encoded.rawResponse,
    raw_shared: encoded.rawShared ? 1 : 0,
    response_model: projection.model,
    response_usage: projection.usage,
  };
}
