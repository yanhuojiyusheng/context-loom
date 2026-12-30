import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePiHistory } from '../src/pi-history.ts';
import { reconstructPiRequests, samePiRecordedReply } from '../src/pi-reconstructed.ts';
import { Storage } from '../src/storage.ts';

const source = {
  id: 'source',
  sessionId: 'session',
  path: '/records/session.jsonl',
  root: '/records',
  identity: 'identity',
  status: 'available',
};
const history = () =>
  parsePiHistory(
    Buffer.from(
      `${[
        { type: 'session', version: 3, id: 'session' },
        {
          type: 'message',
          id: 'system',
          parentId: null,
          message: {
            role: 'system',
            content: 'system',
            toolsAdded: [{ name: 'read', description: 'Read', parameters: { type: 'object' } }],
          },
        },
        {
          type: 'message',
          id: 'user',
          parentId: 'system',
          message: { role: 'user', content: 'question\0🙂' },
        },
        {
          type: 'message',
          id: 'a1',
          parentId: 'user',
          timestamp: '2026-11-14T00:00:00Z',
          message: {
            role: 'assistant',
            model: 'model',
            responseId: 'reply-1',
            timestamp: 1794614400000,
            stopReason: 'toolUse',
            content: [
              { type: 'thinking', thinking: 'reason', thinkingSignature: 'signature' },
              { type: 'toolCall', id: 'call', name: 'read', arguments: { path: '/tmp/a' } },
            ],
            usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 17 },
          },
        },
        {
          type: 'message',
          id: 'tool',
          parentId: 'a1',
          message: {
            role: 'toolResult',
            toolCallId: 'call',
            toolName: 'read',
            content: [{ type: 'text', text: 'result' }],
            isError: false,
          },
        },
        {
          type: 'message',
          id: 'a2',
          parentId: 'tool',
          timestamp: '2026-11-14T00:01:00Z',
          message: {
            role: 'assistant',
            model: 'model',
            responseId: 'reply-2',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'answer' }],
            usage: { input: 20, output: 7, cacheRead: 10, cacheWrite: 3, totalTokens: 40 },
          },
        },
        {
          type: 'message',
          id: 'draft',
          parentId: 'a2',
          message: { role: 'user', content: 'not sent yet' },
        },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n')}\n`,
    ),
  );

test('Pi history becomes one canonical request per response, with each original input boundary', () => {
  const parsed = history();
  const requests = [...reconstructPiRequests(source, parsed.entries)];
  assert.equal(requests.length, 2);
  assert.equal(requests[0]?.branchId, 'user');
  assert.equal(requests[1]?.branchId, 'tool');
  assert.equal(JSON.stringify(requests).includes('not sent yet'), false);
  assert.equal(JSON.stringify(requests[0]?.request).includes('answer'), false);
  const second = requests[1]?.request.messages as Array<Record<string, unknown>>;
  assert.equal(second.at(-1)?.role, 'tool');
  assert.equal(second.at(-1)?.tool_call_id, 'call');
  assert.ok(requests[0]);
  assert.equal(
    (requests[0].response.messages[0] as Record<string, unknown>).reasoning_content,
    'reason',
  );
  assert.equal(
    samePiRecordedReply(
      {
        model: 'test-model',
        messages: [
          { role: 'assistant', reasoning: 'reason', reasoning_content: 'reason', content: 'ok' },
        ],
      },
      {
        model: 'test-model',
        messages: [{ role: 'assistant', reasoning_content: 'reason', content: 'ok' }],
      },
    ),
    true,
  );
  assert.equal(requests[1]?.summary.usage?.prompt_tokens, 33);
  assert.equal(requests[1]?.summary.source, 'pi-history');
});

