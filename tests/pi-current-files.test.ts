import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiCurrentFiles } from '../src/pi-current-files.ts';

const jsonl = (...items: unknown[]) => `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
const header = { type: 'session', version: 3, id: 'session' };
const entry = (id: string, parentId: string | null, message: unknown) => ({
  type: 'message',
  id,
  parentId,
  message,
});

test('current context reads Pi files without a running extension, database or history import', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'loom-file-current-')));
  const path = join(dir, 'session.jsonl');
  const text = jsonl(
    header,
    entry('s', null, {
      role: 'system',
      content: '',
      sections: { base: 'old' },
      toolsAdded: [{ name: 'old' }],
    }),
    { type: 'model_change', id: 'm', parentId: 's', provider: 'vendor', modelId: 'configured' },
    entry('u', 'm', { role: 'user', content: 'original' }),
    {
      type: 'context_edit',
      id: 'edit',
      parentId: 'u',
      targetId: 'u',
      replacement: { content: 'before compaction' },
    },
    entry('other', 's', { role: 'user', content: 'abandoned branch' }),
    {
      type: 'compaction',
      id: 'c',
      parentId: 'edit',
      firstKeptEntryId: 'u',
      summary: 'summary',
      systemMessage: {
        role: 'system',
        content: '',
        sections: { base: 'current', cwd: 'removed' },
        toolsAdded: [{ name: 'read', parameters: { type: 'object' } }],
      },
    },
    entry('patch', 'c', {
      role: 'system',
      content: '',
      sections: { cwd: null, extra: 'new section' },
      toolsRemoved: [{ name: 'read' }],
      toolsAdded: [{ name: 'write' }],
    }),
    entry('a', 'patch', {
      role: 'assistant',
      provider: 'vendor',
      model: 'current-model',
      api: 'openai-completions',
      content: [{ type: 'text', text: 'latest' }],
    }),
    { type: 'thinking_level_change', id: 'thinking', parentId: 'a', thinkingLevel: 'high' },
    {
      type: 'context_edit',
      id: 'last',
      parentId: 'thinking',
      targetId: 'u',
      replacement: { content: 'edited\0🙂' },
    },
  );
  await writeFile(path, text);
  try {
    const files = new PiCurrentFiles([dir]);
    const result = await files.view('session');
    assert.equal(result?.state, 'ready');
    const snapshot = result?.snapshot;
    assert.ok(snapshot);
    assert.equal(snapshot.source, 'session-file');
    assert.equal(snapshot.sourcePath, path);
    assert.equal(snapshot.branchId, 'last');
    assert.equal(snapshot.systemPrompt, 'current\n\nnew section');
    assert.deepEqual(snapshot.tools, [{ name: 'write' }]);
    assert.equal(snapshot.model?.id, 'current-model');
    assert.equal(snapshot.thinkingLevel, 'high');
    assert.ok(
      snapshot.messages.some(
        (value) =>
          (value as { role?: string; content?: string }).role === 'user' &&
          (value as { content?: string }).content === 'edited\0🙂',
      ),
    );
    assert.ok(
      snapshot.messages.some((value) => (value as { role?: string }).role === 'compactionSummary'),
    );
    assert.ok(!JSON.stringify(snapshot.messages).includes('abandoned branch'));
    const unchanged = await files.view('session', result?.snapshotId);
    assert.equal(unchanged?.snapshot, undefined);
    assert.equal(unchanged?.unchanged, true);
    assert.equal(unchanged?.snapshotId, result?.snapshotId);
    await writeFile(
      path,
      text + jsonl(entry('new', 'last', { role: 'user', content: 'new input' })),
    );
    const changed = await files.view('session', result?.snapshotId);
    assert.equal(changed?.snapshot?.branchId, 'new');
    assert.notEqual(changed?.snapshotId, result?.snapshotId);
    assert.equal(
      await readFile(path, 'utf8'),
      text + jsonl(entry('new', 'last', { role: 'user', content: 'new input' })),
    );
    assert.deepEqual(await readdir(dir), ['session.jsonl']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('file context retains complete lines during appends and reports malformed records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-file-tail-'));
  const path = join(dir, 'session.jsonl');
  const prefix = jsonl(header, entry('a', null, { role: 'user', content: 'complete' }));
  await writeFile(path, `${prefix}{"type":`);
  try {
    const files = new PiCurrentFiles([dir]);
    assert.equal((await files.view('session'))?.snapshot?.partial, true);
    await writeFile(path, prefix + jsonl(entry('b', 'a', { role: 'assistant', content: [] })));
    assert.equal((await files.view('session'))?.snapshot?.partial, false);
    await writeFile(
      path,
      Buffer.concat([
        Buffer.from(prefix),
        Buffer.alloc(64, 0),
        Buffer.from('\n'),
        Buffer.from(jsonl(entry('b', 'a', { role: 'assistant', content: [] }))),
      ]),
    );
    assert.equal((await files.view('session', undefined, true))?.snapshot?.messages.length, 2);
    await writeFile(path, `${prefix}{broken}\n`);
    await assert.rejects(files.view('session', undefined, true), /invalid-json|corrupted/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('file lookup stays inside configured Pi roots and never follows linked records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-file-roots-'));
  const outside = await mkdtemp(join(tmpdir(), 'loom-file-outside-'));
  await writeFile(join(outside, 'session.jsonl'), jsonl(header));
  await symlink(join(outside, 'session.jsonl'), join(dir, 'linked.jsonl'));
  await symlink(outside, join(dir, 'linked-dir'));
  try {
    const files = new PiCurrentFiles([dir]);
    assert.equal(await files.view('session'), undefined);
    await assert.rejects(files.view(''), /Invalid/);
    assert.deepEqual(await readdir(dir), ['linked-dir', 'linked.jsonl']);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('file current contexts larger than the previous 32 MiB limit remain intact', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-file-large-'));
  const path = join(dir, 'session.jsonl');
  const content = 'x'.repeat(33 * 1024 * 1024);
  await writeFile(path, jsonl(header, entry('large', null, { role: 'user', content })));
  try {
    const files = new PiCurrentFiles([dir]);
    const result = await files.view('session');
    assert.ok(result?.snapshot);
    assert.equal(
      (result.snapshot.messages[0] as { content?: string }).content?.length,
      content.length,
    );
    await assert.rejects(
      new PiCurrentFiles([dir], { maxBytes: 1024 }).view('session'),
      /exceeds the 1 KiB limit \(current 33 MiB\)/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('file current view honors maxFileBytes separately from projected snapshot maxBytes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-file-max-bytes-'));
  const path = join(dir, 'session.jsonl');
  const content = jsonl(
    header,
    entry('old', null, { role: 'user', content: 'x'.repeat(2048) }),
    {
      type: 'compaction',
      id: 'comp',
      parentId: 'old',
      firstKeptEntryId: 'comp',
      summary: 'short summary',
      timestamp: '2026-12-20T00:00:00.000Z',
    },
    entry('latest', 'comp', { role: 'user', content: 'hi' }),
  );
  await writeFile(path, content);
  try {
    // Source file is > 2 KiB, but the projected post-compaction snapshot is < 1 KiB.
    const view = await new PiCurrentFiles([dir], { maxFileBytes: 8192, maxBytes: 1024 }).view(
      'session',
    );
    assert.ok(view?.snapshot);
    assert.equal(view.snapshot.messages.length, 2);
    await assert.rejects(
      new PiCurrentFiles([dir], { maxFileBytes: 1024, maxBytes: 8192 }).view('session'),
      /exceeds the 1 KiB limit/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
