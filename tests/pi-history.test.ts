import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  hydratePiEntries,
  PiHistoryParser,
  parsePiHistory,
  piHistoryTools,
  projectPiBranch,
} from '../src/pi-history.ts';

test('history tool definitions replay additions, removals and replacements', () => {
  const tools = piHistoryTools([
    { role: 'system', toolsAdded: [{ name: 'read', description: 'old' }, { name: 'write' }] },
    { role: 'assistant', toolsAdded: [{ name: 'ignored' }] },
    {
      role: 'system',
      toolsRemoved: [{ name: 'read' }, { name: 'write' }],
      toolsAdded: [{ name: 'read', description: 'new' }],
    },
  ]);
  assert.deepEqual(tools, [{ name: 'read', description: 'new' }]);
});

const jsonl = (...items: unknown[]) =>
  Buffer.from(`${items.map((item) => JSON.stringify(item)).join('\n')}\n`);

test('raw-only streaming leaves duplicate validation and legacy conversion to storage and projection', () => {
  const parser = new PiHistoryParser(undefined, { rawOnly: true });
  parser.push(
    jsonl({ type: 'session', id: 's', version: 3 }, { type: 'future', id: 'a', parentId: null }),
  );
  parser.drain();
  assert.equal(parser.push(jsonl({ type: 'future', id: 'a', parentId: null }))[0]?.id, 'a');
  assert.deepEqual(parser.finish().diagnostics, []);
  parser.drain();
  parser.push(Buffer.from('{invalid}\n'));
  assert.equal(parser.finish().diagnostics[0]?.code, 'invalid-json');
  const legacy = new PiHistoryParser(undefined, { rawOnly: true });
  legacy.push(
    jsonl({ type: 'session', id: 'old' }, { type: 'message', message: { role: 'user' } }),
  );
  legacy.drain();
  const record = legacy.push(jsonl({ type: 'compaction', firstKeptEntryIndex: 1 }))[0];
  assert.equal(record?.parentId, 'v1:2');
  assert.deepEqual(record?.data, record?.raw);
});

test('parses complete records and leaves an incomplete UTF-8 tail uncommitted', () => {
  const content = Buffer.concat([
    jsonl(
      { type: 'session', id: 's', version: 3 },
      { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: '你好' } },
    ),
    Buffer.from('{"type":'),
  ]);
  const result = parsePiHistory(content);
  assert.equal(result.header?.id, 's');
  assert.equal(result.entries.length, 1);
  assert.equal(result.committedBytes, content.length - Buffer.byteLength('{"type":'));
  assert.equal(result.diagnostics.length, 0);
});

test('reports corrupted complete lines without silently committing past them', () => {
  const result = parsePiHistory(Buffer.from('{"type":"session","id":"s"}\n{broken}\n'));
  assert.equal(result.diagnostics[0]?.line, 2);
  assert.equal(result.committedBytes, Buffer.byteLength('{"type":"session","id":"s"}\n'));
});

test('v1 entries receive stable identities and compaction indexes resolve with the header included', () => {
  const input = jsonl(
    { type: 'session', id: 's' },
    { type: 'message', message: { role: 'user' } },
    { type: 'compaction', firstKeptEntryIndex: 1, summary: 'x' },
  );
  const first = parsePiHistory(input);
  const second = parsePiHistory(input);
  assert.deepEqual(first.entries, second.entries);
  assert.equal(first.entries[1]?.parentId, first.entries[0]?.id);
  assert.equal(first.entries[1]?.data.firstKeptEntryId, first.entries[0]?.id);
});

test('v1 compaction can keep itself as its boundary', () => {
  const entries = parsePiHistory(
    jsonl(
      { type: 'session', id: 's' },
      { type: 'message', message: { role: 'user', content: 'old' } },
      { type: 'compaction', firstKeptEntryIndex: 2, summary: 's' },
    ),
  ).entries;
  assert.equal(entries[1]?.data.firstKeptEntryId, entries[1]?.id);
  assert.deepEqual(projectPiBranch(entries).diagnostics, []);
});