test('reconstructed requests retain custom input provenance beside the unchanged model payload', () => {
  const rows = [
    { type: 'session', version: 3, id: 'session' },
    {
      type: 'message',
      id: 'system',
      parentId: null,
      message: { role: 'system', content: 'Rules' },
    },
    {
      type: 'message',
      id: 'user',
      parentId: 'system',
      message: { role: 'user', content: 'Question' },
    },
    {
      type: 'custom_message',
      id: 'goal',
      parentId: 'user',
      customType: 'pi-goal-live-context',
      content: 'Goal context',
      display: false,
    },
    {
      type: 'message',
      id: 'reply',
      parentId: 'goal',
      message: { role: 'assistant', content: 'Reply', model: 'model' },
    },
  ];
  const parsed = parsePiHistory(
    Buffer.from(`${rows.map((row) => JSON.stringify(row)).join('\n')}\n`),
  );
  const input = [...reconstructPiRequests(source, parsed.entries)][0];
  assert(input);
  assert.deepEqual(input.summary.messageOrigins, {
    2: { role: 'custom', customType: 'pi-goal-live-context' },
  });
  assert.deepEqual(input.request.messages, [
    { role: 'system', content: 'Rules' },
    { role: 'user', content: 'Question' },
    { role: 'user', content: 'Goal context' },
  ]);
  assert.equal(Object.hasOwn(input.request, 'messageOrigins'), false);
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    storage.importPiRequest(input);
    assert.deepEqual(storage.get(input.id)?.summary.messageOrigins, input.summary.messageOrigins);
    assert.deepEqual(storage.get(input.id)?.request, input.request);
  } finally {
    storage.close();
  }
});

test('imported Pi requests use normal snapshots and objects, never pi_entry_bodies, and are idempotent', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    const imports = [...reconstructPiRequests(source, history().entries)];
    for (const input of imports) assert.equal(storage.importPiRequest(input), 'imported');
    assert.equal(storage.list().length, 2);
    assert.deepEqual(storage.listPiEntries('source'), []);
    for (const input of imports) {
      assert.deepEqual(storage.get(input.id)?.request, input.request);
      assert.deepEqual(storage.get(input.id)?.response, input.response);
      assert.equal(storage.importPiRequest(input), 'unchanged');
    }
    assert.equal(storage.list().length, 2);
  } finally {
    storage.close();
  }
});

test('a deleted reconstructed request is not reimported while later requests still sync', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    const imports = [...reconstructPiRequests(source, history().entries)];
    const first = imports[0]!;
    storage.importPiRequest(first);
    assert.equal(storage.delete(first.id), true);
    assert.equal(storage.importPiRequest(first), 'unchanged');
    assert.equal(storage.get(first.id), undefined);
    assert.equal(storage.importPiRequest(imports[1]!), 'imported');
    assert.equal(storage.list().length, 1);
    assert.deepEqual(storage.pruneRecords({ keepLatest: 0 }), {
      deleted: 1,
      retainedInProgress: 0,
      retainedDeletionMarkers: 2,
    });
    assert.deepEqual(storage.importPiRequests(imports), ['unchanged', 'unchanged']);
    assert.deepEqual(storage.list(), []);
  } finally {
    storage.close();
  }
});

test('Pi request summaries recover missing completion flags without hiding interrupted responses', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    const entries = history().entries;
    const final = entries.find((entry) => entry.id === 'a2');
    assert(final);
    (final.data.message as Record<string, unknown>).stopReason = 'aborted';
    const imports = [...reconstructPiRequests(source, entries)];
    for (const input of imports) {
      assert.equal(input.summary.complete, undefined);
      storage.importPiRequest(input);
    }
    const check = (rows: ReturnType<Storage['list']>) => {
      assert.equal(rows.length, 2);
      for (const row of rows) assert.equal(row.summary.complete, row.status === 'complete');
    };
    check(storage.list());
    check(storage.sessionRecordPage('session').records);
    for (const input of imports) {
      const row = storage.get(input.id);
      assert.equal(row?.summary.complete, input.response.complete);
      assert.deepEqual(row?.response, input.response);
    }
  } finally {
    storage.close();
  }
});

test('an explicit incomplete capture remains incomplete even with a complete storage status', () => {
  const storage = new Storage(':memory:');
  try {
    storage.create({ id: 'explicit', createdAt: '2026-01-01', request: { messages: [] } });
    storage.complete('explicit', {
      status: 'complete',
      response: { complete: false },
      rawResponse: '',
      summary: { complete: false },
    });
    assert.equal(storage.list()[0]?.summary.complete, false);
  } finally {
    storage.close();
  }
});

