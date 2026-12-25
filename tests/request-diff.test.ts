import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareContextText, type RequestTextChange } from '../src/request-diff.ts';

const UNICODE_WHITESPACE = [
  '\u000B',
  '\u000C',
  '\u00A0',
  '\u1680',
  ...Array.from({ length: 11 }, (_, index) => String.fromCharCode(0x2000 + index)),
  '\u2028',
  '\u2029',
  '\u202F',
  '\u205F',
  '\u3000',
  '\uFEFF',
];

const CONTENT_PATH = 'messages[0].content';

function contextChange(before: string, after: string): RequestTextChange[] {
  return compareContextText(
    { messages: [{ role: 'user', content: before }] },
    { messages: [{ role: 'user', content: after }] },
  );
}

function assertInvariants(
  before: string,
  after: string,
  changes: RequestTextChange[],
  context: string,
): void {
  assert.ok(changes.length > 0, `${context}: expected at least one change`);
  for (const change of changes) {
    assert.equal(change.path, CONTENT_PATH, context);
    const beforeText = change.before ?? '';
    const afterText = change.after ?? '';
    assert.ok(beforeText.length > 0 || afterText.length > 0, `${context}: empty change`);
    if (change.before !== undefined)
      assert.ok(before.includes(change.before), `${context}: before is not an exact substring`);
    if (change.after !== undefined)
      assert.ok(after.includes(change.after), `${context}: after is not an exact substring`);
    assert.ok(change.range, `${context}: missing range`);
    const { start, end } = change.range;
    assert.ok(
      Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end,
      `${context}: invalid range ${start}-${end}`,
    );
    assert.ok(end <= after.length, `${context}: range end ${end} exceeds after length`);
    assert.equal(after.slice(start, end), afterText, `${context}: range does not select after`);
    const prefixCore = (change.prefix ?? '').replace(/^…/, '');
    const suffixCore = (change.suffix ?? '').replace(/…$/, '');
    assert.ok(
      before.includes(`${prefixCore}${beforeText}${suffixCore}`),
      `${context}: prefix + before + suffix is not contiguous in before`,
    );
  }
}

test('inline diff accounts for every Unicode whitespace character', () => {
  assert.equal(UNICODE_WHITESPACE.length, 21);
  for (const ws of UNICODE_WHITESPACE) {
    const before = `aaa${ws}bbb ccc`;
    const after = 'ddd ccc eee';
    const changes = contextChange(before, after);
    assert.deepEqual(changes, [
      {
        path: CONTENT_PATH,
        kind: 'edit',
        before: `aaa${ws}bbb`,
        after: 'ddd',
        prefix: '',
        suffix: ' ccc',
        range: { start: 0, end: 3 },
      },
      {
        path: CONTENT_PATH,
        kind: 'append',
        after: ' eee',
        prefix: before,
        suffix: '',
        range: { start: 7, end: 11 },
      },
    ]);
    assertInvariants(before, after, changes, `U+${ws.codePointAt(0)?.toString(16)}`);
  }
});

test('request text diff invariants hold for deterministic random Unicode inputs', () => {
  let state = 0x1234abcd;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const pieces = [
    'aaa',
    'bbb',
    'ccc',
    'ddd',
    'eee',
    'fff',
    '000',
    '123',
    ' ',
    '\t',
    ...UNICODE_WHITESPACE,
    '\r\n',
    '\r',
    '\n',
    '😀',
    '👩‍👩‍👧‍👦',
    '🚀',
    '中文',
    '测试',
    '漢字',
    '—',
    '!',
  ];
  const randomText = () => {
    const count = 1 + (next() % 8);
    let text = '';
    for (let index = 0; index < count; index++) {
      text += pieces[next() % pieces.length];
    }
    return text;
  };

  for (let iteration = 0; iteration < 1200; iteration++) {
    const before = randomText();
    let after = randomText();
    if (after === before) after += pieces[next() % pieces.length];
    const changes = contextChange(before, after);
    assertInvariants(
      before,
      after,
      changes,
      `iteration ${iteration}: ${JSON.stringify({ before, after })}`,
    );
  }
});
