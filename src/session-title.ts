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
export function homeRowTitle(row: {
  sessionId: string;
  sessionName?: string | null;
  firstUser?: string | null;
  question?: { goalId: string; objective: string | null } | null;
  source?: Record<string, unknown>;
}): string {
  const sourceName = typeof row.source?.sessionName === 'string' ? row.source.sessionName : null;
  const named = row.sessionName || sourceName || null;
  const agent = named?.match(
    /^subagent-([a-z][a-z0-9_-]*?)-[0-9a-f]{8}-[0-9a-f-]{27,}(?:-\d+)?$/iu,
  )?.[1];
  const candidates = [titlePreview(row.firstUser), titlePreview(row.source?.firstUser)].filter(
    (value): value is string => Boolean(value),
  );
  const first = candidates.find((text) => !isTitleContinuation(text)) ?? candidates[0];
  const auditTitle = row.question ? `审核：${row.question.objective || row.question.goalId}` : '';
  const title =
    (named && !agent ? unmarked(named) : '') ||
    auditTitle ||
    (agent ? first?.replace(/^Task:\s*/iu, '').split(/\r?\n/u)[0] : first) ||
    row.sessionId ||
    '未指定会话';
  return agent ? `[子 agent · ${agent}] ${title}` : title;
}
export function matchesSessionTitle(title: string, query: string): boolean {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  if (!terms.length) return true;
  const target = title.toLocaleLowerCase();
  return terms.every((term) => target.includes(term));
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
    const buffer = Buffer.alloc(256 * 1024);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const end = buffer.lastIndexOf(10, length - 1);
    if (end < 0) return null;
    const lines = buffer.subarray(0, end).toString('utf8').split('\n');
    const header = JSON.parse(lines.shift() ?? '');
    if (header.type !== 'session' || header.id !== source.sessionId) return null;
    const messages: unknown[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (entry.type === 'message' && entry.message?.role === 'user') messages.push(entry.message);
    }
    return firstUserTitle(messages);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function firstUserTitle(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  let continuation: string | null = null;
  let goal: string | null = null;
  let steward: string | null = null;
  const shorten = (text: string | null) =>
    text && (text.length > 120 ? `${text.slice(0, 120)}…` : text);
  for (const message of messages) {
    if (!message || typeof message !== 'object' || message.role !== 'user') continue;
    const content: unknown = message.content;
    const raw =
      typeof content === 'string'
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
