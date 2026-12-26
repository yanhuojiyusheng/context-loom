import { DSH_WIRE_EXTENSION_KEYS } from './dsh-wire.ts';
import { compareSequences } from './storage-diff.ts';
import type { SnapshotEntry } from './storage-snapshots.ts';

export type RequestTextChange = {
  path: string;
  kind: 'edit' | 'append';
  before?: string;
  after?: string;
  prefix?: string;
  suffix?: string;
  range?: { start: number; end: number };
};

function fieldPath(parent: string, key: string): string {
  if (!/^[a-zA-Z_$][\w$]*$/.test(key)) return `${parent}[${JSON.stringify(key)}]`;
  return parent ? `${parent}.${key}` : key;
}

function display(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function insideSurrogate(text: string, index: number): boolean {
  const first = text.charCodeAt(index - 1);
  const second = text.charCodeAt(index);
  return first >= 0xd800 && first <= 0xdbff && second >= 0xdc00 && second <= 0xdfff;
}

function tokenizeInline(text: string): string[] {
  return text.match(/[A-Za-z0-9_]+|\r\n|\n|\r|[^\S\r\n]+|[^\sA-Za-z0-9_]/gu) ?? [];
}

function buildTextChange(
  before: string,
  after: string,
  path: string,
  old: string,
  current: string,
  beforeBase: number,
  afterBase: number,
  atTail: boolean,
  isAtAfterEnd: boolean,
  hasMovedRemovedLine: boolean,
  contextLength: number,
): RequestTextChange | undefined {
  let start = 0;
  while (start < old.length && start < current.length && old[start] === current[start]) start++;
  // A pair of different emoji can share a leading UTF-16 code unit.
  if (insideSurrogate(old, start) || insideSurrogate(current, start)) start--;
  let end = 0;
  while (
    end < old.length - start &&
    end < current.length - start &&
    old[old.length - 1 - end] === current[current.length - 1 - end]
  )
    end++;
  if (insideSurrogate(old, old.length - end) || insideSurrogate(current, current.length - end))
    end--;
  const beforeText = old.slice(start, old.length - end);
  const afterText = current.slice(start, current.length - end);
  if (!beforeText && !afterText) return undefined;
  const changeStart = beforeBase + start;
  const changeEnd = beforeBase + old.length - end;
  const afterChangeStart = afterBase + start;
  const afterChangeEnd = afterBase + current.length - end;
  let contextStart = Math.max(0, changeStart - contextLength);
  let contextEnd = Math.min(before.length, changeEnd + contextLength);
  if (insideSurrogate(before, contextStart)) contextStart--;
  if (insideSurrogate(before, contextEnd)) contextEnd++;
  const append =
    atTail &&
    changeStart === before.length &&
    isAtAfterEnd &&
    afterChangeEnd === after.length &&
    !hasMovedRemovedLine;
  return {
    path,
    kind: append ? 'append' : 'edit',
    ...(beforeText ? { before: beforeText } : {}),
    ...(afterText ? { after: afterText } : {}),
    prefix: `${contextStart ? '…' : ''}${before.slice(contextStart, changeStart)}`,
    suffix: `${before.slice(changeEnd, contextEnd)}${contextEnd < before.length ? '…' : ''}`,
    range: { start: afterChangeStart, end: afterChangeEnd },
  };
}

const maxLineDiffChars = 512 * 1024;

function compareText(
  before: string,
  after: string,
  path: string,
  atTail: boolean,
): RequestTextChange[] {
  const contextLength = 48;
  const sharedLength = Math.min(before.length, after.length);
  // An exact prefix takes precedence over a repeated line later in the text.
  if (
    (after.startsWith(before) || before.startsWith(after)) &&
    !insideSurrogate(before, sharedLength) &&
    !insideSurrogate(after, sharedLength)
  ) {
    let contextStart = Math.max(0, sharedLength - contextLength);
    if (insideSurrogate(before, contextStart)) contextStart--;
    const added = after.length > before.length;
    return [
      {
        path,
        kind: atTail && added ? 'append' : 'edit',
        prefix: `${contextStart ? '…' : ''}${before.slice(contextStart, sharedLength)}`,
        ...(added ? { after: after.slice(sharedLength) } : { before: before.slice(sharedLength) }),
        range: { start: sharedLength, end: added ? after.length : sharedLength },
      },
    ];
  }
  // Guard huge non-prefix text diffs from splitting millions of lines into maps and arrays.
  if (before.length + after.length > maxLineDiffChars) {
    const item = buildTextChange(
      before,
      after,
      path,
      before,
      after,
      0,
      0,
      atTail,
      true,
      false,
      contextLength,
    );
    return item ? [item] : [];
  }
  // Keep line breaks with the next line so starting a new line preserves the old tail.
  const previousLines = before.split(/(?=\r|(?<!\r)\n)/);
  const currentLines = after.split(/(?=\r|(?<!\r)\n)/);
  const offsets = [0];
  let offset = 0;
  for (const line of previousLines) {
    offset += line.length;
    offsets.push(offset);
  }
  const afterOffsets = [0];
  let afterOffset = 0;
  for (const line of currentLines) {
    afterOffset += line.length;
    afterOffsets.push(afterOffset);
  }
  const gaps = compareSequences(previousLines, currentLines);
  const removedLines = new Set(gaps.flatMap((gap) => gap.removed));
  const results: RequestTextChange[] = [];
  for (const { beforeIndex, afterIndex, removed, added } of gaps) {
    const old = removed.join('');
    const current = added.join('');
    const lineStart = offsets[beforeIndex] ?? before.length;
    const afterLineStart = afterOffsets[afterIndex] ?? after.length;
    const isAtAfterEnd = afterIndex + added.length === currentLines.length;
    const hasMovedRemovedLine = added.some((line) => removedLines.has(line));

    // 当一块变动同时包含旧文本和新文本且长度适中时，下钻到词/字级 diff，避免只改几个字却高亮一整段。
    if (old.length > 0 && current.length > 0 && old.length + current.length <= 8000) {
      const oldTokens = tokenizeInline(old);
      const newTokens = tokenizeInline(current);
      const inlineGaps = compareSequences(oldTokens, newTokens);
      if (inlineGaps.length > 1) {
        const oldTokOffsets = [0];
        let oldTokPos = 0;
        for (const tok of oldTokens) {
          oldTokPos += tok.length;
          oldTokOffsets.push(oldTokPos);
        }
        const newTokOffsets = [0];
        let newTokPos = 0;
        for (const tok of newTokens) {
          newTokPos += tok.length;
          newTokOffsets.push(newTokPos);
        }
        for (const inlineGap of inlineGaps) {
          const item = buildTextChange(
            before,
            after,
            path,
            inlineGap.removed.join(''),
            inlineGap.added.join(''),
            lineStart + (oldTokOffsets[inlineGap.beforeIndex] ?? old.length),
            afterLineStart + (newTokOffsets[inlineGap.afterIndex] ?? current.length),
            atTail,
            isAtAfterEnd,
            hasMovedRemovedLine,
            contextLength,
          );
          if (item) results.push(item);
        }
        continue;
      }
    }

    const item = buildTextChange(
      before,
      after,
      path,
      old,
      current,
      lineStart,
      afterLineStart,
      atTail,
      isAtAfterEnd,
      hasMovedRemovedLine,
      contextLength,
    );
    if (item) results.push(item);
  }
  return results;
}

function callIds(message: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0) return undefined;
  const ids: string[] = [];
  for (const item of message.tool_calls) {
    if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
      ids.push((item as { id: string }).id);
    }
  }
  return ids;
}