test('captured response IDs replace matching reconstructed requests without discarding other calls', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    const imports = [...reconstructPiRequests(source, history().entries)];
    for (const input of imports) storage.importPiRequest(input);
    storage.create({
      id: 'captured',
      sessionId: 'session',
      branchId: 'user',
      createdAt: '2026-11-14T00:00:00Z',
      request: { model: 'model', messages: [{ role: 'user', content: 'captured original' }] },
    });
    storage.complete('captured', {
      status: 'complete',
      response: {
        messages: [{ role: 'assistant', content: 'real response' }],
        responseId: 'reply-1',
      },
      rawResponse: 'real stream',
      summary: { responseId: 'reply-1' },
    });
    assert.equal(storage.importPiRequest(imports[0]!), 'captured');
    assert.equal(storage.list().length, 2);
    assert.equal(storage.get(imports[0]!.id), undefined);
    assert.equal(storage.get('captured')?.rawResponse, 'real stream');
    assert.ok(storage.get(imports[1]!.id));
    assert.equal(storage.delete('captured'), true);
    assert.equal(storage.importPiRequest(imports[0]!), 'unchanged');
    assert.equal(
      storage.get(imports[0]!.id),
      undefined,
      'a merged history ID stays deleted after its capture is deleted',
    );
  } finally {
    storage.close();
  }
});

test('missing response IDs do not merge different replies on the same branch and timestamp', () => {
  const parsed = parsePiHistory(
    Buffer.from(
      `${[
        { type: 'session', version: 3, id: source.sessionId },
        {
          type: 'message',
          id: 'user',
          parentId: null,
          message: { role: 'user', content: 'question' },
        },
        ...['first reply', 'different reply'].map((text, index) => ({
          type: 'message',
          id: `reply-${index}`,
          parentId: 'user',
          timestamp: '2026-11-14T00:00:00Z',
          message: { role: 'assistant', model: 'model', content: [{ type: 'text', text }] },
        })),
      ]
        .map((value) => JSON.stringify(value))
        .join('\n')}\n`,
    ),
  );
  const imports = [...reconstructPiRequests(source, parsed.entries)];
  assert.ok(imports[0]);
  assert.ok(imports[1]);
  for (const captureFirst of [false, true]) {
    const storage = new Storage(':memory:');
    try {
      storage.putPiSource(source);
      if (!captureFirst) for (const input of imports) storage.importPiRequest(input);
      storage.create({
        id: 'captured',
        sessionId: source.sessionId,
        branchId: 'user',
        createdAt: '2026-11-14T00:00:00Z',
        request: { messages: [] },
      });
      storage.complete('captured', {
        status: 'complete',
        rawResponse: 'captured first reply',
        response: { model: 'model', messages: [{ role: 'assistant', content: 'first reply' }] },
      });
      assert.equal(storage.importPiRequest(imports[0]), 'captured');
      assert.equal(storage.importPiRequest(imports[1]), captureFirst ? 'imported' : 'unchanged');
      assert.equal(storage.get(imports[0].id), undefined);
      assert.ok(storage.get(imports[1].id));
      assert.equal(storage.list().length, 2);
    } finally {
      storage.close();
    }
  }
});