test('chunked parsing yields identical entries at arbitrary boundaries', () => {
  const source = Buffer.from(
    JSON.stringify({ type: 'session', id: 's', version: 3 }) +
      '\n' +
      [
        { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: '你好' } },
        { type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', content: 'ok' } },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n') +
      '\n',
  );
  const whole = parsePiHistory(source);
  for (const size of [1, 2, 3, 7, 13, 64]) {
    const parser = new PiHistoryParser();
    for (let offset = 0; offset < source.length; offset += size)
      parser.push(source.subarray(offset, offset + size));
    const result = parser.finish();
    assert.deepEqual(
      result.entries.map((entry) => ({ id: entry.id, offset: entry.offset })),
      whole.entries.map((entry) => ({ id: entry.id, offset: entry.offset })),
    );
    assert.equal(result.committedBytes, whole.committedBytes);
    assert.equal(result.header?.id, 's');
  }
});

test('draining parsed entries retains legacy compaction boundaries and duplicate detection', () => {
  const parser = new PiHistoryParser();
  parser.push(jsonl({ type: 'session', id: 's' }, { type: 'message', message: { role: 'user' } }));
  assert.deepEqual(
    parser.drain().map((entry) => entry.id),
    ['v1:2'],
  );
  assert.deepEqual(parser.finish().entries, []);
  const [compaction] = parser.push(jsonl({ type: 'compaction', firstKeptEntryIndex: 1 }));
  assert.equal(compaction?.data.firstKeptEntryId, 'v1:2');
  assert.deepEqual(
    parser.drain().map((entry) => entry.id),
    ['v1:3'],
  );

  const modern = new PiHistoryParser();
  modern.push(
    jsonl({ type: 'session', id: 's', version: 3 }, { type: 'future', id: 'a', parentId: null }),
  );
  modern.drain();
  modern.push(jsonl({ type: 'future', id: 'a', parentId: null }));
  assert.equal(modern.finish().diagnostics[0]?.code, 'duplicate-id');
});

test('resumes modern parsing at a verified complete-line checkpoint', () => {
  const header = { type: 'session', id: 's', version: 2 };
  const prefix = jsonl(header, { type: 'future', id: 'a', parentId: null });
  const tail = jsonl({
    type: 'message',
    id: 'b',
    parentId: 'a',
    message: { role: 'hookMessage', content: '继续' },
  });
  const parser = new PiHistoryParser({ header, offset: prefix.length, line: 2 });
  parser.push(tail.subarray(0, tail.length - 1));
  assert.equal(parser.offset, prefix.length);
  assert.deepEqual(parser.finish().entries, []);
  parser.push(tail.subarray(tail.length - 1));
  const whole = parsePiHistory(Buffer.concat([prefix, tail]));
  assert.deepEqual(parser.finish(), { ...whole, entries: whole.entries.slice(1) });
  assert.equal(parser.finish().entries[0]?.offset, prefix.length);
  assert.equal(parser.finish().entries[0]?.line, 3);
  assert.deepEqual(parser.finish().entries[0]?.data.message, { role: 'custom', content: '继续' });
});

test('rejects legacy or malformed parser checkpoints', () => {
  for (const checkpoint of [
    { header: { type: 'session', id: 's', version: 1 }, offset: 10, line: 1 },
    { header: { type: 'session', id: 's' }, offset: 10, line: 1 },
    { header: { type: 'message', id: 's', version: 3 }, offset: 10, line: 1 },
    { header: { type: 'session', id: '', version: 3 }, offset: 10, line: 1 },
    { header: { type: 'session', id: 's', version: 3 }, offset: -1, line: 1 },
    { header: { type: 'session', id: 's', version: 3 }, offset: 10, line: 0 },
  ])
    assert.throws(() => new PiHistoryParser(checkpoint), /Invalid pi parser checkpoint/);
});

test('projects the selected branch and latest compaction while preserving unknown entries', () => {
  const result = parsePiHistory(
    jsonl(
      { type: 'session', id: 's', version: 3 },
      { type: 'message', id: 'a', parentId: null, message: { role: 'user' } },
      { type: 'message', id: 'b', parentId: 'a', message: { role: 'system' } },
      { type: 'future', id: 'c', parentId: 'b', extra: 3 },
      { type: 'compaction', id: 'd', parentId: 'c', firstKeptEntryId: 'b', summary: 'short' },
      { type: 'message', id: 'e', parentId: 'd', message: { role: 'assistant' } },
      { type: 'message', id: 'f', parentId: 'a', message: { role: 'user' } },
    ),
  );
  assert.deepEqual(
    projectPiBranch(result.entries).path.map((e) => e.id),
    ['a', 'f'],
  );
  const branch = projectPiBranch(result.entries, 'e');
  assert.deepEqual(
    branch.path.map((e) => e.id),
    ['a', 'b', 'c', 'd', 'e'],
  );
  assert.deepEqual(
    branch.contextEntries.map((e) => e.id),
    ['d', 'c', 'e'],
  );
  assert.equal(branch.contextEntries[1]?.data.extra, 3);
});

