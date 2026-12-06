import { createHash } from 'node:crypto';

// pi-goal 的完成审核跑在隔离会话里（无会话文件、不加载扩展），请求因此不带
// x-loom-session 头。提示词里固定写了 `Goal id: …` 与 `<objective>`，用它们给这类
// 请求编一个稳定的会话标识，并把同一个 goal 的多次审核切成独立的「轮次」——
// 轮次按提示词指纹认，不按时间空档：一次审核会连发上百个请求，间隔常常不到
// 一分钟，靠空档既会把它们并成一轮，也会把间隔短的两轮混在一起。

export interface AuditInfo {
  goalId: string;
  objective: string | null;
  // 提示词指纹：同一次审核的所有请求相同，Different 次审核不同。由调用方补上
  // （auditInfo 只解提示词，指纹要读全部消息，代价更高）。
  fingerprint?: string | undefined;
}

export const AUDIT_SESSION_PREFIX = 'audit:';

const AUDITOR_MARK = 'independent completion auditor';
const OBJECTIVE_MARK = '<objective>';
const GOAL_ID = /Goal id: ([A-Za-z0-9_.:-]{1,128})/;
const MAX_OBJECTIVE = 200;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((part) =>
      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? [(part as { text: string }).text]
        : [],
    )
    .join('\n');
}

/** 只有审核提示词才带这两个标记，普通对话里出现 <objective> 也不会被误认。 */
export function auditInfo(messages: unknown): AuditInfo | null {
  if (!Array.isArray(messages)) return null;
  let goalId: string | null = null;
  let objective: string | null = null;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const { role, content } = message as { role?: unknown; content?: unknown };
    if (role !== 'user' && role !== 'system' && role !== 'developer') continue;
    const text = textOf(content);
    if (!text.includes(OBJECTIVE_MARK)) continue;
    goalId ??= GOAL_ID.exec(text)?.[1] ?? null;
    objective ??= text.indexOf(OBJECTIVE_MARK) >= 0 ? objectiveLine(text) : null;
  }
  // 没有 goal id 就没法稳定分组，留给 unassigned 逐条处理。
  if (!goalId) return null;
  if (objective === null && !messages.some((message) => isAuditorPrompt(message))) return null;
  return { goalId, objective };
}

function objectiveLine(text: string): string | null {
  const rest = text.slice(text.indexOf(OBJECTIVE_MARK) + OBJECTIVE_MARK.length);
  const closed = rest.split('</objective>')[0] ?? rest;
  const line = closed
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  if (!line) return null;
  const chars = Array.from(line);
  return chars.length > MAX_OBJECTIVE ? `${chars.slice(0, MAX_OBJECTIVE).join('')}…` : line;
}

function isAuditorPrompt(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  return textOf((message as { content?: unknown }).content).includes(AUDITOR_MARK);
}

export function auditSessionId(info: AuditInfo): string {
  return `${AUDIT_SESSION_PREFIX}${info.goalId}`;
}

// ── 一次审核的身份 ────────────────────────────────────────────────────────────
// 时间空档不可靠：一次审核会连发几十上百个请求，间隔常常不到 1 分钟，而执行侧
// 两次 audit 之间的等待可能只有几十秒。真正区分「哪一次审核」的是提示词本身——
// 同一 goal 重新审核时 objective/证据/HEAD 都会变，提示词的指纹因此不同。

const AUDIT_TEXT_LIMIT = 4_000_000;
// 审核会话跑在 pi 里，bili 会往里塞自己的上下文管理消息（压缩提示、压缩结果、ref 状态），
// 内容每次都不一样；它们不是审核提示词的一部分，指纹必须跳过，否则同一次审核会被拆开。
const INJECTED =
  /^(?:This is an efficiency nudge|⚠️ Context limit reached|\[Compressed conversation section\]|\[ACP )/;
// 用户消息开头的 ACP 引用标记（`<acp ...>m00001</acp>`）同理：同一句提示词的回填标记会变。
const ACP_TAG = /<acp [^>]*>m\d+<\/acp>/g;

function stripAcpTags(text: string): string {
  if (!text.includes('<acp ')) return text;
  let result = '';
  let last = 0;
  for (const match of text.matchAll(ACP_TAG)) {
    const start = match.index;
    let trim = start;
    while (trim > last && /\s/.test(text[trim - 1] ?? '')) trim--;
    result += text.slice(last, trim);
    last = start + match[0].length;
  }
  return result + text.slice(last);
}

/** 审核提示词的指纹：跳过注入消息与 ACP 标记后，user/developer 文本的 SHA-256。 */
export function auditFingerprint(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  const parts: string[] = [];
  let size = 0;
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const { role, content } = message as { role?: unknown; content?: unknown };
    if (role !== 'user' && role !== 'developer') continue;
    const text = textOf(content);
    if (!text || INJECTED.test(text)) continue;
    const remaining = AUDIT_TEXT_LIMIT - size + 1;
    const bounded = text.length > remaining ? text.slice(0, remaining) : text;
    const clean = stripAcpTags(bounded);
    parts.push(clean);
    size += clean.length;
    if (size > AUDIT_TEXT_LIMIT) break;
  }
  if (!parts.length) return null;
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}