test('identical replies on a fork without response IDs are not both absorbed by one capture', () => {
  const parsed = parsePiHistory(
    Buffer.from(
      `${[
        { type: 'session', version: 3, id: source.sessionId },
        {
          type: 'message',
          id: 'user',
          parentId: null,
          message: { role: 'user', content: 'question' },
        },
        ...[0, 1].map((index) => ({
          type: 'message',
          id: `fork-${index}`,
          parentId: 'user',
          timestamp: '2026-11-14T00:00:00Z',
          message: {
            role: 'assistant',
            model: 'model',
            content: [{ type: 'text', text: 'same reply' }],
          },
        })),
      ]
        .map((value) => JSON.stringify(value))
        .join('\n')}\n`,
    ),
  );
  const inputs = [...reconstructPiRequests(source, parsed.entries)];
  for (const captureFirst of [true, false]) {
    const storage = new Storage(':memory:');
    try {
      storage.putPiSource(source);
      if (!captureFirst) storage.importPiRequests(inputs);
      storage.create({
        id: 'captured',
        sessionId: source.sessionId,
        branchId: 'user',
        createdAt: '2026-11-14T00:00:00Z',
        request: { messages: [] },
      });
      storage.complete('captured', {
        status: 'complete',
        rawResponse: 'actual original',
        response: { model: 'model', messages: [{ role: 'assistant', content: 'same reply' }] },
      });
      const results = storage.importPiRequests(inputs);
      assert.ok(results.every((value) => value !== 'captured'));
      for (const input of inputs)
        assert.ok(storage.get(input.id), 'uncertain identity must preserve the Pi call');
      assert.equal(storage.get('captured')?.rawResponse, 'actual original');
      assert.equal(storage.list().length, 3);
    } finally {
      storage.close();
    }
  }
});

test('incremental sync resolves an earlier ambiguous reply without absorbing its sibling', () => {
  const session = { type: 'session', version: 3, id: source.sessionId };
  const line = (value: unknown) => JSON.stringify(value);
  const user = {
    type: 'message',
    id: 'user',
    parentId: null,
    message: { role: 'user', content: 'question' },
  };
  const reply = (id: string) => ({
    type: 'message',
    id,
    parentId: 'user',
    timestamp: '2026-11-14T00:00:00Z',
    message: { role: 'assistant', model: 'model', content: [{ type: 'text', text: 'same reply' }] },
  });
  const firstText = `${[session, user, reply('a')].map(line).join('\n')}\n`;
  const secondText = `${firstText}${line(reply('b'))}\n`;
  const parsedFirst = parsePiHistory(Buffer.from(firstText));
  const parsedSecond = parsePiHistory(Buffer.from(secondText));
  const first = [...reconstructPiRequests(source, parsedFirst.entries)];
  const second = [
    ...reconstructPiRequests(source, parsedSecond.entries, Buffer.byteLength(firstText, 'utf8')),
  ];
  assert.ok(first[0]);
  assert.equal(
    (first[0].summary.piHistory as { captureFallback?: boolean } | undefined)?.captureFallback,
    true,
  );
  assert.deepEqual(
    second.map((value) => value.entryId),
    ['a', 'b'],
  );
  assert.ok(
    second.every(
      (value) =>
        (value.summary.piHistory as { captureFallback?: boolean } | undefined)?.captureFallback ===
        false,
    ),
  );
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    assert.equal(storage.importPiRequest(first[0]), 'imported');
    assert.equal(storage.importPiRequest(second[0]!), 'imported');
    assert.equal(storage.importPiRequest(second[1]!), 'imported');
    storage.create({
      id: 'captured',
      sessionId: source.sessionId,
      branchId: 'user',
      createdAt: '2026-11-14T00:00:00Z',
      request: { messages: [] },
    });
    storage.complete('captured', {
      status: 'complete',
      rawResponse: 'actual original',
      response: { model: 'model', messages: [{ role: 'assistant', content: 'same reply' }] },
    });
    assert.ok(storage.get('captured'));
    assert.ok(storage.get(second[0]!.id));
    assert.ok(storage.get(second[1]!.id));
    assert.equal(storage.list().length, 3);
  } finally {
    storage.close();
  }
});

