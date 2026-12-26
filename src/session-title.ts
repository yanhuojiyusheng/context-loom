import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

const generated =
  /^(?:This is an efficiency nudge|⚠️ Context limit reached|\[ACP |The conversation history before this point was compacted into|\[Compressed conversation section\]|\[PI GOAL ACTIVE\b|\[STEWARD (?:ACTIVE|WRAPPING UP)\b|<pi_goal_|<pi_subagents_notice\b|(?:# Conversation|<conversation>)\s*\[User\]:|Attached image\(s\) from tool result:)/u;
// 插件注入的状态块不是用户写的话。但它可能带着用户下达的目标，标题只取目标。
function injectedObjective(text: string): string | null {
  const objective = /<objective>\s*([\s\S]*?)\s*<\/objective>/u.exec(text)?.[1];
  return objective ? titlePreview(objective) : null;
}

function unmarked(value: string): string {
  return value
    .slice(0, 2000)
    .replace(/^(?:<[^<>]{1,120}>[^<>]*<\/[^<>]{1,120}>\s*)+/u, '')
    .trim();
}
export function titlePreview(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.slice(0, 2000).trim();
  const text = unmarked(raw) || (/^<acp\b/u.test(raw) ? '' : raw);
  if (!text || generated.test(text)) return null;
  return text.replace(/\s+/gu, ' ');
}
export function isTitleContinuation(text: string): boolean {
  return /^(?:继续|继续执行|继续吧|continue|go on)[。.!！]*$/iu.test(text);
}
const subagentNameRe = /^subagent-([a-z][a-z0-9_-]*?)-[0-9a-f]{8}-[0-9a-f-]{27,}(?:-\d+)?$/iu;

export function isAutomatedSession(row: {
  sessionName?: string | null;
  origin?: string | null;
  question?: { goalId: string; objective: string | null } | null;
  source?: Record<string, unknown>;
}): boolean {
  if (row.question) return true;
  if (row.origin === 'subagent') return true;
  const sourceName = typeof row.source?.sessionName === 'string' ? row.source.sessionName : null;
  const named = row.sessionName || sourceName || null;
  return Boolean(named && subagentNameRe.test(named));
}

export function homeRowTitle(row: {
  sessionId: string;
  sessionName?: string | null;
  firstUser?: string | null;
  question?: { goalId: string; objective: string | null } | null;
  source?: Record<string, unknown>;
}): string {
  const sourceName = typeof row.source?.sessionName === 'string' ? row.source.sessionName : null;
  const named = row.sessionName || sourceName || null;
  const agent = named?.match(subagentNameRe)?.[1];
  const candidates = [titlePreview(row.firstUser), titlePreview(row.source?.firstUser)].filter(
    (value): value is string => Boolean(value),
  );
  const first = candidates.find((text) => !isTitleContinuation(text)) ?? candidates[0];
  const auditTitle = row.question ? `Audit: ${row.question.objective || row.question.goalId}` : '';
  const title =
    (named && !agent ? unmarked(named) : '') ||
    auditTitle ||
    (agent ? first?.replace(/^Task:\s*/iu, '').split(/\r?\n/u)[0] : first) ||
    row.sessionId ||
    'Untitled session';
  return agent ? `[Subagent · ${agent}] ${title}` : title;
}
export function duplicateTitleKey(row: {
  sessionId: string;
  sessionName?: string | null;
  firstUser?: string | null;
  question?: { goalId: string; objective: string | null } | null;
  source?: Record<string, unknown>;
}): { key: string; title: string } | null {
  const title = homeRowTitle(row).replace(/\s+/gu, ' ').trim();
  if (!title || title === row.sessionId || title === 'Untitled session') return null;
  return { key: title.toLocaleLowerCase(), title };
}
function matchesTitleTerms(target: string, query: string): boolean {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (!terms.length) return true;
  return terms.every((term) => target.includes(term));
}
const legacySubagentQuery = /^子\s*agent/iu;
const legacyAuditQuery = /^审核：?/u;

export function matchesSessionTitle(title: string, query: string): boolean {
  const target = title.toLocaleLowerCase();
  if (matchesTitleTerms(target, query)) return true;
  // 中文搜索词仍可匹配已生成的英文标题前缀，同时保留对中文原标题的直接匹配。
  const trimmed = query.trim();
  const matchesLegacySubagent =
    legacySubagentQuery.test(trimmed) && target.startsWith('[subagent ·');
  const matchesLegacyAudit = legacyAuditQuery.test(trimmed) && target.startsWith('audit:');
  if (!matchesLegacySubagent && !matchesLegacyAudit) return false;
  const translated = trimmed
    .replace(legacySubagentQuery, 'Subagent')
    .replace(legacyAuditQuery, 'Audit: ');
  return matchesTitleTerms(target, translated);
}
export function readSourceTitle(source: Record<string, unknown> | undefined): string | null {
  if (!source || typeof source.path !== 'string' || typeof source.root !== 'string') return null;
  let fd: number | undefined;
  try {
    const before = lstatSync(source.path);
    if (!before.isFile()) return null;
    const root = realpathSync.native(source.root);
    const path = realpathSync.native(source.path);
    const inside = relative(root, path);
    if (
      !inside ||
      isAbsolute(inside) ||
      inside === '..' ||
      inside.startsWith(`..${sep}`) ||
      inside.startsWith('../')
    )
      return null;
    fd = openSync(
      source.path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      before.dev !== opened.dev ||
      before.ino !== opened.ino ||
      realpathSync.native(source.path) !== path
    )
      return null;
    const maxPrefixBytes = 1024 * 1024;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    const messages: unknown[] = [];
    let validHeader = false;
    let headerSeen = false;
    let offset = 0;
    let pending: Buffer[] = [];
    let done = false;
    const handleLine = (line: Buffer): boolean => {
      const text = line.toString('utf8').trim();
      if (!headerSeen) {
        headerSeen = true;
        try {
          const header = JSON.parse(text);
          if (header.type === 'session' && header.id === source.sessionId) {
            validHeader = true;
            return false;
          }
        } catch {
          // An unreadable header cannot validate the session identity.
        }
        return true;
      }
      if (!text) return false;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(text);
      } catch {
        // A crash can leave NUL holes or malformed lines; skip them and keep reading.
        return false;
      }
      if (entry?.type !== 'message') return false;
      const message = entry.message;
      if (!message || typeof message !== 'object') return false;
      const typed = message as { role?: unknown; content?: unknown };
      if (typed.role !== 'user') return false;
      messages.push(message);
      const raw = userMessageRaw(message);
      const title = titlePreview(raw ?? '');
      return Boolean(title && !isTitleContinuation(title));
    };
    while (!done && offset < maxPrefixBytes) {
      const bytesRead = readSync(
        fd,
        chunk,
        0,
        Math.min(chunk.length, maxPrefixBytes - offset),
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
      let start = 0;
      while (start < bytesRead) {
        const newline = chunk.indexOf(10, start);
        if (newline < 0 || newline >= bytesRead) break;
        const piece = chunk.subarray(start, newline);
        const line = pending.length ? Buffer.concat([...pending, piece]) : piece;
        pending = [];
        done = handleLine(line);
        start = newline + 1;
        if (done) break;
      }
      if (!done && start < bytesRead) pending.push(Buffer.from(chunk.subarray(start, bytesRead)));
    }
    if (!validHeader) return null;
    return firstUserTitle(messages);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function userMessageRaw(message: unknown): string | null {
  if (!message || typeof message !== 'object') return null;
  const typed = message as { role?: unknown; content?: unknown };
  if (typed.role !== 'user') return null;
  const content = typed.content;
  return typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter(
            (part) =>
              part &&
              typeof part === 'object' &&
              ['text', 'input_text'].includes(part.type) &&
              typeof part.text === 'string',
          )
          .map((part) => part.text.slice(0, 2000))
          .join(' ')
      : '';
}

export function firstUserTitle(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  let continuation: string | null = null;
  let goal: string | null = null;
  let steward: string | null = null;
  const shorten = (text: string | null) =>
    text && (text.length > 120 ? `${text.slice(0, 120)}…` : text);
  for (const message of messages) {
    const raw = userMessageRaw(message);
    if (raw === null) continue;
    const text = titlePreview(raw);
    if (text && !isTitleContinuation(text)) return shorten(text);
    if (text) continuation ??= text;
    const stripped = unmarked(raw);
    if (/^\[STEWARD\b/u.test(stripped)) {
      const objective = injectedObjective(stripped);
      if (objective) steward ??= objective;
    }
    if (/^\[PI GOAL ACTIVE\b/u.test(stripped)) {
      const objective = stripped.match(/<untrusted_objective>\s*([^\r\n<]+)/u)?.[1];
      if (objective) goal ??= titlePreview(objective.replace(/^在\s+(?:\/|~\/)\S+\s+/u, ''));
    }
  }
  return shorten(goal ?? steward ?? continuation);
}
