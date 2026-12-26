import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { constants, zstdCompressSync } from 'node:zlib';
import { snapshotCapturedReply } from '../src/cost.ts';
import {
  canonicalDshUsage,
  configuredDshRoots,
  discoverDshSessionArtifacts,
  parseDshJsonlBuffer,
  parseDshLogFilename,
  readDshJsonlFile,
  readDshSqliteSession,
  reconstructDshSession,
  scanZstdFrames,
} from '../src/dsh-history.ts';

function zstdFrame(text: string): Buffer {
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
}

function makeSampleEvents() {
  const header = {
    type: 'session',
    version: 4,
    id: 'dsh-sess-001',
    createdAt: Date.parse('2026-12-20T10:00:00.000Z'),
    cwd: '/workspace/demo',
    isSeeded: false,
    delegationDepth: 0,
  };
  const events = [
    {
      seq: 0,
      type: 'request/header',
      time: Date.parse('2026-12-20T10:00:01.000Z'),
      data: {
        reason: 'initial',
        header: {
          config: { provider: 'deepseek', model: 'deepseek-v4-pro' },
          tools: [
            {
              name: 'read_file',
              description: 'Read a file from disk',
              parameters: { type: 'object', properties: { path: { type: 'string' } } },
            },
            {
              name: 'write_file',
              description: 'Write a file to disk',
              parameters: { type: 'object', properties: { path: { type: 'string' } } },
            },
          ],
        },
      },
    },
    {
      seq: 1,
      type: 'system/message',
      time: Date.parse('2026-12-20T10:00:01.100Z'),
      surfaceOp: 'append',
      data: {
        turn: 0,
        step: 0,
        message: {
          id: 'sys-1',
          role: 'system',
          source: { kind: 'system-prompt' },
          content: [{ type: 'text', text: 'You are DSH.' }],
        },
      },
    },
    {
      seq: 2,
      type: 'user/message',
      time: Date.parse('2026-12-20T10:00:02.000Z'),
      surfaceOp: 'append',
      data: {
        id: 'usr-1',
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: 'Inspect README.md please' },
          { type: 'image', attachment: { name: 'shot.png', mimeType: 'image/png' } },
          { type: 'file', attachment: { name: 'notes.txt', size: 42 } },
        ],
      },
    },
    {
      seq: 3,
      type: 'assistant/message',
      time: Date.parse('2026-12-20T10:00:05.000Z'),
      surfaceOp: 'append',
      data: {
        turn: 0,
        step: 0,
        message: {
          id: 'asst-1',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' },
          content: [
            { type: 'reasoning', text: 'Let me read README.md first.' },
            { type: 'text', text: 'Reading README.md...' },
            {
              type: 'tool-call',
              id: 'call_1',
              name: 'read_file',
              arguments: '{"path":"README.md"}',
            },
          ],
        },
        stream: [],
        usage: {
          inputTokens: 400,
          cacheReadTokens: 600,
          cacheWriteTokens: 0,
          outputTokens: 120,
          reasoningTokens: 45,
          totalTokens: 1120,
        },
      },
    },
    {
      seq: 4,
      type: 'tool/result',
      time: Date.parse('2026-12-20T10:00:05.500Z'),
      surfaceOp: 'append',
      data: {
        turn: 0,
        step: 0,
        message: {
          id: 'tool-1',
          role: 'tool',
          source: { kind: 'tool', callId: 'call_1' },
          content: [{ type: 'text', text: '# Demo Project' }],
        },
      },
    },
    {
      seq: 5,
      type: 'developer/message',
      time: Date.parse('2026-12-20T10:00:06.000Z'),
      surfaceOp: 'append',
      data: {
        turn: 0,
        step: 1,
        message: {
          id: 'dev-1',
          role: 'developer',
          source: { kind: 'developer' },
          content: [{ type: 'tool-removal', toolName: 'write_file' }],
        },
      },
    },
    {
      seq: 6,
      type: 'user/message',
      time: Date.parse('2026-12-20T10:00:07.000Z'),
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 4 },
      data: {
        id: 'compact-1',
        role: 'user',
        source: { kind: 'compact-checkpoint' },
        content: [{ type: 'text', text: 'Compacted summary: inspected README.md.' }],
      },
    },
    {
      seq: 7,
      type: 'assistant/message',
      time: Date.parse('2026-12-20T10:00:09.000Z'),
      surfaceOp: 'append',
      data: {
        turn: 0,
        step: 1,
        interrupted: true,
        message: {
          id: 'asst-2',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-v4-pro' },
          content: [{ type: 'text', text: 'Partial final answer...' }],
        },
        stream: [],
        usage: {
          inputTokens: 200,
          cacheReadTokens: 300,
          outputTokens: 50,
        },
      },
    },
    {
      seq: 8,
      type: 'session/title',
      time: Date.parse('2026-12-20T10:00:10.000Z'),
      data: {
        title: 'Early Title',
        messageSeqs: [2],
        source: { kind: 'fallback' },
      },
    },
    {
      seq: 9,
      type: 'session/title',
      time: Date.parse('2026-12-20T10:00:11.000Z'),
      data: {
        title: 'Inspect Demo README',
        messageSeqs: [2],
        source: { kind: 'user' },
      },
    },
  ];
  return { header, events };
}