test('reports broken branches instead of presenting partial paths as complete', () => {
  const entries = parsePiHistory(
    jsonl(
      { type: 'session', id: 's', version: 3 },
      { type: 'future', id: 'x', parentId: 'missing' },
    ),
  ).entries;
  const broken = projectPiBranch(entries);
  assert.equal(broken.diagnostics[0]?.code, 'missing-parent');
  assert.deepEqual(broken.path, []);
  assert.equal(projectPiBranch(entries, 'unknown').diagnostics[0]?.code, 'missing-leaf');
});

test('projects edits only from the selected retained branch without changing source records', () => {
  const entries = parsePiHistory(
    jsonl(
      { type: 'session', id: 's', version: 3 },
      { type: 'message', id: 'a', parentId: null, message: { role: 'assistant', content: [] } },
      { type: 'context_edit', id: 'b', parentId: 'a', targetId: 'a', replacement: null },
      {
        type: 'context_edit',
        id: 'c',
        parentId: 'b',
        targetId: 'a',
        replacement: { content: 'edited' },
      },
      { type: 'message', id: 'd', parentId: 'a', message: { role: 'user', content: 'other' } },
    ),
  ).entries;
  const branch = projectPiBranch(entries, 'c');
  assert.deepEqual(branch.messages, [
    { role: 'assistant', content: [{ type: 'text', text: 'edited' }] },
  ]);
  assert.deepEqual(projectPiBranch(entries, 'b').messages, []);
  assert.deepEqual(projectPiBranch(entries, 'd').messages, [
    { role: 'assistant', content: [] },
    { role: 'user', content: 'other' },
  ]);
  assert.deepEqual(entries[0]?.raw.message, { role: 'assistant', content: [] });
});

test('migrates old hook messages in data while retaining original records', () => {
  for (const version of [1, 2]) {
    const header = { type: 'session', id: 's', version };
    const entry = {
      type: 'message',
      id: 'a',
      parentId: null,
      message: { role: 'hookMessage', content: 'x' },
    };
    const result = parsePiHistory(jsonl(header, entry));
    assert.deepEqual(result.entries[0]?.data.message, { role: 'custom', content: 'x' });
    assert.deepEqual(result.entries[0]?.raw.message, { role: 'hookMessage', content: 'x' });
  }
});

test('rejects invalid UTF-8 in a complete record without committing it', () => {
  const header = jsonl({ type: 'session', id: 's', version: 3 });
  const result = parsePiHistory(
    Buffer.concat([
      header,
      Buffer.from('{"type":"', 'utf8'),
      Buffer.from([0xff]),
      Buffer.from('"}\n'),
    ]),
  );
  assert.equal(result.diagnostics[0]?.code, 'invalid-utf8');
  assert.equal(result.committedBytes, header.length);
});

