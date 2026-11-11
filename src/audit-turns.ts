// pi-goal 的完成审核跑在隔离会话里（无会话文件、不加载扩展），请求因此不带
// x-loom-session 头。提示词里固定写了 `Goal id: …` 与 `<objective>`，用它们给这类
// 请求编一个稳定的会话标识，并把同一个 goal 的多次审核按空档切成「轮次」。

export interface AuditInfo {
  goalId: string;
  objective: string | null;
}

export interface AuditTurn {
  start: string;
  end: string;
}

export const AUDIT_SESSION_PREFIX = 'audit:';
// 一次审核结束后执行侧要工作一段时间才会再提交审核；轮次之间按请求空档切开。
export const AUDIT_TURN_GAP_MS = 10 * 60_000;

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
  const line = closed.split('\n').map((item) => item.trim()).find((item) => item.length > 0);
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

/** 按时间顺序把请求切成轮次：相邻请求间隔超过 gapMs 就是新的一轮。 */
export function groupAuditTurns(
  createdAt: readonly string[],
  gapMs = AUDIT_TURN_GAP_MS,
): AuditTurn[] {
  const times = createdAt
    .map((value) => ({ value, time: Date.parse(value) }))
    .filter((item) => Number.isFinite(item.time))
    .sort((a, b) => a.time - b.time);
  const turns: AuditTurn[] = [];
  for (const item of times) {
    const last = turns[turns.length - 1];
    if (last && item.time - Date.parse(last.end) <= gapMs) last.end = item.value;
    else turns.push({ start: item.value, end: item.value });
  }
  return turns;
}

/** 请求落在第几轮；时间对不上时按「已经开始的轮次」计数。 */
export function auditTurnIndex(turns: readonly AuditTurn[], createdAt: string): number {
  const time = Date.parse(createdAt);
  if (!Number.isFinite(time)) return 0;
  const exact = turns.findIndex(
    (turn) => time >= Date.parse(turn.start) && time <= Date.parse(turn.end),
  );
  if (exact >= 0) return exact;
  const started = turns.filter((turn) => Date.parse(turn.start) <= time).length;
  return Math.max(0, started - 1);
}