/**
 * 判断数组同一差异区间内的两个元素是否可能为「同一条消息被编辑」。
 * 不同角色、不同 tool_call_id 或毫无交集的 tool_calls 视为删除旧消息 + 新增新消息，
 * 避免把被删的旧消息与末尾新增的工具调用强行配对成「前文差异」。
 */
function canPairItem(previous: unknown, next: unknown): boolean {
  if (
    !previous ||
    !next ||
    typeof previous !== 'object' ||
    typeof next !== 'object' ||
    Array.isArray(previous) ||
    Array.isArray(next)
  ) {
    return true;
  }
  const prev = previous as Record<string, unknown>;
  const curr = next as Record<string, unknown>;
  if (!('role' in prev) && !('role' in curr)) return true;
  if (prev.role !== curr.role || prev.type !== curr.type) return false;
  if (
    typeof prev.tool_call_id === 'string' &&
    typeof curr.tool_call_id === 'string' &&
    prev.tool_call_id !== curr.tool_call_id
  ) {
    return false;
  }
  const prevCalls = callIds(prev);
  const currCalls = callIds(curr);
  if (Boolean(prevCalls) !== Boolean(currCalls)) return false;
  if (prevCalls && currCalls && prevCalls.length > 0 && currCalls.length > 0) {
    const prevSet = new Set(prevCalls);
    if (!currCalls.some((id) => prevSet.has(id))) return false;
  }
  return true;
}

