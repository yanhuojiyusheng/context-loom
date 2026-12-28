import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createAntigravityHistoryAdapter } from '../src/adapters/antigravity-adapter.ts';
import { AgentSyncManager } from '../src/agent-sync.ts';
import {
  configuredAntigravityRoots,
  discoverAntigravitySessionArtifacts,
  extractAntigravityUserText,
  normalizeAntigravityUsage,
  readAntigravityTranscriptSession,
  reconstructAntigravitySession,
} from '../src/antigravity-history.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import { projectRoot } from '../src/runtime-paths.ts';
import { createLoomServer } from '../src/server.ts';

const execFileAsync = promisify(execFile);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  if ('shutdown' in server && typeof server.shutdown === 'function') await server.shutdown();
}

async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  description: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

test('Antigravity helpers normalize usage, user wrappers, and root discovery', () => {
  assert.deepEqual(
    normalizeAntigravityUsage({ inputTokens: 3039, cacheReadTokens: 12000, outputTokens: 120 }),
    {
      prompt_tokens: 15039,
      completion_tokens: 120,
      total_tokens: 15159,
      prompt_tokens_details: { cached_tokens: 12000 },
      cached_tokens: 12000,
    },
  );
  assert.equal(
    normalizeAntigravityUsage({ inputTokens: null, cacheReadTokens: null, outputTokens: null }),
    null,
  );

  assert.equal(
    extractAntigravityUserText(
      '<USER_REQUEST>\nImplement Antigravity sync\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime: now\n</ADDITIONAL_METADATA>',
    ),
    'Implement Antigravity sync',
  );
  assert.equal(extractAntigravityUserText('Plain prompt text'), 'Plain prompt text');

  const explicitRoots = configuredAntigravityRoots({
    ANTIGRAVITY_BRAIN_DIR: '/tmp/custom-ag/brain',
    LOOM_ANTIGRAVITY_SESSION_DIRS: '/tmp/extra-ag/brain',
  });
  assert.equal(explicitRoots.length, 2);
});