test('projects only latest compaction and edits surviving its retained range', () => {
  const timestamp = '2025-01-01T00:00:00.000Z';
  const entries = parsePiHistory(
    jsonl(
      { type: 'session', id: 's', version: 3 },
      { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'original' } },
      {
        type: 'context_edit',
        id: 'b',
        parentId: 'a',
        targetId: 'a',
        replacement: { content: 'discarded' },
      },
      {
        type: 'compaction',
        id: 'c',
        parentId: 'b',
        firstKeptEntryId: 'a',
        summary: 'old',
        timestamp,
      },
      { type: 'message', id: 'd', parentId: 'c', message: { role: 'user', content: 'retained' } },
      {
        type: 'compaction',
        id: 'e',
        parentId: 'd',
        firstKeptEntryId: 'c',
        summary: 'new',
        tokensBefore: 100,
        timestamp,
        systemMessage: { role: 'system', content: 'checkpoint' },
      },
      {
        type: 'context_edit',
        id: 'f',
        parentId: 'e',
        targetId: 'd',
        replacement: { content: 'edited' },
      },
      { type: 'future', id: 'g', parentId: 'f', value: 42 },
    ),
  ).entries;
  const branch = projectPiBranch(entries);
  assert.deepEqual(
    branch.contextEntries.map((e) => e.id),
    ['e', 'c', 'd', 'f', 'g'],
  );
  assert.deepEqual(branch.messages, [
    { role: 'system', content: 'checkpoint' },
    {
      role: 'compactionSummary',
      summary: 'new',
      tokensBefore: 100,
      timestamp: Date.parse(timestamp),
    },
    { role: 'user', content: 'edited' },
  ]);
  assert.deepEqual(branch.projectedEntries.find((e) => e.sourceEntry.id === 'c')?.messages, []);
  assert.equal(branch.contextEntries.at(-1)?.raw.value, 42);
  assert.deepEqual(branch.diagnostics, []);
});

test('accepts a compaction boundary pointing to the compaction itself', () => {
  const entries = parsePiHistory(
    jsonl(
      { type: 'session', id: 's', version: 3 },
      { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'old' } },
      {
        type: 'compaction',
        id: 'b',
        parentId: 'a',
        firstKeptEntryId: 'b',
        summary: 's',
        timestamp: '2025-01-01',
      },
    ),
  ).entries;
  const projection = projectPiBranch(entries);
  assert.deepEqual(
    projection.contextEntries.map((entry) => entry.id),
    ['b'],
  );
  assert.deepEqual(projection.diagnostics, []);
});

test('malformed role and timestamp values cannot crash projection', () => {
  const entries = parsePiHistory(
    jsonl(
      { type: 'session', id: 's', version: 3 },
      {
        type: 'message',
        id: 'a',
        parentId: null,
        message: { role: { toString: null }, content: null },
      },
      { type: 'custom_message', id: 'b', parentId: 'a', timestamp: { toString: null } },
      {
        type: 'context_edit',
        id: 'c',
        parentId: 'b',
        targetId: 'a',
        replacement: { content: 'x' },
      },
    ),
  ).entries;
  const projection = projectPiBranch(entries);
  assert.equal(projection.messages.length, 2);
  assert.ok(Number.isNaN(projection.messages[1]?.timestamp));
});

test('diagnoses an invalid compaction boundary and retains pi-compatible partial projection', () => {
  const entries = parsePiHistory(
    jsonl(
      { type: 'session', id: 's', version: 3 },
      { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: 'x' } },
      {
        type: 'compaction',
        id: 'b',
        parentId: 'a',
        firstKeptEntryId: 'other',
        summary: 's',
        timestamp: '2025-01-01',
      },
    ),
  ).entries;
  const branch = projectPiBranch(entries);
  assert.equal(branch.diagnostics[0]?.code, 'missing-compaction-boundary');
  assert.deepEqual(
    branch.contextEntries.map((e) => e.id),
    ['b'],
  );
});

test('projects custom and branch summary entries and ignores unknown state entries', () => {
  const timestamp = '2025-01-01T00:00:00.000Z';
  const entries = parsePiHistory(
    jsonl(
      { type: 'session', id: 's', version: 3 },
      {
        type: 'custom_message',
        id: 'a',
        parentId: null,
        customType: 'note',
        display: true,
        timestamp,
      },
      {
        type: 'branch_summary',
        id: 'b',
        parentId: 'a',
        summary: 'branch',
        fromId: 'old',
        timestamp,
      },
      { type: 'branch_summary', id: 'c', parentId: 'b', summary: '', timestamp },
      { type: 'custom', id: 'd', parentId: 'c' },
      { type: 'future', id: 'e', parentId: 'd' },
    ),
  ).entries;
  assert.deepEqual(projectPiBranch(entries).messages, [
    {
      role: 'custom',
      customType: 'note',
      content: [],
      display: true,
      details: undefined,
      timestamp: Date.parse(timestamp),
    },
    { role: 'branchSummary', summary: 'branch', fromId: 'old', timestamp: Date.parse(timestamp) },
  ]);
});