function createDiffer(changes: RequestTextChange[]) {
  function compareArray(
    old: string[],
    current: string[],
    path: string,
    atTail: boolean,
    read: (value: string) => unknown,
  ) {
    const gaps = compareSequences(old, current);
    // A value deleted earlier and moved to the end still changes the earlier context.
    const removedValues = new Set(gaps.flatMap((gap) => gap.removed));
    for (const { beforeIndex, afterIndex, removed, added } of gaps) {
      const tailGap =
        atTail &&
        beforeIndex + removed.length === old.length &&
        afterIndex + added.length === current.length;
      const oldValues = removed.map(read);
      const newValues = added.map(read);
      let index = 0;
      const pairedLimit = Math.min(oldValues.length, newValues.length);
      while (index < pairedLimit && canPairItem(oldValues[index], newValues[index])) {
        const tail =
          tailGap &&
          beforeIndex + index === old.length - 1 &&
          !removedValues.has(added[index] ?? '');
        compareValue(oldValues[index], newValues[index], `${path}[${afterIndex + index}]`, tail);
        index++;
      }
      for (let r = index; r < oldValues.length; r++) {
        compareValue(oldValues[r], undefined, `${path}[${beforeIndex + r}]`, false);
      }
      for (let a = index; a < newValues.length; a++) {
        const tail = tailGap && !removedValues.has(added[a] ?? '');
        compareValue(undefined, newValues[a], `${path}[${afterIndex + a}]`, tail);
      }
    }
  }

  function compareValue(old: unknown, current: unknown, path: string, atTail = false) {
    if (old === current) return;
    if (typeof old === 'string' && typeof current === 'string') {
      for (const change of compareText(old, current, path, atTail)) changes.push(change);
      return;
    }
    if (Array.isArray(old) && Array.isArray(current)) {
      compareArray(
        old.map((item) => JSON.stringify(item)),
        current.map((item) => JSON.stringify(item)),
        path,
        atTail,
        JSON.parse,
      );
      return;
    }
    if (
      old &&
      current &&
      typeof old === 'object' &&
      typeof current === 'object' &&
      !Array.isArray(old) &&
      !Array.isArray(current)
    ) {
      const previous = old as Record<string, unknown>;
      const next = current as Record<string, unknown>;
      const sameItem = previous.role === next.role && previous.type === next.type;
      for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
        compareValue(
          Object.hasOwn(previous, key) ? previous[key] : undefined,
          Object.hasOwn(next, key) ? next[key] : undefined,
          fieldPath(path, key),
          atTail && sameItem && (key === 'content' || key === 'text' || key === 'output'),
        );
      }
      return;
    }
    changes.push({
      path,
      kind: atTail && old === undefined ? 'append' : 'edit',
      ...(old === undefined ? {} : { before: display(old) }),
      ...(current === undefined ? {} : { after: display(current) }),
    });
  }

  return { compareArray, compareValue };
}

export function compareRequestText(
  before: SnapshotEntry[],
  after: SnapshotEntry[],
  readUnit: (id: number) => unknown,
): RequestTextChange[] {
  const changes: RequestTextChange[] = [];
  const { compareArray, compareValue } = createDiffer(changes);

  const oldFields = new Map(before.map((entry) => [entry[0], entry]));
  const newFields = new Map(after.map((entry) => [entry[0], entry]));
  const value = (entry?: SnapshotEntry) =>
    entry?.[1] === 'refs' ? entry[2].map(readUnit) : entry?.[2];
  for (const key of new Set([...oldFields.keys(), ...newFields.keys()])) {
    if (DSH_WIRE_EXTENSION_KEYS.has(key)) continue;
    const old = oldFields.get(key);
    const current = newFields.get(key);
    const path = fieldPath('', key);
    const tail =
      (key === 'messages' || key === 'input') && old !== undefined && current !== undefined;
    if (old?.[1] === 'refs' && current?.[1] === 'refs') {
      compareArray(old[2].map(String), current[2].map(String), path, tail, (id) =>
        readUnit(Number(id)),
      );
    } else {
      compareValue(value(old), value(current), path, tail);
    }
  }
  return changes;
}

/**
 * 比较经过协议规范化（requestContext）后的上下文字段（messages / tools），
 * 路径与前端 renderContext 展示结构严格对齐，支持三种协议统一高亮。
 */
export function compareContextText(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): RequestTextChange[] {
  const changes: RequestTextChange[] = [];
  const { compareValue } = createDiffer(changes);
  for (const key of ['tools', 'messages'] as const) {
    const old = Object.hasOwn(before, key) ? before[key] : undefined;
    const current = Object.hasOwn(after, key) ? after[key] : undefined;
    compareValue(
      old,
      current,
      key,
      key === 'messages' && old !== undefined && current !== undefined,
    );
  }
  return changes;
}