test('Antigravity bounded transcript reads detect truncation at MiB boundaries and propagate warnings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loom-antigravity-trunc-'));
  const capBytes = 1024 * 1024;
  const makeLine = (stepIndex: number, targetBytes: number): string => {
    const entry = {
      step_index: stepIndex,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T03:00:00Z',
      model: 'gemini-4-neon-high',
      content: '',
    };
    const emptyBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    const padded = { ...entry, content: 'a'.repeat(targetBytes - emptyBytes) };
    const line = JSON.stringify(padded);
    assert.equal(Buffer.byteLength(line, 'utf8'), targetBytes);
    return line;
  };

  try {
    // Exact cap with trailing newline: no extra byte, not truncated.
    await writeFile(join(root, 'exact-newline.jsonl'), `${makeLine(0, capBytes - 1)}\n`, 'utf8');
    const exactNewline = readAntigravityTranscriptSession(join(root, 'exact-newline.jsonl'), {
      sessionId: 'exact-newline',
      maxBytes: capBytes,
    });
    assert(exactNewline);
    assert.equal(exactNewline.truncated, false);
    assert.equal(exactNewline.entries.length, 1);
    assert.deepEqual(exactNewline.warnings, []);

    // Exact cap without trailing newline: not truncated.
    await writeFile(join(root, 'exact-eof.jsonl'), makeLine(0, capBytes), 'utf8');
    const exactEof = readAntigravityTranscriptSession(join(root, 'exact-eof.jsonl'), {
      sessionId: 'exact-eof',
      maxBytes: capBytes,
    });
    assert(exactEof);
    assert.equal(exactEof.truncated, false);
    assert.equal(exactEof.entries.length, 1);
    assert.deepEqual(exactEof.warnings, []);

    // Complete line filling the cap with its newline just beyond the boundary: keep the line.
    await writeFile(
      join(root, 'line-at-cap-lf.jsonl'),
      `${makeLine(0, capBytes)}\n${makeLine(1, 256)}\n`,
      'utf8',
    );
    const lineAtCapLf = readAntigravityTranscriptSession(join(root, 'line-at-cap-lf.jsonl'), {
      sessionId: '[REDACTED]',
      maxBytes: capBytes,
    });
    assert(lineAtCapLf);
    assert.equal(lineAtCapLf.truncated, true);
    assert.equal(lineAtCapLf.entries.length, 1);
    assert.equal(lineAtCapLf.entries[0]?.stepIndex, 0);
    assert.equal(lineAtCapLf.warnings.length, 1);
    assert.match(lineAtCapLf.warnings[0] ?? '', /exceeded 1 MiB cap/);

    // Same boundary with CRLF terminator just beyond the cap.
    await writeFile(
      join(root, 'line-at-cap-crlf.jsonl'),
      `${makeLine(0, capBytes)}\r\n${makeLine(1, 256)}\r\n`,
      'utf8',
    );
    const lineAtCapCrlf = readAntigravityTranscriptSession(join(root, 'line-at-cap-crlf.jsonl'), {
      sessionId: '[REDACTED]',
      maxBytes: capBytes,
    });
    assert(lineAtCapCrlf);
    assert.equal(lineAtCapCrlf.truncated, true);
    assert.equal(lineAtCapCrlf.entries.length, 1);
    assert.equal(lineAtCapCrlf.entries[0]?.stepIndex, 0);
    assert.equal(lineAtCapCrlf.warnings.length, 1);
    assert.match(lineAtCapCrlf.warnings[0] ?? '', /exceeded 1 MiB cap/);

    // Over cap aligned to the MiB chunk boundary: first line ends exactly at cap, second remains.
    await writeFile(
      join(root, 'over-boundary.jsonl'),
      `${makeLine(0, capBytes - 1)}\n${makeLine(1, 256)}\n`,
      'utf8',
    );
    const overBoundary = readAntigravityTranscriptSession(join(root, 'over-boundary.jsonl'), {
      sessionId: 'over-boundary',
      maxBytes: capBytes,
    });
    assert(overBoundary);
    assert.equal(overBoundary.truncated, true);
    assert.equal(overBoundary.entries.length, 1);
    assert.equal(overBoundary.entries[0]?.stepIndex, 0);
    assert.equal(overBoundary.warnings.length, 1);
    assert.match(overBoundary.warnings[0] ?? '', /exceeded 1 MiB cap/);
    const reconstructed = reconstructAntigravitySession(overBoundary, 'antigravity_trunc');
    assert.equal(reconstructed.truncated, true);
    assert.deepEqual(reconstructed.warnings, overBoundary.warnings);

    // Partial trailing line crossing the cap is dropped without a malformed-line warning.
    await writeFile(
      join(root, 'partial-line.jsonl'),
      `${makeLine(0, 256)}\n${makeLine(1, capBytes)}\n`,
      'utf8',
    );
    const partial = readAntigravityTranscriptSession(join(root, 'partial-line.jsonl'), {
      sessionId: 'partial-line',
      maxBytes: capBytes,
    });
    assert(partial);
    assert.equal(partial.truncated, true);
    assert.equal(partial.entries.length, 1);
    assert.equal(partial.entries[0]?.stepIndex, 0);
    assert.equal(partial.warnings.length, 1);
    assert.match(partial.warnings[0] ?? '', /exceeded 1 MiB cap/);

    // Single line exceeding cap with no newline: partial JSON is not parsed, truncation warning survives.
    await writeFile(join(root, 'single-line.jsonl'), makeLine(0, capBytes + 10), 'utf8');
    const singleLine = readAntigravityTranscriptSession(join(root, 'single-line.jsonl'), {
      sessionId: '[REDACTED]',
      maxBytes: capBytes,
    });
    assert(singleLine);
    assert.equal(singleLine.truncated, true);
    assert.equal(singleLine.entries.length, 0);
    assert.equal(singleLine.warnings.length, 1);
    assert.match(singleLine.warnings[0] ?? '', /exceeded 1 MiB cap/);
    const singleReconstructed = reconstructAntigravitySession(singleLine, 'antigravity_trunc');
    assert.equal(singleReconstructed.truncated, true);
    assert.deepEqual(singleReconstructed.warnings, singleLine.warnings);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity multi-surface discovery, transcript parsing, compaction, subagents, and hook sync work end-to-end', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loom-antigravity-sync-'));
  const cliBrain = join(root, 'antigravity-cli', 'brain');
  const appBrain = join(root, 'antigravity', 'brain');
  const dataDir = join(root, 'loom-data');
  const workspaceDir = join(root, 'my-workspace');

  try {
    // 1. Parent session in CLI brain with USER_INPUT, PLANNER_RESPONSE (thinking + tool_calls + cache),
    //    GENERIC tool result, CHECKPOINT compaction, post-compaction turn, and subagent metadata.
    const parentId = 'ag-parent-1111';
    const childId = 'ag-child-2222';
    const parentLogs = join(cliBrain, parentId, '.system_generated', 'logs');
    const parentSubagents = join(cliBrain, parentId, '.system_generated', 'subagents');
    await mkdir(parentLogs, { recursive: true });
    await mkdir(parentSubagents, { recursive: true });

    await writeFile(
      join(parentSubagents, `${childId}.json`),
      JSON.stringify({
        conversationId: childId,
        subagentDescriptor: { typeName: 'research', role: 'Codebase Researcher' },
        state: 'SUBAGENT_STATE_DONE',
        spawnStepIndex: 3,
        workspaceUris: [pathToFileURL(workspaceDir).href],
      }),
      'utf8',
    );

    const parentLines = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-28T01:00:00Z',
        content:
          '<USER_REQUEST>\nInspect repository layout\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T01:00:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 4000,
        cache_read_tokens: 12000,
        output_tokens: 180,
        thinking: 'Checking package.json first.',
        tool_calls: [{ name: 'read_file', args: { Path: '/repo/package.json' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        created_at: '2026-12-28T01:00:03Z',
        content: '{"name":"context-loom"}',
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: '2026-12-28T01:00:10Z',
        input_tokens: 500,
        cache_read_tokens: 15000,
        output_tokens: 250,
        content: '# Resuming from a compaction\nInspected package.json.',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T01:00:12Z',
        model: 'gemini-4-neon-high',
        input_tokens: 1000,
        cache_read_tokens: 8000,
        output_tokens: 90,
        content: 'Repository layout inspected cleanly.',
      },
    ];
    await writeFile(
      join(parentLogs, 'transcript_full.jsonl'),
      `${parentLines.map((l) => JSON.stringify(l)).join('\n')}\n`,
      'utf8',
    );

    // 2. Child subagent session using compact fallback transcript.jsonl.
    const childLogs = join(cliBrain, childId, '.system_generated', 'logs');
    await mkdir(childLogs, { recursive: true });
    await writeFile(
      join(childLogs, 'transcript.jsonl'),
      `${[
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-28T01:00:05Z',
          content: 'Audit Antigravity history format',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-28T01:00:07Z',
          model: 'gemini-4-helium-medium',
          input_tokens: 600,
          cache_read_tokens: 2400,
          output_tokens: 110,
          content: 'Audit done.',
        },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n')}\n`,
      'utf8',
    );

    // 3. Separate App 2.0 session discovered from antigravity/brain.
    const appSessionId = 'ag-app-3333';
    const appLogs = join(appBrain, appSessionId, '.system_generated', 'logs');
    await mkdir(appLogs, { recursive: true });
    await writeFile(
      join(appLogs, 'transcript_full.jsonl'),
      `${[
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-28T02:00:00Z',
          content: '<USER_REQUEST>\nSummarize build status\n</USER_REQUEST>',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-28T02:00:02Z',
          model: 'gemini-4-neon-high',
          input_tokens: 1200,
          cache_read_tokens: 4800,
          output_tokens: 80,
          content: 'Build is green.',
        },
      ]
        .map((l) => JSON.stringify(l))
        .join('\n')}\n`,
      'utf8',
    );

    // Verify discovery + direct reconstruction.
    const discovered = await discoverAntigravitySessionArtifacts([cliBrain, appBrain]);
    assert.equal(discovered.artifacts.length, 3);
    const parentArtifact = discovered.artifacts.find((a) => a.sessionId === parentId);
    const childArtifact = discovered.artifacts.find((a) => a.sessionId === childId);
    const appArtifact = discovered.artifacts.find((a) => a.sessionId === appSessionId);
    assert(parentArtifact && childArtifact && appArtifact);
    assert.equal(parentArtifact.surface, 'cli');
    assert.equal(appArtifact.surface, 'app');
    assert.equal(childArtifact.parentSession, parentId);
    assert.equal(childArtifact.subagentRole, 'Codebase Researcher');
    assert.equal(parentArtifact.workspacePath, workspaceDir);

    const parsedParent = readAntigravityTranscriptSession(parentArtifact.path, {
      sessionId: parentId,
      surface: 'cli',
      cwd: parentArtifact.workspacePath,
    });
    assert(parsedParent);
    const reconstructed = reconstructAntigravitySession(parsedParent, 'antigravity_test');
    assert.equal(reconstructed.firstUser, 'Inspect repository layout');
    assert.equal(reconstructed.replies, 3); // 2 PLANNER_RESPONSE + 1 CHECKPOINT
    assert.equal(reconstructed.inputTokens, 16000 + 15500 + 9000);
    assert.equal(reconstructed.cacheReadTokens, 12000 + 15000 + 8000);
    assert.equal(reconstructed.outputTokens, 180 + 250 + 90);
    // Post-compaction turn only carries the compaction summary as its context prefix!
    const lastTurn = reconstructed.turns[2];
    assert(lastTurn);
    const lastMessages = (lastTurn.request.messages ?? []) as Array<{
      role?: string;
      content?: string;
    }>;
    assert.equal(lastMessages.length, 1);
    assert.equal(lastMessages[0]?.role, 'system');
    assert.match(String(lastMessages[0]?.content ?? ''), /Resuming from a compaction/);

    // 4. End-to-end server sync + hook.mjs real-time notification + cwd enrichment.
    const storage = new AsyncStorage(join(dataDir, 'loom.sqlite'));
    const loom = createLoomServer({
      storage,
      dataDir,
      piRoots: [],
      dshRoots: [],
      hermesRoots: [],
      opencodeRoots: [],
      codexRoots: [],
      openclawRoots: [],
      antigravityRoots: [cliBrain, appBrain],
    });

    try {
      await storage.waitUntilReady();
      const loomBase = await listen(loom);

      // Run the real extensions/antigravity/hook.mjs script against the live server for appSessionId.
      const hookPath = join(projectRoot, 'extensions', 'antigravity', 'hook.mjs');
      const hookWorkspace = join(root, 'app-hook-workspace');
      const hookPayload = JSON.stringify({
        conversationId: appSessionId,
        cwd: hookWorkspace,
        workspacePaths: [hookWorkspace],
        transcriptPath: appArtifact.path,
        modelName: 'gemini-4-neon-high',
        hookEventName: 'PostInvocation',
      });
      const hookResult = await new Promise<{ stdout: string; code: number }>((resolvePromise) => {
        const child = execFile(
          process.execPath,
          [hookPath],
          { env: { ...process.env, LOOM_URL: loomBase }, timeout: 10_000 },
          (error, stdout) => {
            resolvePromise({
              stdout: String(stdout ?? ''),
              code: error && typeof error.code === 'number' ? error.code : 0,
            });
          },
        );
        child.stdin?.end(hookPayload);
      });
      assert.equal(hookResult.code, 0);
      assert.equal(hookResult.stdout.trim(), '{}');

      // Non-loopback LOOM_URL is silently ignored (strict fail-open, outputs {}).
      const nonLoopbackResult = await new Promise<{ stdout: string; code: number }>(
        (resolvePromise) => {
          const child = execFile(
            process.execPath,
            [hookPath],
            { env: { ...process.env, LOOM_URL: 'https://evil.example' }, timeout: 10_000 },
            (error, stdout) => {
              resolvePromise({
                stdout: String(stdout ?? ''),
                code: error && typeof error.code === 'number' ? error.code : 0,
              });
            },
          );
          child.stdin?.end(hookPayload);
        },
      );
      assert.equal(nonLoopbackResult.code, 0);
      assert.equal(nonLoopbackResult.stdout.trim(), '{}');

      // Trigger full antigravity sync and wait for all 3 sessions to land in Home.
      const syncRes = await fetch(`${loomBase}/api/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'antigravity', force: true }),
      });
      assert.equal(syncRes.status, 200);

      const rows = await waitFor(async () => {
        const res = await fetch(`${loomBase}/api/home/sessions?format=summary&agent=antigravity`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          rows: Array<{
            sessionId: string;
            client?: string;
            cwd?: string | null;
            origin?: string | null;
            parentSession?: string | null;
          }>;
        };
        return body.rows.length === 3 ? body.rows : undefined;
      }, 'all 3 Antigravity sessions in Home');

      const appRow = rows.find((r) => r.sessionId === appSessionId);
      assert.equal(appRow?.cwd, hookWorkspace);
      const childRow = rows.find((r) => r.sessionId === childId);
      assert.equal(childRow?.origin, 'subagent');
      assert.equal(childRow?.parentSession, parentId);
    } finally {
      await close(loom);
      await storage.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('extensions/antigravity manifest and hooks.json meet Antigravity native plugin structure', async () => {
  const pluginDir = join(projectRoot, 'extensions', 'antigravity');
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      '-e',
      `const fs = require('node:fs');
       const dir = process.argv[1];
       const plugin = JSON.parse(fs.readFileSync(dir + '/plugin.json', 'utf8'));
       const hooks = JSON.parse(fs.readFileSync(dir + '/hooks.json', 'utf8'));
       if (plugin.name !== 'context-loom') throw new Error('bad plugin name');
       if (!plugin.version || !plugin.displayName || !plugin.description) {
         throw new Error('missing Marketplace plugin.json metadata');
       }
       if (plugin.logo !== 'assets/logo.svg' || !fs.existsSync(dir + '/assets/logo.svg')) {
         throw new Error('missing plugin logo asset');
       }
       const syncHook = hooks['context-loom-sync'];
       if (!syncHook || !Array.isArray(syncHook.SessionStart) || !Array.isArray(syncHook.PostInvocation) || !Array.isArray(syncHook.Stop)) {
         throw new Error('missing expected Antigravity hooks');
       }
       console.log('AG_PLUGIN_MANIFEST_OK');`,
      pluginDir,
    ],
    { timeout: 5000 },
  );
  assert.match(stdout, /AG_PLUGIN_MANIFEST_OK/);
});

test('Antigravity Trash defers native `agy conversations clean --yes` until permanent purge, handles idempotent not-found, and protects App sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loom-antigravity-trash-'));
  const cliBrain = join(root, 'antigravity-cli', 'brain');
  const appBrain = join(root, 'antigravity', 'brain');
  const dataDir = join(root, 'loom-data');

  const cliCalls: Array<{ args: readonly string[]; brainRoot: string; surface: string }> = [];
  let nextCliResult: { exitCode: number; stdout: string; stderr: string } = {
    exitCode: 0,
    stdout: 'Removed 1 conversation\n',
    stderr: '',
  };

  try {
    const cliSessionId = 'ag-cli-trash-1';
    const cliSessionId2 = 'ag-cli-trash-2';
    const appSessionId = 'ag-app-trash-3';

    for (const [brain, id] of [
      [cliBrain, cliSessionId],
      [cliBrain, cliSessionId2],
      [appBrain, appSessionId],
    ] as const) {
      const logs = join(brain, id, '.system_generated', 'logs');
      await mkdir(logs, { recursive: true });
      await writeFile(
        join(logs, 'transcript_full.jsonl'),
        `${[
          {
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-28T03:00:00Z',
            content: `<USER_REQUEST>\nSession ${id}\n</USER_REQUEST>`,
          },
          {
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-28T03:00:02Z',
            model: 'gemini-4-neon-high',
            input_tokens: 100,
            cache_read_tokens: 0,
            output_tokens: 20,
            content: 'Done.',
          },
        ]
          .map((l) => JSON.stringify(l))
          .join('\n')}\n`,
        'utf8',
      );
    }

    const storage = new AsyncStorage(join(dataDir, 'loom.sqlite'));
    const loom = createLoomServer({
      storage,
      dataDir,
      piRoots: [],
      dshRoots: [],
      hermesRoots: [],
      opencodeRoots: [],
      codexRoots: [],
      openclawRoots: [],
      antigravityRoots: [cliBrain, appBrain],
      antigravityCliRunner: async (args, opts) => {
        cliCalls.push({ args: [...args], brainRoot: opts.brainRoot, surface: opts.surface });
        return nextCliResult;
      },
    });

    try {
      await storage.waitUntilReady();
      const loomBase = await listen(loom);

      const syncRes = await fetch(`${loomBase}/api/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'antigravity', force: true }),
      });
      assert.equal(syncRes.status, 200);

      const rows = await waitFor(async () => {
        const res = await fetch(`${loomBase}/api/home/sessions?format=summary&agent=antigravity`);
        const body = (await res.json()) as {
          selectableAntigravityTotal?: number;
          rows: Array<{ key: string; sessionId: string; sourceId: string | null }>;
        };
        return body.rows.length === 3 ? body : undefined;
      }, 'all 3 Antigravity trash test sessions');
      assert.equal(rows.selectableAntigravityTotal, 3);

      const cliRow1 = rows.rows.find((r) => r.sessionId === cliSessionId);
      const cliRow2 = rows.rows.find((r) => r.sessionId === cliSessionId2);
      const appRow = rows.rows.find((r) => r.sessionId === appSessionId);
      assert(cliRow1 && cliRow2 && appRow);

      // 1. Soft-delete CLI session 1 with archiveLocalFiles: true -> schedules deferred delete without calling agy.
      const trashRes = await fetch(`${loomBase}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: cliRow1.sessionId, sourceId: cliRow1.sourceId }],
          archiveLocalFiles: true,
        }),
      });
      assert.equal(trashRes.status, 200);
      assert.equal(cliCalls.length, 0);

      // 2. Restore from Trash -> no CLI deletion called.
      const restoreRes = await fetch(`${loomBase}/api/home/sessions/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: cliRow1.sessionId, sourceId: cliRow1.sourceId }),
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(cliCalls.length, 0);

      // 3. Re-trash and permanently purge CLI session 1 -> invokes `agy conversations clean --yes <id>`.
      const reTrashRes = await fetch(`${loomBase}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: cliRow1.sessionId, sourceId: cliRow1.sourceId }],
          archiveLocalFiles: true,
        }),
      });
      assert.equal(reTrashRes.status, 200);

      const purgeRes = await fetch(`${loomBase}/api/home/sessions/purge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: cliRow1.sessionId, sourceId: cliRow1.sourceId }],
        }),
      });
      assert.equal(purgeRes.status, 200);
      assert.equal(cliCalls.length, 1);
      assert.deepEqual(cliCalls[0]?.args, ['conversations', 'clean', '--yes', cliSessionId]);
      assert.equal(cliCalls[0]?.surface, 'cli');

      // 4. Failure on purge keeps CLI session 2 in Trash (409), while "not found" succeeds idempotently.
      await fetch(`${loomBase}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: cliRow2.sessionId, sourceId: cliRow2.sourceId }],
          archiveLocalFiles: true,
        }),
      });

      nextCliResult = { exitCode: 1, stdout: '', stderr: 'permission denied' };
      const failedPurgeRes = await fetch(`${loomBase}/api/home/sessions/purge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: cliRow2.sessionId, sourceId: cliRow2.sourceId }],
        }),
      });
      assert.equal(failedPurgeRes.status, 409);
      const failedPurgeBody = (await failedPurgeRes.json()) as {
        agentPurgeErrors?: Array<{ error?: string }>;
      };
      assert.match(failedPurgeBody.agentPurgeErrors?.[0]?.error ?? '', /permission denied/);

      nextCliResult = {
        exitCode: 1,
        stdout: '',
        stderr: `Error: conversation "${cliSessionId2}" not found\n`,
      };
      const idempotentPurgeRes = await fetch(`${loomBase}/api/home/sessions/purge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: cliRow2.sessionId, sourceId: cliRow2.sourceId }],
        }),
      });
      assert.equal(idempotentPurgeRes.status, 200);

      // 5. Attempting local deletion on an App 2.0 session refuses cleanly instead of claiming deletion.
      const appTrashRes = await fetch(`${loomBase}/api/home/sessions/delete`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessions: [{ sessionId: appRow.sessionId, sourceId: appRow.sourceId }],
          archiveLocalFiles: true,
        }),
      });
      const appTrashBody = (await appTrashRes.json()) as {
        agentFileErrors?: Array<{ error?: string }>;
      };
      assert.match(
        appTrashBody.agentFileErrors?.[0]?.error ?? '',
        /only supports Antigravity CLI sessions/i,
      );
    } finally {
      await close(loom);
      await storage.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity appData-parent roots align with nested brain for discovery, missing marking, and archive resolution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loom-antigravity-nested-root-'));
  const appDataDir = join(root, 'antigravity-cli');
  const brainDir = join(appDataDir, 'brain');
  const missingRoot = join(root, 'missing-brain');
  const dataDir = join(root, 'loom-data');
  const sessionId = 'ag-nested-session-1';
  const sessionDir = join(brainDir, sessionId);
  const logsDir = join(sessionDir, '.system_generated', 'logs');
  await mkdir(appDataDir, { recursive: true });

  const adapter = createAntigravityHistoryAdapter({ roots: [appDataDir, missingRoot] });
  // Before the nested brain exists, the parent root and missing root are kept untouched.
  assert.deepEqual(adapter.roots, [appDataDir, missingRoot]);

  const storage = new AsyncStorage(join(root, 'loom.sqlite'));
  const manager = new AgentSyncManager(storage, { adapters: [adapter], intervalMs: 0 });

  try {
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, 'transcript_full.jsonl'),
      `${[
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-28T01:00:00Z',
          content: 'Nested brain missing regression',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-28T01:00:02Z',
          model: 'gemini-4-neon-high',
          input_tokens: 100,
          output_tokens: 20,
          content: 'Done.',
        },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n')}\n`,
      'utf8',
    );
    // Once the nested brain exists, adapter roots are normalized to match discovery.
    assert.deepEqual(adapter.roots, [brainDir, missingRoot]);

    await storage.waitUntilReady();
    await storage.upsertAgentSource({
      id: 'missing-root-source',
      agent: 'antigravity',
      sessionId: 'ag-nested-seed-1',
      path: join(missingRoot, 'seed-transcript.jsonl'),
      dir: missingRoot,
      root: missingRoot,
      backend: 'jsonl',
      artifactKind: 'file',
      identity: 'test:missing-root',
      size: 1,
      mtimeMs: 1,
      cwd: null,
      sessionName: null,
      firstUser: null,
      origin: null,
      parentSession: null,
      lastModel: null,
      lastProvider: null,
      updatedAt: new Date(0).toISOString(),
      replies: 0,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      totalTokens: null,
      truncated: false,
      warnings: [],
    });

    await manager.scanAgent('antigravity');
    let sources = await storage.listAgentSources({ agent: 'antigravity', includeCleaned: true });
    const synced = sources.find((source) => source.sessionId === sessionId);
    assert.ok(synced);
    assert.equal(synced.status, 'available');
    const resolvedBrainDir = await realpath(brainDir);
    assert.equal(synced.root, resolvedBrainDir);

    const archived = await adapter.archiveLocal?.({
      dataDir,
      resolvedRoot: resolvedBrainDir,
      targetPath: join(logsDir, 'transcript_full.jsonl'),
      artifactKind: 'file',
      sessionId,
    });
    assert.equal(archived?.kind, 'deferred');

    await rm(sessionDir, { recursive: true, force: true });
    await manager.scanAgent('antigravity');
    sources = await storage.listAgentSources({ agent: 'antigravity', includeCleaned: true });
    assert.equal(sources.find((source) => source.id === synced.id)?.status, 'missing');
    assert.equal(
      sources.find((source) => source.id === 'missing-root-source')?.status,
      'available',
    );
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});