test('hydratePiEntries aligns v1 firstKeptEntryIndex and hookMessage migration with parser', () => {
  const rows = [
    {
      id: 'v1:2',
      parentId: null,
      type: 'message',
      offset: 0,
      raw: { type: 'message', message: { role: 'user', content: 'first' } },
    },
    {
      id: 'v1:3',
      parentId: 'v1:2',
      type: 'message',
      offset: 10,
      raw: { type: 'message', message: { role: 'hookMessage', content: 'hook' } },
    },
    {
      id: 'v1:4',
      parentId: 'v1:3',
      type: 'compaction',
      offset: 20,
      raw: { type: 'compaction', firstKeptEntryIndex: 2, summary: 'sum' },
    },
    {
      id: 'v1:5',
      parentId: 'v1:4',
      type: 'compaction',
      offset: 30,
      raw: { type: 'compaction', firstKeptEntryIndex: 4, summary: 'self' },
    },
  ];
  const hydrated = hydratePiEntries(rows, { type: 'session', id: 's', version: 1 });
  assert.equal((hydrated[1]?.data.message as { role?: string } | undefined)?.role, 'custom');
  assert.equal(hydrated[2]?.data.firstKeptEntryId, 'v1:3');
  assert.equal(hydrated[3]?.data.firstKeptEntryId, 'v1:5');
  const projection = projectPiBranch(hydrated, 'v1:4');
  assert.equal(projection.diagnostics.length, 0);
  assert.equal(projection.messages[1]?.role, 'custom');
});

test('skips all-NUL crash-hole complete lines after header while keeping offsets and strict JSON validation', () => {
  const header = { type: 'session', id: 's', version: 3 };
  const first = {
    type: 'message',
    id: 'a',
    parentId: null,
    message: { role: 'user', content: 'hi' },
  };
  const second = {
    type: 'message',
    id: 'b',
    parentId: 'a',
    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
  };
  const nulLine = Buffer.concat([Buffer.alloc(2803, 0), Buffer.from('\n')]);
  const nulCrLfLine = Buffer.concat([Buffer.alloc(16, 0), Buffer.from('\r\n')]);
  const trailingNul = Buffer.alloc(64, 0);
  const content = Buffer.concat([
    jsonl(header, first),
    nulLine,
    nulCrLfLine,
    jsonl(second),
    trailingNul,
  ]);
  const whole = parsePiHistory(content);
  assert.deepEqual(whole.diagnostics, []);
  assert.deepEqual(whole.skippedNullLines, { count: 2, lines: [3, 4] });
  assert.deepEqual(
    whole.entries.map((item) => ({ id: item.id, line: item.line })),
    [
      { id: 'a', line: 2 },
      { id: 'b', line: 5 },
    ],
  );
  assert.equal(whole.committedBytes, content.length - trailingNul.length);
  assert.equal(
    whole.entries[1]?.offset,
    jsonl(header, first).length + nulLine.length + nulCrLfLine.length,
  );

  // Chunked streaming across 1-byte boundaries matches whole-buffer parsing.
  const streamed = new PiHistoryParser();
  for (let offset = 0; offset < content.length; offset += 7)
    streamed.push(content.subarray(offset, offset + 7));
  assert.deepEqual(streamed.finish(), whole);

  // Checkpoint resume right before the NUL line keeps line numbers and offsets aligned.
  const prefix = jsonl(header, first);
  const resumed = new PiHistoryParser({ header, offset: prefix.length, line: 2 });
  resumed.push(content.subarray(prefix.length));
  assert.deepEqual(resumed.finish(), { ...whole, entries: whole.entries.slice(1) });

  // All-NUL lines before the session header are still rejected.
  const nulHeader = parsePiHistory(
    Buffer.concat([Buffer.alloc(32, 0), Buffer.from('\n'), jsonl(header)]),
  );
  assert.equal(nulHeader.diagnostics[0]?.code, 'invalid-json');
  assert.equal(nulHeader.diagnostics[0]?.line, 1);

  // Mixed NUL and non-NUL garbage on a complete line is still rejected strictly.
  const mixed = parsePiHistory(
    Buffer.concat([jsonl(header), Buffer.from('\0\0{"type":"message"}\n')]),
  );
  assert.equal(mixed.diagnostics[0]?.code, 'invalid-json');
  assert.equal(mixed.diagnostics[0]?.line, 2);
});