test('provider and branch rewrites refresh the stored Pi request', () => {
  const build = (provider: string, parentId: string) =>
    parsePiHistory(
      Buffer.from(
        `${[
          { type: 'session', version: 3, id: source.sessionId },
          { type: 'model_change', id: 'mc', parentId: null, provider: 'openai', modelId: 'm' },
          { type: 'message', id: 'u', parentId: 'mc', message: { role: 'user', content: 'q' } },
          { type: 'message', id: 'v', parentId: 'mc', message: { role: 'user', content: 'q' } },
          {
            type: 'message',
            id: 'a',
            parentId,
            timestamp: '2026-11-14T00:00:00Z',
            message: {
              role: 'assistant',
              model: 'm',
              provider,
              content: [{ type: 'text', text: 'reply' }],
            },
          },
        ]
          .map((value) => JSON.stringify(value))
          .join('\n')}\n`,
      ),
    );
  const requestFor = (provider: string, parentId: string) => {
    const [input] = [...reconstructPiRequests(source, build(provider, parentId).entries)];
    assert.ok(input);
    return input;
  };
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    const original = requestFor('openai', 'u');
    assert.equal(storage.importPiRequest(original), 'imported');
    const changedProvider = requestFor('anthropic', 'u');
    assert.notEqual(changedProvider.contentHash, original.contentHash);
    assert.equal(storage.importPiRequest(changedProvider), 'imported');
    const stored = storage.get(original.id);
    assert.equal(stored?.summary.provider, 'anthropic');
    const changedBranch = requestFor('anthropic', 'v');
    assert.notEqual(changedBranch.contentHash, changedProvider.contentHash);
    assert.equal(storage.importPiRequest(changedBranch), 'imported');
    assert.equal(storage.get(original.id)?.branchId, 'v');
  } finally {
    storage.close();
  }
});

test('bounded canonical batches roll back all calls on a storage failure and can retry', () => {
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    const imports = [...reconstructPiRequests(source, history().entries)];
    const [first, second] = imports;
    assert.ok(first);
    assert.ok(second);
    assert.throws(
      () => storage.importPiRequests([first, { ...second, sourceId: 'missing-source' }]),
      /source identity mismatch/,
    );
    assert.deepEqual(storage.list(), []);
    assert.deepEqual(storage.importPiRequests(imports), ['imported', 'imported']);
    assert.deepEqual(storage.importPiRequests(imports), ['unchanged', 'unchanged']);
    assert.throws(() => storage.importPiRequests(Array.from({ length: 17 }, () => first)), /batch/);
    assert.deepEqual(storage.get(first.id)?.request, first.request);
  } finally {
    storage.close();
  }
});

test('missing native usage remains unknown rather than a measured zero', () => {
  const parsed = history();
  const entry = parsed.entries.find((value) => value.id === 'a1');
  assert.ok(entry);
  delete (entry.data.message as Record<string, unknown>).usage;
  const input = [...reconstructPiRequests(source, parsed.entries)][0];
  assert.ok(input);
  assert.equal(input.response.usage, null);
  assert.equal(input.summary.usage, null);
  const storage = new Storage(':memory:');
  try {
    storage.putPiSource(source);
    storage.importPiRequest(input);
    const saved = storage.get(input.id);
    assert.ok(saved);
    assert.equal((saved.response as Record<string, unknown>).usage, null);
  } finally {
    storage.close();
  }
});

