import { type KnownAgentId, parseAgentId } from './agent-registry.ts';

export type LoomClient = KnownAgentId;
export type DshSessionOrigin = 'subagent' | 'side' | 'rewind';

/**
 * Top-level request-body fields attached by DeepSeek Harness wire extensions that stay outside
 * model-visible messages, system prompts, and tool schemas.
 */
export const DSH_WIRE_EXTENSION_KEYS = new Set<string>(['dsh_session_log', 'dsh_plugin_packages']);

const PURPOSE_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/iu;

function firstHeaderString(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseLoomClient(value: unknown): LoomClient | undefined {
  return parseAgentId(firstHeaderString(value));
}

export function parseDshOrigin(value: unknown): DshSessionOrigin | undefined {
  const text = firstHeaderString(value)?.toLowerCase();
  return text === 'subagent' || text === 'side' || text === 'rewind' ? text : undefined;
}

export function parseLoomPurpose(value: unknown): string | undefined {
  const text = firstHeaderString(value);
  return text && PURPOSE_RE.test(text) ? text : undefined;
}

export function parseLoomParentSession(value: unknown): string | undefined {
  const text = firstHeaderString(value);
  if (!text || text.length > 256 || /[\r\n]/u.test(text)) return undefined;
  return text;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Replace the potentially multi-megabyte `dsh_session_log` upload suffix with a compact metadata
 * stub for local SQLite storage while forwarding the unmodified bytes to upstream.
 */
export function summarizeDshSessionLog(value: unknown): Record<string, unknown> {
  const obj = asObject(value);
  let approxBytes: number | undefined;
  try {
    const encoded = JSON.stringify(value);
    if (typeof encoded === 'string') approxBytes = Buffer.byteLength(encoded, 'utf8');
  } catch {
    // Unserializable extension payloads should never fail storage preparation.
  }
  return {
    __loomOmitted: 'dsh_session_log',
    ...(typeof obj?.version === 'number' ? { version: obj.version } : {}),
    ...(typeof obj?.sessionFormatVersion === 'number'
      ? { sessionFormatVersion: obj.sessionFormatVersion }
      : {}),
    ...(typeof obj?.afterSeq === 'number' ? { afterSeq: obj.afterSeq } : {}),
    ...(typeof obj?.throughSeq === 'number' ? { throughSeq: obj.throughSeq } : {}),
    ...(Array.isArray(obj?.events) ? { eventCount: obj.events.length } : {}),
    ...(approxBytes !== undefined ? { approxBytes } : {}),
  };
}

export function sanitizeRequestForStorage(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (!Object.hasOwn(payload, 'dsh_session_log') || payload.dsh_session_log === undefined) {
    return payload;
  }
  const existing = asObject(payload.dsh_session_log);
  if (existing?.__loomOmitted === 'dsh_session_log') return payload;
  return {
    ...payload,
    dsh_session_log: summarizeDshSessionLog(payload.dsh_session_log),
  };
}