describe('dsh-history', () => {
  it('parses canonical DSH generation filenames strictly', () => {
    assert.deepEqual(parseDshLogFilename('session.jsonl'), { version: 0, compression: 'none' });
    assert.deepEqual(parseDshLogFilename('session.jsonl.zstd'), {
      version: 0,
      compression: 'zstd',
    });
    assert.deepEqual(parseDshLogFilename('session.v1.jsonl'), { version: 1, compression: 'none' });
    assert.deepEqual(parseDshLogFilename('session.v4.jsonl.zstd'), {
      version: 4,
      compression: 'zstd',
    });
    assert.equal(parseDshLogFilename('session.v0.jsonl.zstd'), null);
    assert.equal(parseDshLogFilename('session.v04.jsonl.zstd'), null);
    assert.equal(parseDshLogFilename('session.v4.jsonl.zstd.tmp'), null);
    assert.equal(parseDshLogFilename('session.lock'), null);
  });

  it('parses multi-frame Zstandard DSH logs and tolerates a torn trailing frame', () => {
    const { header, events } = makeSampleEvents();
    const frame1 = zstdFrame(`${JSON.stringify(header)}\n`);
    const frame2 = zstdFrame(
      `${events
        .slice(0, 4)
        .map((e) => JSON.stringify(e))
        .join('\n')}\n`,
    );
    const frame3 = zstdFrame(
      `${events
        .slice(4)
        .map((e) => JSON.stringify(e))
        .join('\n')}\n`,
    );

    const full = Buffer.concat([frame1, frame2, frame3]);
    const scan = scanZstdFrames(full);
    assert.equal(scan.frames.length, 3);
    assert.equal(scan.tornStart, undefined);

    const parsed = parseDshJsonlBuffer(full, 'zstd');
    assert.equal(parsed.header.id, 'dsh-sess-001');
    assert.equal(parsed.events.length, events.length);
    assert.equal(parsed.truncated, false);

    // Truncate the third frame mid-payload and verify clean recovery of frames 1-2.
    const torn = Buffer.concat([frame1, frame2, frame3.subarray(0, Math.floor(frame3.length / 2))]);
    const tornScan = scanZstdFrames(torn);
    assert.equal(tornScan.frames.length, 2);
    assert.equal(tornScan.tornStart, frame1.length + frame2.length);

    const parsedTorn = parseDshJsonlBuffer(torn, 'zstd');
    assert.equal(parsedTorn.header.id, 'dsh-sess-001');
    assert.equal(parsedTorn.events.length, 4);
    assert.equal(parsedTorn.truncated, true);
    assert.equal(parsedTorn.warnings.length, 1);

    // Corrupt magic fails explicitly.
    assert.throws(
      () => scanZstdFrames(Buffer.from('not-zstd-data')),
      /Corrupt Zstandard session log/i,
    );
  });

  it('reconstructs DSH sessions with compaction surface replace, tool updates, and disjoint usage', () => {
    const { header, events } = makeSampleEvents();
    const plain = Buffer.from(
      `${JSON.stringify(header)}\n${events.map((e) => JSON.stringify(e)).join('\n')}\n`,
      'utf8',
    );
    const parsed = parseDshJsonlBuffer(plain, 'none');
    const reconstructed = reconstructDshSession(parsed, 'dsh-src-1');

    assert.equal(reconstructed.sessionId, 'dsh-sess-001');
    assert.equal(reconstructed.sessionName, 'Inspect Demo README');
    assert.equal(reconstructed.firstUser, 'Inspect README.md please');
    assert.equal(reconstructed.cwd, '/workspace/demo');
    assert.equal(reconstructed.lastModel, 'deepseek-v4-pro');
    assert.equal(reconstructed.lastProvider, 'deepseek');
    assert.equal(reconstructed.replies, 2);
    assert.equal(reconstructed.inputTokens, 600);
    assert.equal(reconstructed.cacheReadTokens, 900);
    assert.equal(reconstructed.cacheWriteTokens, 0);
    assert.equal(reconstructed.outputTokens, 170);
    assert.equal(reconstructed.totalTokens, 1670);

    // Turn 1: system + user (with image & file placeholders) + 2 tools.
    const turn1 = reconstructed.turns[0]!;
    assert.match(turn1.id, /^[a-f0-9-]{36}$/);
    assert.equal(turn1.status, 'complete');
    assert.equal(turn1.summary.source, 'dsh-history');
    assert.equal(turn1.summary.client, 'dsh');
    const t1Messages = turn1.request.messages as Array<Record<string, unknown>>;
    assert.equal(t1Messages.length, 2);
    assert.equal(t1Messages[0]?.role, 'system');
    assert.equal(t1Messages[0]?.content, 'You are DSH.');
    assert.equal(t1Messages[1]?.role, 'user');
    const t1UserParts = t1Messages[1]?.content as Array<{ type: string; text: string }>;
    assert.equal(t1UserParts.length, 3);
    assert.match(t1UserParts[1]!.text, /Image attachment: shot\.png/);
    assert.match(t1UserParts[2]!.text, /File attachment: notes\.txt/);
    assert.equal((turn1.request.tools as unknown[]).length, 2);

    const t1Reply = turn1.response.messages[0]!;
    assert.equal(t1Reply.reasoning_content, 'Let me read README.md first.');
    assert.equal((t1Reply.tool_calls as Array<Record<string, unknown>>).length, 1);

    // Disjoint usage converts cleanly into Loom canonical usage + exact cost calculation.
    assert.equal(turn1.summary.usage?.prompt_tokens, 1000);
    assert.equal(turn1.summary.usage?.completion_tokens, 120);
    assert.deepEqual(turn1.summary.usage?.prompt_tokens_details, {
      cached_tokens: 600,
      cache_write_tokens: 0,
    });
    const cost = snapshotCapturedReply(
      turn1.summary.responseModel,
      turn1.summary.usage,
      turn1.createdAt,
      turn1.summary.provider,
    );
    assert.ok(cost && cost.amount > 0, 'cost snapshot should resolve for deepseek-v4-pro');
    // 2026-12-20 is Sunday (off-peak 0.5x): (400*0.66 + 600*0.022 + 120*1.98) / 1e6
    const expectedAmount = (400 * 0.66 + 600 * 0.022 + 120 * 1.98) / 1_000_000;
    assert.ok(Math.abs(cost.amount - expectedAmount) < 1e-12);

    // Turn 2: surfaceOp replace(2..4) replaced user+assistant+tool with compacted user summary,
    // developer tool-removal removed write_file leaving only read_file, and interrupted flag set.
    const turn2 = reconstructed.turns[1]!;
    assert.equal(turn2.status, 'interrupted');
    assert.equal(turn2.response.complete, false);
    const t2Messages = turn2.request.messages as Array<Record<string, unknown>>;
    assert.equal(t2Messages.length, 3); // system (seq 1), compacted user (seq 6), developer (seq 5)
    assert.deepEqual(
      t2Messages.map((m) => m.role),
      ['system', 'user', 'developer'],
    );
    const t2Tools = turn2.request.tools as Array<{ function: { name: string } }>;
    assert.deepEqual(
      t2Tools.map((t) => t.function.name),
      ['read_file'],
    );
  });

  it('discovers JSONL and SQLite sessions while skipping residue, symlinks, and giving SQLite precedence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-dsh-discover-'));
    try {
      const root = join(dir, 'sessions');
      const project = join(root, '--workspace-demo--');
      const sessDirA = join(project, 'sess-a');
      const sessDirResidue = join(project, 'sess-dead~deleting-abcdef123456');
      const sessDirOverlap = join(project, 'sess-sql');
      const outside = join(dir, 'outside');
      await mkdir(sessDirA, { recursive: true });
      await mkdir(sessDirResidue, { recursive: true });
      await mkdir(sessDirOverlap, { recursive: true });
      await mkdir(outside, { recursive: true });

      const headerA = {
        type: 'session',
        version: 4,
        id: 'sess-a',
        createdAt: 1700000000000,
        cwd: '/workspace/demo',
        isSeeded: false,
        delegationDepth: 0,
      };
      // Write v1 plaintext AND v4 zstd in sessDirA: v4 zstd must win.
      await writeFile(join(sessDirA, 'session.v1.jsonl'), `${JSON.stringify(headerA)}\n`);
      await writeFile(
        join(sessDirA, 'session.v4.jsonl.zstd'),
        zstdFrame(`${JSON.stringify(headerA)}\n`),
      );
      await writeFile(
        join(sessDirResidue, 'session.v4.jsonl.zstd'),
        zstdFrame(`${JSON.stringify({ ...headerA, id: 'sess-dead' })}\n`),
      );
      await writeFile(
        join(sessDirOverlap, 'session.v4.jsonl.zstd'),
        zstdFrame(`${JSON.stringify({ ...headerA, id: 'sess-sql' })}\n`),
      );
      await symlink(outside, join(project, 'symlink-session'));

      // Create a minimal DSH SQLite store with session_summary and session_events views.
      const segmentsDir = join(root, '.segments');
      await mkdir(segmentsDir, { recursive: true });
      const dbPath = join(segmentsDir, 'sessions.sqlite');
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(`
          CREATE TABLE session_summary (
            session_id TEXT PRIMARY KEY,
            created_at INTEGER,
            cwd TEXT,
            parent_session TEXT,
            origin TEXT,
            agent_preset TEXT,
            inherited_count INTEGER,
            event_count INTEGER,
            last_event_time INTEGER
          );
          CREATE TABLE session_events (
            session_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            type TEXT NOT NULL,
            time INTEGER NOT NULL,
            surface_op TEXT,
            codec INTEGER NOT NULL,
            data BLOB
          );
        `);
        db.prepare(`INSERT INTO session_summary VALUES (?, ?, ?, NULL, NULL, NULL, 0, 2, ?)`).run(
          'sess-sql',
          1700000000000,
          '/workspace/sql',
          1700000005000,
        );
        const userPayload = JSON.stringify({
          id: 'u1',
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Hello from SQLite' }],
        });
        const assistantPayload = zstdCompressSync(
          Buffer.from(
            JSON.stringify({
              turn: 0,
              step: 0,
              message: {
                id: 'a1',
                role: 'assistant',
                source: { kind: 'model', provider: 'openai', model: 'gpt-4.1' },
                content: [{ type: 'text', text: 'Hi from compressed SQLite row!' }],
              },
              stream: [],
              usage: { inputTokens: 10, outputTokens: 5 },
            }),
            'utf8',
          ),
        );
        const ins = db.prepare(`INSERT INTO session_events VALUES (?, ?, ?, ?, ?, ?, ?)`);
        ins.run('sess-sql', 0, 'user/message', 1700000001000, 'append', 0, userPayload);
        ins.run('sess-sql', 1, 'assistant/message', 1700000005000, 'append', 1, assistantPayload);
      } finally {
        db.close();
      }

      const { artifacts, missingRoots } = await discoverDshSessionArtifacts([
        root,
        join(dir, 'does-not-exist'),
      ]);
      assert.equal(missingRoots.length, 1);
      assert.equal(artifacts.length, 2);

      const jsonlArt = artifacts.find((a) => a.backend === 'jsonl');
      const sqlArt = artifacts.find((a) => a.backend === 'sqlite');
      assert.ok(jsonlArt);
      assert.equal(jsonlArt.version, 4);
      assert.equal(jsonlArt.compression, 'zstd');
      const loadedJsonl = await readDshJsonlFile(jsonlArt.path, jsonlArt.compression!);
      assert.equal(loadedJsonl.parsed.header.id, 'sess-a');

      assert.ok(sqlArt);
      assert.equal(sqlArt.sessionId, 'sess-sql');
      const loadedSql = readDshSqliteSession(sqlArt.path, 'sess-sql');
      const recSql = reconstructDshSession(loadedSql, 'dsh-sql-src');
      assert.equal(recSql.replies, 1);
      assert.equal(recSql.firstUser, 'Hello from SQLite');
      assert.equal(recSql.lastModel, 'gpt-4.1');
      assert.equal(recSql.turns[0]?.summary.usage?.total_tokens, 15);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('resolves configuredDshRoots from DSH_HOME and LOOM_DSH_SESSION_DIRS', () => {
    const customDsh = resolve('/tmp/custom-dsh');
    const extraA = resolve('/tmp/extra-a');
    const extraB = resolve('/tmp/extra-b');
    const defaultSessions = join(customDsh, 'sessions');
    const roots = configuredDshRoots({
      DSH_HOME: customDsh,
      LOOM_DSH_SESSION_DIRS: [extraA, extraB, defaultSessions].join(delimiter),
    });
    assert.ok(roots.includes(defaultSessions));
    assert.ok(roots.includes(extraA));
    assert.ok(roots.includes(extraB));
    assert.equal(roots.length, 3);
  });

  it('returns null for incomplete DSH usage objects', () => {
    assert.equal(canonicalDshUsage(null), null);
    assert.equal(canonicalDshUsage({ inputTokens: 10 }), null);
    assert.equal(canonicalDshUsage({ inputTokens: -1, outputTokens: 5 }), null);
  });
});