test('streaming reconstruction pre-validates later broken branches before yielding and handles large uncached units', () => {
  const jsonl = (...items: unknown[]) =>
    parsePiHistory(Buffer.from(`${items.map((item) => JSON.stringify(item)).join('\n')}\n`));
  const header = { type: 'session', version: 3, id: source.sessionId };
  const validPrefix = [
    header,
    { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'q1' } },
    {
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-12-20T00:00:00Z',
      message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }] },
    },
  ];
  // Broken later branches must throw before yielding a1.
  for (const [label, extra, expected] of [
    [
      'missing-parent',
      [
        {
          type: 'message',
          id: 'a2',
          parentId: 'missing',
          message: { role: 'assistant', model: 'm', content: [] },
        },
      ],
      /Unable to reconstruct Pi request a2: missing-leaf/,
    ],
    [
      'missing-compaction-boundary',
      [
        {
          type: 'compaction',
          id: 'c1',
          parentId: 'a1',
          firstKeptEntryId: 'no-such-id',
          summary: 'sum',
          timestamp: '2026-12-20T00:01:00Z',
        },
        {
          type: 'message',
          id: 'a2',
          parentId: 'c1',
          message: { role: 'assistant', model: 'm', content: [] },
        },
      ],
      /Unable to reconstruct Pi request a2: missing-compaction-boundary/,
    ],
    [
      'invalid-context-edit',
      [
        {
          type: 'context_edit',
          id: 'e1',
          parentId: 'a1',
          targetId: 'u1',
          replacement: { bad: true },
        },
        {
          type: 'message',
          id: 'a2',
          parentId: 'e1',
          message: { role: 'assistant', model: 'm', content: [] },
        },
      ],
      /Unable to reconstruct Pi request a2: invalid-context-edit/,
    ],
  ] as const) {
    const gen = reconstructPiRequests(source, jsonl(...validPrefix, ...extra).entries);
    assert.throws(() => gen.next(), expected, `expected pre-validation failure for ${label}`);
  }

  // Large (>64 KiB) image toolResult + context_edit + compaction across multiple turns stays exact.
  const bigImage = 'A'.repeat(96 * 1024);
  const parsed = jsonl(
    header,
    { type: 'model_change', id: 'mc1', parentId: null, provider: 'openai', modelId: 'gpt-5' },
    {
      type: 'message',
      id: 'sys1',
      parentId: 'mc1',
      message: { role: 'system', content: 'old system' },
    },
    {
      type: 'message',
      id: 'u1',
      parentId: 'sys1',
      message: { role: 'user', content: 'inspect image' },
    },
    {
      type: 'message',
      id: 'tr1',
      parentId: 'u1',
      message: {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'read',
        content: [{ type: 'image', mimeType: 'image/png', data: bigImage }],
      },
    },
    {
      type: 'compaction',
      id: 'c1',
      parentId: 'tr1',
      firstKeptEntryId: 'sys1',
      summary: 'kept',
      timestamp: '2026-12-20T00:01:00Z',
    },
    {
      type: 'context_edit',
      id: 'ed1',
      parentId: 'c1',
      targetId: 'u1',
      replacement: { content: 'edited question' },
    },
    {
      type: 'message',
      id: 'a1',
      parentId: 'ed1',
      timestamp: '2026-12-20T00:02:00Z',
      message: { role: 'assistant', model: 'gpt-5', content: [{ type: 'text', text: 'r1' }] },
    },
    {
      type: 'message',
      id: 'u2',
      parentId: 'a1',
      message: { role: 'user', content: 'follow-up' },
    },
    {
      type: 'message',
      id: 'a2',
      parentId: 'u2',
      timestamp: '2026-12-20T00:03:00Z',
      message: { role: 'assistant', model: 'gpt-5', content: [{ type: 'text', text: 'r2' }] },
    },
  );
  const items = [...reconstructPiRequests(source, parsed.entries)];
  assert.equal(items.length, 2);
  const [first, second] = items;
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.summary.provider, 'openai');
  assert.equal(second.summary.provider, 'openai');
  // Pre-compaction system message at firstKeptEntryId is filtered out just like projectPiBranch.
  const firstMessages = first.request.messages as Array<{ role: string; content: unknown }>;
  assert.deepEqual(
    firstMessages.map((m) => m.role),
    ['user', 'user', 'tool'],
  );
  assert.equal(firstMessages[1]?.content, 'edited question');
  // Same large image & edited message produce identical unit hashes across turns.
  assert.equal(first.unitHashes.messages[1], second.unitHashes.messages[1]);
  assert.equal(first.unitHashes.messages[2], second.unitHashes.messages[2]);
});

test('empty assistant responseId is normalized to missing on reconstruction', () => {
  const parsed = parsePiHistory(
    Buffer.from(
      `${[
        { type: 'session', version: 3, id: 'session' },
        { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'hi' } },
        {
          type: 'message',
          id: 'a1',
          parentId: 'u1',
          timestamp: '2026-12-20T00:01:00Z',
          message: {
            role: 'assistant',
            model: 'gpt-5',
            responseId: '',
            stopReason: 'stop',
            content: [{ type: 'text', text: 'ok' }],
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
          },
        },
      ]
        .map((value) => JSON.stringify(value))
        .join('\n')}\n`,
    ),
  );
  const [input] = [...reconstructPiRequests(source, parsed.entries)];
  assert.ok(input);
  assert.equal(input.response.responseId, null);
  assert.equal(input.summary.responseId, null);
});
