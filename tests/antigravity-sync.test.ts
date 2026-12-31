import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createAntigravityHistoryAdapter } from '../src/adapters/antigravity-adapter.ts';
import type { AgentHistoryAdapter } from '../src/agent-history.ts';
import { AgentSyncManager } from '../src/agent-sync.ts';
import {
  type AntigravityTranscriptEntry,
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

function antigravityEntry(
  stepIndex: number,
  type: string,
  content: string | null,
  overrides: Partial<AntigravityTranscriptEntry> = {},
): AntigravityTranscriptEntry {
  return {
    stepIndex,
    type,
    source: type === 'PLANNER_RESPONSE' ? 'MODEL' : type === 'CHECKPOINT' ? 'SYSTEM' : 'USER',
    status: 'DONE',
    createdAtMs: 1_750_000_000_000 + stepIndex * 1_000,
    model: type === 'PLANNER_RESPONSE' ? 'gemini-4-neon-high' : null,
    content,
    thinking: null,
    toolCalls: [],
    mediaCount: 0,
    inputTokens: null,
    cacheReadTokens: null,
    outputTokens: null,
    exitCode: null,
    error: null,
    errorCode: null,
    ...overrides,
  };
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
    // Post-compaction turn carries the compaction summary as a user turn so replies group into
    // Round 1 instead of rendering ungrouped before Round 1.
    const lastTurn = reconstructed.turns[2];
    assert(lastTurn);
    const lastMessages = (lastTurn.request.messages ?? []) as Array<{
      role?: string;
      content?: string;
    }>;
    assert.equal(lastMessages.length, 1);
    assert.equal(lastMessages[0]?.role, 'user');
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
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-trash-')));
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

test('Antigravity cwd metadata updates do not revive trashed sessions and purge still guards transcript changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loom-antigravity-cwd-'));
  const cliBrain = join(root, 'antigravity-cli', 'brain');
  const dataDir = join(root, 'loom-data');
  const dbPath = join(dataDir, 'loom.sqlite');
  const sessionId = 'ag-cwd-session-1';
  const sessionId2 = 'ag-cwd-session-2';
  const sessionId3 = 'ag-cwd-session-3';
  const legacySessionId = 'ag-cwd-legacy-session';
  const legacyChangeId = 'ag-cwd-legacy-change';
  const activeLegacyId = 'ag-cwd-active-legacy';
  const logsDir = (id: string) => join(cliBrain, id, '.system_generated', 'logs');
  const transcriptPath = (id: string) => join(logsDir(id), 'transcript_full.jsonl');
  const transcriptLines = (id: string) =>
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
      .map((line) => JSON.stringify(line))
      .join('\n')}\n`;
  await mkdir(logsDir(sessionId), { recursive: true });
  await mkdir(logsDir(sessionId2), { recursive: true });
  await mkdir(logsDir(sessionId3), { recursive: true });
  await writeFile(transcriptPath(sessionId), transcriptLines(sessionId), 'utf8');
  await writeFile(transcriptPath(sessionId2), transcriptLines(sessionId2), 'utf8');
  await writeFile(transcriptPath(sessionId3), transcriptLines(sessionId3), 'utf8');
  for (const id of [legacySessionId, legacyChangeId, activeLegacyId]) {
    await mkdir(logsDir(id), { recursive: true });
    await writeFile(transcriptPath(id), transcriptLines(id), 'utf8');
  }

  const cliCalls: Array<{ args: readonly string[]; brainRoot: string; surface: string }> = [];
  const storage = new AsyncStorage(dbPath);
  const loom = createLoomServer({
    storage,
    dataDir,
    piRoots: [],
    dshRoots: [],
    hermesRoots: [],
    opencodeRoots: [],
    codexRoots: [],
    openclawRoots: [],
    antigravityRoots: [cliBrain],
    antigravityCliRunner: async (args, opts) => {
      cliCalls.push({ args: [...args], brainRoot: opts.brainRoot, surface: opts.surface });
      return { exitCode: 0, stdout: 'Removed 1 conversation\n', stderr: '' };
    },
  });

  const readState = (id: string) => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const source = db
        .prepare(
          'SELECT status, cwd, identity, size, mtime_ms FROM agent_sources WHERE agent = ? AND ? = session_id',
        )
        .get('antigravity', id) as
        | {
            status?: string;
            cwd?: string | null;
            identity?: string;
            size?: number;
            mtime_ms?: number;
          }
        | undefined;
      const fence = db
        .prepare(
          'SELECT cleaned_identity, cleaned_size, cleaned_mtime_ms FROM agent_cleaned_sessions WHERE agent = ? AND ? = session_id',
        )
        .get('antigravity', id) as
        | {
            cleaned_identity?: string;
            cleaned_size?: number;
            cleaned_mtime_ms?: number;
          }
        | undefined;
      const records = Number(
        (
          db.prepare('SELECT COUNT(*) AS n FROM records WHERE ? = session_id').get(id) as
            | { n?: number }
            | undefined
        )?.n ?? 0,
      );
      const trash = Number(
        (
          db.prepare('SELECT COUNT(*) AS n FROM session_trash WHERE ? = session_id').get(id) as
            | { n?: number }
            | undefined
        )?.n ?? 0,
      );
      return { source, fence, records, trash };
    } finally {
      db.close();
    }
  };
  const legacyIdentityFor = (canonical: string, cwd: string) =>
    `${canonical}:cwd=${createHash('sha256').update(cwd).digest('hex').slice(0, 8)}`;
  const setSourceIdentity = (id: string, identity: string, cwd: string) => {
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA busy_timeout = 5000');
      writer
        .prepare(
          'UPDATE agent_sources SET identity = ?, cwd = ? WHERE agent = ? AND ? = session_id',
        )
        .run(identity, cwd, 'antigravity', id);
    } finally {
      writer.close();
    }
  };

  try {
    await storage.waitUntilReady();
    const loomBase = await listen(loom);
    const sync = async () => {
      const res = await fetch(`${loomBase}/api/sync`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'antigravity', force: true }),
      });
      assert.equal(res.status, 200);
    };
    const hook = async (id: string, cwd: string) => {
      const res = await fetch(`${loomBase}/api/agents/antigravity/hook`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          conversationId: id,
          cwd,
          workspacePaths: [cwd],
          transcriptPath: transcriptPath(id),
          modelName: 'gemini-4-neon-high',
          hookEventName: 'Stop',
        }),
      });
      assert.equal(res.status, 202);
    };
    const homeRows = async (query = '') => {
      const res = await fetch(
        `${loomBase}/api/home/sessions?format=summary&agent=antigravity${query}`,
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        rows: Array<{ sessionId: string; sourceId: string | null; cwd?: string | null }>;
      };
      return body.rows;
    };
    const homeRow = async (id: string, query = '') =>
      (await homeRows(query)).find((row) => row.sessionId === id);
    const trashRow = (id: string) => homeRow(id, '&view=trash');

    await sync();
    const row1 = await waitFor(async () => {
      const row = await homeRow(sessionId);
      return row && readState(sessionId).source ? row : undefined;
    }, 'initial Antigravity session 1');
    const row2 = await waitFor(async () => {
      const row = await homeRow(sessionId2);
      return row && readState(sessionId2).source ? row : undefined;
    }, 'initial Antigravity session 2');

    const initial = readState(sessionId);
    assert.equal(initial.source?.status, 'available');
    const initialIdentity = initial.source?.identity;
    const initialRecords = initial.records;

    // Active available sessions pick up cwd-only hook metadata without re-importing records.
    const cwdA = join(root, 'workspace-a');
    const cwdB = join(root, 'workspace-b');
    await hook(sessionId, cwdA);
    await sync();
    await waitFor(async () => {
      const state = readState(sessionId);
      const row = await homeRow(sessionId);
      return state.source?.cwd === cwdA && row?.cwd === cwdA ? true : undefined;
    }, 'active cwd metadata update');
    const activeUpdated = readState(sessionId);
    assert.equal(activeUpdated.source?.status, 'available');
    assert.equal(activeUpdated.source?.identity, initialIdentity);
    assert.equal(activeUpdated.records, initialRecords);
    assert.equal((await homeRow(sessionId))?.cwd, cwdA);

    // Deferred delete with archiveLocalFiles writes the cleaned fence.
    const deleteRes = await fetch(`${loomBase}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId, sourceId: row1.sourceId }],
        archiveLocalFiles: true,
      }),
    });
    assert.equal(deleteRes.status, 200);
    assert.equal(cliCalls.length, 0);
    const cleaned = readState(sessionId);
    assert.equal(cleaned.source?.status, 'cleaned');
    assert(cleaned.fence);
    assert.equal(cleaned.trash, 1);
    assert.equal(await homeRow(sessionId), undefined);
    assert(await trashRow(sessionId));
    const fenceSnapshot = cleaned.fence;

    // A cwd-only hook must not clear the fence or revive the deleted session.
    await hook(sessionId, cwdB);
    await sync();
    await waitFor(async () => {
      const state = readState(sessionId);
      return state.source?.cwd === cwdB ? true : undefined;
    }, 'cleaned cwd metadata update');
    const afterCwd = readState(sessionId);
    assert.equal(afterCwd.source?.status, 'cleaned');
    assert.equal(afterCwd.source?.identity, initialIdentity);
    assert.deepEqual(afterCwd.fence, fenceSnapshot);
    assert.equal(afterCwd.records, initialRecords);
    assert.equal(afterCwd.trash, 1);
    assert.equal(await homeRow(sessionId), undefined);
    assert(await trashRow(sessionId));

    // Manual purge proceeds normally for the unchanged fenced session.
    const purgeRes = await fetch(`${loomBase}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId, sourceId: row1.sourceId }] }),
    });
    assert.equal(purgeRes.status, 200);
    assert.equal(cliCalls.length, 1);
    assert.deepEqual(cliCalls[0]?.args, ['conversations', 'clean', '--yes', sessionId]);
    assert.equal(cliCalls[0]?.surface, 'cli');
    const purged = readState(sessionId);
    assert.equal(purged.records, 0);
    assert.equal(purged.trash, 0);
    assert(!purged.source || purged.source.status === 'cleaned');

    // A real transcript change beyond the fence blocks purge until sync accepts the new content.
    const deleteRes2 = await fetch(`${loomBase}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: sessionId2, sourceId: row2.sourceId }],
        archiveLocalFiles: true,
      }),
    });
    assert.equal(deleteRes2.status, 200);
    assert.equal(cliCalls.length, 1);
    const beforeChange = readState(sessionId2);
    assert.equal(beforeChange.source?.status, 'cleaned');
    assert(beforeChange.fence);
    const appended = [
      {
        step_index: 2,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-28T03:01:00Z',
        content: '<USER_REQUEST>\nSecond turn\n</USER_REQUEST>',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-28T03:01:02Z',
        model: 'gemini-4-neon-high',
        input_tokens: 120,
        cache_read_tokens: 0,
        output_tokens: 25,
        content: 'Second done.',
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');
    await appendFile(transcriptPath(sessionId2), `${appended}\n`, 'utf8');
    const transcriptBeforePurge = await readFile(transcriptPath(sessionId2), 'utf8');

    const blockedPurgeRes = await fetch(`${loomBase}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessions: [{ sessionId: sessionId2, sourceId: row2.sourceId }] }),
    });
    assert.equal(blockedPurgeRes.status, 409);
    const blockedBody = (await blockedPurgeRes.json()) as {
      agentPurgeErrors?: Array<{ error?: string }>;
    };
    assert((blockedBody.agentPurgeErrors?.length ?? 0) > 0);
    assert.equal(cliCalls.length, 1);
    const afterBlocked = readState(sessionId2);
    assert.equal(afterBlocked.trash, 1);
    assert.equal(afterBlocked.records, beforeChange.records);
    assert.equal(await readFile(transcriptPath(sessionId2), 'utf8'), transcriptBeforePurge);

    await sync();
    await waitFor(async () => {
      const state = readState(sessionId2);
      return state.source?.status === 'available' ? true : undefined;
    }, 'sync accepts changed Antigravity transcript');
    const synced = readState(sessionId2);
    assert.equal(synced.fence, undefined);
    assert.equal(synced.source?.status, 'available');
    assert.notEqual(synced.source?.identity, beforeChange.fence?.cleaned_identity);
    assert(synced.records > beforeChange.records);

    // Expiry cleanup uses the same deferred guard and still purges a matching fence.
    const row3 = await waitFor(async () => {
      const row = await homeRow(sessionId3);
      return row && readState(sessionId3).source ? row : undefined;
    }, 'initial Antigravity session 3');
    const deleteRes3 = await fetch(`${loomBase}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: sessionId3, sourceId: row3.sourceId }],
        archiveLocalFiles: true,
      }),
    });
    assert.equal(deleteRes3.status, 200);
    assert.equal(cliCalls.length, 1);
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA busy_timeout = 5000');
      const expired = writer
        .prepare('UPDATE session_trash SET expires_at = ? WHERE ? = session_id')
        .run('2020-01-01T00:00:00.000Z', sessionId3);
      assert.equal(Number(expired.changes), 1);
    } finally {
      writer.close();
    }
    await waitFor(async () => {
      loom.startTrashCleanup();
      const rows = await homeRows('&view=trash');
      return rows.some((row) => row.sessionId === sessionId3) ? undefined : true;
    }, 'expired Antigravity trash cleanup');
    assert.equal(cliCalls.length, 2);
    assert.deepEqual(cliCalls[1]?.args, ['conversations', 'clean', '--yes', sessionId3]);
    const purged3 = readState(sessionId3);
    assert.equal(purged3.records, 0);
    assert.equal(purged3.trash, 0);

    // Legacy cwd-hash identities remain compatible: cleaned/fence is not revived and purge proceeds.
    const legacyCwdOld = join(root, 'workspace-legacy-old');
    const legacyCwdNew = join(root, 'workspace-legacy-new');
    const legacyRow = await waitFor(async () => {
      const row = await homeRow(legacySessionId);
      return row && readState(legacySessionId).source ? row : undefined;
    }, 'initial legacy Antigravity session');
    const legacyCanonical = readState(legacySessionId).source?.identity;
    assert(legacyCanonical);
    const legacyStored = legacyIdentityFor(legacyCanonical, legacyCwdOld);
    setSourceIdentity(legacySessionId, legacyStored, legacyCwdOld);
    const deleteLegacyRes = await fetch(`${loomBase}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: legacySessionId, sourceId: legacyRow.sourceId }],
        archiveLocalFiles: true,
      }),
    });
    assert.equal(deleteLegacyRes.status, 200);
    const cleanedLegacy = readState(legacySessionId);
    assert.equal(cleanedLegacy.source?.status, 'cleaned');
    assert.equal(cleanedLegacy.fence?.cleaned_identity, legacyStored);
    assert.equal(cleanedLegacy.trash, 1);
    assert.equal(await homeRow(legacySessionId), undefined);
    assert(await trashRow(legacySessionId));
    const legacyFenceSnapshot = cleanedLegacy.fence;
    const cliBeforeLegacy = cliCalls.length;
    await hook(legacySessionId, legacyCwdNew);
    await sync();
    await waitFor(async () => {
      const state = readState(legacySessionId);
      return state.source?.cwd === legacyCwdNew ? true : undefined;
    }, 'legacy cleaned cwd metadata update');
    const afterLegacyCwd = readState(legacySessionId);
    assert.equal(afterLegacyCwd.source?.status, 'cleaned');
    assert.equal(afterLegacyCwd.source?.identity, legacyStored);
    assert.deepEqual(afterLegacyCwd.fence, legacyFenceSnapshot);
    assert.equal(afterLegacyCwd.trash, 1);
    assert.equal(await homeRow(legacySessionId), undefined);
    const purgeLegacyRes = await fetch(`${loomBase}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: legacySessionId, sourceId: legacyRow.sourceId }],
      }),
    });
    assert.equal(purgeLegacyRes.status, 200);
    assert.equal(cliCalls.length, cliBeforeLegacy + 1);
    assert.deepEqual(cliCalls.at(-1)?.args, ['conversations', 'clean', '--yes', legacySessionId]);
    const purgedLegacy = readState(legacySessionId);
    assert.equal(purgedLegacy.records, 0);
    assert.equal(purgedLegacy.trash, 0);
    assert(!purgedLegacy.source || purgedLegacy.source.status === 'cleaned');

    // Legacy fence still blocks real transcript changes until sync accepts the new content.
    const changeRow = await waitFor(async () => {
      const row = await homeRow(legacyChangeId);
      return row && readState(legacyChangeId).source ? row : undefined;
    }, 'initial legacy change Antigravity session');
    const changeCanonical = readState(legacyChangeId).source?.identity;
    assert(changeCanonical);
    const changeLegacy = legacyIdentityFor(changeCanonical, legacyCwdOld);
    setSourceIdentity(legacyChangeId, changeLegacy, legacyCwdOld);
    const deleteChangeRes = await fetch(`${loomBase}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: legacyChangeId, sourceId: changeRow.sourceId }],
        archiveLocalFiles: true,
      }),
    });
    assert.equal(deleteChangeRes.status, 200);
    const beforeLegacyChange = readState(legacyChangeId);
    assert.equal(beforeLegacyChange.source?.status, 'cleaned');
    assert.equal(beforeLegacyChange.fence?.cleaned_identity, changeLegacy);
    const cliBeforeChange = cliCalls.length;
    await appendFile(transcriptPath(legacyChangeId), `${appended}\n`, 'utf8');
    const legacyTranscriptBeforePurge = await readFile(transcriptPath(legacyChangeId), 'utf8');
    const blockedLegacyPurge = await fetch(`${loomBase}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: legacyChangeId, sourceId: changeRow.sourceId }],
      }),
    });
    assert.equal(blockedLegacyPurge.status, 409);
    assert.equal(cliCalls.length, cliBeforeChange);
    const afterBlockedLegacy = readState(legacyChangeId);
    assert.equal(afterBlockedLegacy.trash, 1);
    assert.equal(afterBlockedLegacy.records, beforeLegacyChange.records);
    assert.equal(
      await readFile(transcriptPath(legacyChangeId), 'utf8'),
      legacyTranscriptBeforePurge,
    );
    await sync();
    await waitFor(async () => {
      const state = readState(legacyChangeId);
      return state.source?.status === 'available' ? true : undefined;
    }, 'sync accepts legacy changed Antigravity transcript');
    const syncedLegacy = readState(legacyChangeId);
    assert.equal(syncedLegacy.fence, undefined);
    assert.equal(syncedLegacy.source?.status, 'available');
    assert.notEqual(syncedLegacy.source?.identity, changeLegacy);
    assert(syncedLegacy.records > beforeLegacyChange.records);
    const purgeAfterSyncRes = await fetch(`${loomBase}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ sessionId: legacyChangeId, sourceId: changeRow.sourceId }],
      }),
    });
    assert.equal(purgeAfterSyncRes.status, 200);
    assert.equal(cliCalls.length, cliBeforeChange);
    assert.equal(
      await readFile(transcriptPath(legacyChangeId), 'utf8'),
      legacyTranscriptBeforePurge,
    );
    const afterSyncPurge = readState(legacyChangeId);
    assert.equal(afterSyncPurge.source?.status, 'available');
    assert(afterSyncPurge.records > beforeLegacyChange.records);
    assert.equal(afterSyncPurge.trash, 0);

    // Active available legacy identity is upgraded to canonical without duplicating records.
    const activeLegacyRow = await waitFor(async () => {
      const row = await homeRow(activeLegacyId);
      return row && readState(activeLegacyId).source ? row : undefined;
    }, 'initial active legacy Antigravity session');
    const activeLegacyInitial = readState(activeLegacyId);
    const activeCanonical = activeLegacyInitial.source?.identity;
    assert(activeCanonical);
    setSourceIdentity(
      activeLegacyId,
      legacyIdentityFor(activeCanonical, legacyCwdOld),
      legacyCwdOld,
    );
    await hook(activeLegacyId, legacyCwdNew);
    await sync();
    await waitFor(async () => {
      const state = readState(activeLegacyId);
      if (state.source?.identity !== activeCanonical || state.source?.cwd !== legacyCwdNew)
        return undefined;
      const row = await homeRow(activeLegacyId);
      return row?.cwd === legacyCwdNew ? true : undefined;
    }, 'active legacy Antigravity identity and home row update');
    const upgradedLegacy = readState(activeLegacyId);
    assert.equal(upgradedLegacy.source?.status, 'available');
    assert.equal(upgradedLegacy.source?.identity, activeCanonical);
    assert.equal(upgradedLegacy.records, activeLegacyInitial.records);
    assert.equal((await homeRow(activeLegacyId))?.cwd, legacyCwdNew);
    assert(activeLegacyRow);
  } finally {
    await close(loom);
    await storage.close();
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

test('cwd metadata updates and legacy identity matching stay Antigravity-only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'loom-cwd-isolation-'));
  const dbPath = join(root, 'loom.sqlite');
  const storage = new AsyncStorage(dbPath);
  const sessionId = 'codex-cwd-isolation-session';
  const sourceId = 'codex_cwd_isolation_source';
  const oldCwd = join(root, 'old-cwd');
  const newCwd = join(root, 'new-cwd');
  const identity = 'codex:test-identity';
  const size = 42;
  const mtimeMs = 1_700_000_000_000;
  const artifact = {
    agent: 'codex' as const,
    sourceId,
    backend: 'jsonl',
    artifactKind: 'file' as const,
    root,
    resolvedRoot: root,
    path: join(root, 'session.jsonl'),
    dir: root,
    sessionId,
    identity,
    size,
    mtimeMs,
    meta: { cwd: newCwd },
  };
  let parseCalls = 0;
  const adapter: AgentHistoryAdapter = {
    agent: 'codex',
    sourceTag: 'codex-history',
    roots: [root],
    async discover() {
      return { artifacts: [artifact], missingRoots: [] };
    },
    async parse() {
      parseCalls += 1;
      throw new Error('codex parse should not run for an unchanged artifact');
    },
  };
  const manager = new AgentSyncManager(storage, { adapters: [adapter], intervalMs: 0 });
  const input = {
    id: sourceId,
    agent: 'codex' as const,
    sessionId,
    path: join(root, 'session.jsonl'),
    dir: root,
    root,
    backend: 'jsonl',
    artifactKind: 'file' as const,
    identity,
    size,
    mtimeMs,
    cwd: oldCwd,
    sessionName: null,
    firstUser: null,
    origin: null,
    parentSession: null,
    lastModel: null,
    lastProvider: null,
    updatedAt: null,
    replies: 0,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    totalTokens: null,
    truncated: false,
    warnings: [],
  };

  try {
    await storage.waitUntilReady();
    await storage.upsertAgentSource(input);
    await manager.scanAgent('codex');
    assert.equal(parseCalls, 0);
    let sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    assert.equal(sources.find((source) => source.id === sourceId)?.cwd, oldCwd);

    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA busy_timeout = 5000');
      writer
        .prepare("UPDATE agent_sources SET status = 'cleaned', cwd = ? WHERE ? = id")
        .run(oldCwd, sourceId);
      writer
        .prepare(
          'INSERT INTO agent_cleaned_sessions(agent, session_id, cleaned_at, cleaned_identity, cleaned_size, cleaned_mtime_ms) VALUES(?, ?, ?, ?, ?, ?)',
        )
        .run('codex', sessionId, new Date().toISOString(), identity, size, mtimeMs);
    } finally {
      writer.close();
    }

    const skipped = await storage.upsertAgentSource({ ...input, cwd: newCwd });
    assert.equal(skipped, 'skipped-cleaned');
    sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    assert.equal(sources.find((source) => source.id === sourceId)?.cwd, oldCwd);

    const fenceWriter = new DatabaseSync(dbPath);
    try {
      fenceWriter.exec('PRAGMA busy_timeout = 5000');
      fenceWriter
        .prepare('UPDATE agent_sources SET identity = ? WHERE ? = id')
        .run(`${identity}:cwd=deadbeef`, sourceId);
      fenceWriter
        .prepare(
          'UPDATE agent_cleaned_sessions SET cleaned_identity = ? WHERE agent = ? AND ? = session_id',
        )
        .run(`${identity}:cwd=deadbeef`, 'codex', sessionId);
    } finally {
      fenceWriter.close();
    }
    const reopened = await storage.upsertAgentSource({ ...input, cwd: newCwd });
    assert.equal(reopened, 'ready');
    sources = await storage.listAgentSources({ agent: 'codex', includeCleaned: true });
    assert.equal(sources.find((source) => source.id === sourceId)?.status, 'available');
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity CHECKPOINT preserves immediately preceding unanswered USER_INPUT and avoids leading ungrouped turns', () => {
  const reconstructed = reconstructAntigravitySession(
    {
      sessionId: 'ag-checkpoint-order',
      surface: 'cli',
      cwd: '/tmp/work',
      sessionName: null,
      parentSession: null,
      subagentRole: null,
      truncated: false,
      warnings: [],
      entries: [
        {
          stepIndex: 0,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          createdAtMs: 1_750_000_000_000,
          model: null,
          content: '<USER_REQUEST>\nOlder question\n</USER_REQUEST>',
          thinking: null,
          toolCalls: [],
          mediaCount: 0,
          inputTokens: null,
          cacheReadTokens: null,
          outputTokens: null,
          exitCode: null,
          error: null,
          errorCode: null,
        },
        {
          stepIndex: 1,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          createdAtMs: 1_750_000_001_000,
          model: 'gemini-4-neon-high',
          content: 'Older answer',
          thinking: null,
          toolCalls: [],
          mediaCount: 0,
          inputTokens: 100,
          cacheReadTokens: 0,
          outputTokens: 20,
          exitCode: null,
          error: null,
          errorCode: null,
        },
        {
          stepIndex: 2,
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          status: 'DONE',
          createdAtMs: 1_750_000_002_000,
          model: null,
          content: '<USER_REQUEST>\nCollapse the lower half\n</USER_REQUEST>',
          thinking: null,
          toolCalls: [],
          mediaCount: 0,
          inputTokens: null,
          cacheReadTokens: null,
          outputTokens: null,
          exitCode: null,
          error: null,
          errorCode: null,
        },
        {
          stepIndex: 3,
          type: 'CHECKPOINT',
          source: 'SYSTEM',
          status: 'DONE',
          createdAtMs: 1_750_000_003_000,
          model: null,
          content: '# Resuming from a compaction\nSummary of prior work.',
          thinking: null,
          toolCalls: [],
          mediaCount: 0,
          inputTokens: 50,
          cacheReadTokens: 100,
          outputTokens: 30,
          exitCode: null,
          error: null,
          errorCode: null,
        },
        {
          stepIndex: 4,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          createdAtMs: 1_750_000_004_000,
          model: 'gemini-4-neon-high',
          content: '',
          thinking: 'Reading file first.',
          toolCalls: [{ name: 'read_file', args: { Path: '/tmp/work/a.ts' } }],
          mediaCount: 0,
          inputTokens: 200,
          cacheReadTokens: 100,
          outputTokens: 40,
          exitCode: null,
          error: null,
          errorCode: null,
        },
        {
          stepIndex: 5,
          type: 'GENERIC',
          source: 'MODEL',
          status: 'DONE',
          createdAtMs: 1_750_000_005_000,
          model: null,
          content: 'file contents',
          thinking: null,
          toolCalls: [],
          mediaCount: 0,
          inputTokens: null,
          cacheReadTokens: null,
          outputTokens: null,
          exitCode: 0,
          error: null,
          errorCode: null,
        },
        {
          stepIndex: 6,
          type: 'PLANNER_RESPONSE',
          source: 'MODEL',
          status: 'DONE',
          createdAtMs: 1_750_000_006_000,
          model: 'gemini-4-neon-high',
          content: 'Collapsed the lower half.',
          thinking: null,
          toolCalls: [],
          mediaCount: 0,
          inputTokens: 250,
          cacheReadTokens: 200,
          outputTokens: 50,
          exitCode: null,
          error: null,
          errorCode: null,
        },
      ],
    },
    'antigravity_cp_order',
  );

  // Final turn after compaction must start with role: 'user' (no fake system prompt, no ungrouped leading replies)
  const finalTurn = reconstructed.turns.at(-1);
  assert(finalTurn);
  const messages = (finalTurn.request.messages ?? []) as Array<{ role?: string; content?: string }>;
  assert.equal(messages[0]?.role, 'user');
  assert.match(String(messages[0]?.content ?? ''), /Resuming from a compaction/);
  assert.equal(messages[1]?.role, 'user');
  assert.equal(messages[1]?.content, 'Collapse the lower half');
  assert.equal(messages[2]?.role, 'assistant');
  assert.equal(messages[3]?.role, 'tool');
});

test('Antigravity CHECKPOINT preserves multiple unanswered USER_INPUT messages in order without duplicating consecutive checkpoints', () => {
  const reconstructed = reconstructAntigravitySession(
    {
      sessionId: '[REDACTED]',
      surface: 'cli',
      cwd: '/tmp/work',
      sessionName: null,
      parentSession: null,
      subagentRole: null,
      truncated: false,
      warnings: [],
      entries: [
        antigravityEntry(0, 'USER_INPUT', '<USER_REQUEST>\nQuestion one\n</USER_REQUEST>'),
        antigravityEntry(1, 'USER_INPUT', '<USER_REQUEST>\nQuestion two\n</USER_REQUEST>'),
        antigravityEntry(2, 'CHECKPOINT', '# Resuming from a compaction\nFirst summary.'),
        antigravityEntry(3, 'CHECKPOINT', '# Resuming from a compaction\nSecond summary.'),
        antigravityEntry(4, 'PLANNER_RESPONSE', 'Answer two'),
      ],
    },
    'antigravity_multi_pending',
  );

  const contents = (turnIndex: number) => {
    const turn = reconstructed.turns[turnIndex];
    assert(turn);
    return ((turn.request.messages ?? []) as Array<{ role?: string; content?: string }>).map(
      (message) => [message.role, message.content],
    );
  };
  assert.deepEqual(contents(0), [
    ['user', 'Question one'],
    ['user', 'Question two'],
  ]);
  assert.deepEqual(contents(1), [
    ['user', '# Resuming from a compaction\nFirst summary.'],
    ['user', 'Question one'],
    ['user', 'Question two'],
  ]);
  assert.deepEqual(contents(2), [
    ['user', '# Resuming from a compaction\nSecond summary.'],
    ['user', 'Question one'],
    ['user', 'Question two'],
  ]);
});

test('Antigravity CHECKPOINT does not reinject answered USER_INPUT messages', () => {
  const reconstructed = reconstructAntigravitySession(
    {
      sessionId: '[REDACTED]',
      surface: 'cli',
      cwd: '/tmp/work',
      sessionName: null,
      parentSession: null,
      subagentRole: null,
      truncated: false,
      warnings: [],
      entries: [
        antigravityEntry(0, 'USER_INPUT', '<USER_REQUEST>\nAnswered question\n</USER_REQUEST>'),
        antigravityEntry(1, 'PLANNER_RESPONSE', 'Answer one'),
        antigravityEntry(2, 'CHECKPOINT', '# Resuming from a compaction\nSummary.'),
        antigravityEntry(3, 'PLANNER_RESPONSE', 'Answer two'),
      ],
    },
    'antigravity_answered_pending',
  );

  const finalTurn = reconstructed.turns.at(-1);
  assert(finalTurn);
  const messages = (finalTurn.request.messages ?? []) as Array<{ role?: string; content?: string }>;
  assert.deepEqual(
    messages.map((message) => [message.role, message.content]),
    [['user', '# Resuming from a compaction\nSummary.']],
  );
});

test('Antigravity force rescan replaces rewritten turns and treats full/compact transcripts as the same source', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-replace-')));
  const brain = join(root, 'antigravity-cli', 'brain');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'ag-replace-session';
  const logsDir = join(brain, sessionId, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const storage = new AsyncStorage(dbPath);
  const adapter = createAntigravityHistoryAdapter({ roots: [brain] });
  const manager = new AgentSyncManager(storage, { adapters: [adapter], intervalMs: 0 });
  const turnEntries = (prefix: string, startStep: number) => [
    {
      step_index: startStep,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-28T04:00:00Z',
      content: `<USER_REQUEST>\n${prefix} question\n</USER_REQUEST>`,
    },
    {
      step_index: startStep + 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-28T04:00:02Z',
      model: 'gemini-4-neon-high',
      input_tokens: 100,
      output_tokens: 20,
      content: `${prefix} answer`,
    },
  ];
  const writeEntries = async (filePath: string, entries: readonly unknown[]) => {
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      filePath,
      `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      'utf8',
    );
  };
  const records = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT id, json_extract(summary,'$.source') AS source, json_extract(summary,'$.antigravitySourceId') AS sourceKey, json_extract(summary,'$.antigravityRoot') AS root FROM records WHERE session_id = ? ORDER BY id",
        )
        .all(sessionId) as Array<{
        id: string;
        source?: string | null;
        sourceKey?: string | null;
        root?: string | null;
      }>;
    } finally {
      db.close();
    }
  };
  const sources = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT id, status, path, root FROM agent_sources WHERE agent = 'antigravity' ORDER BY id",
        )
        .all() as Array<{ id: string; status: string; path: string; root: string }>;
    } finally {
      db.close();
    }
  };

  try {
    await storage.waitUntilReady();
    await writeEntries(fullPath, [...turnEntries('Q1/A1', 0), ...turnEntries('Q2/A2', 2)]);
    await manager.scanAgent('antigravity');
    assert.equal(records().length, 2);

    // Rewriting the same transcript drops Q1/A1 and renumbers Q2/A2; stale history must go.
    await writeEntries(fullPath, turnEntries('Q2/A2', 0));
    await manager.scanAgent('antigravity');
    assert.equal(records().length, 1);
    assert.equal(sources().length, 1);

    // Switching to the compact transcript and back must keep the same source and turns.
    const firstSourceId = sources()[0]?.id;
    assert(firstSourceId);
    await rm(fullPath);
    await writeEntries(compactPath, turnEntries('Q2/A2', 0));
    await manager.scanAgent('antigravity');
    assert.equal(records().length, 1);
    assert.equal(sources().length, 1);
    assert.equal(sources()[0]?.id, firstSourceId);
    assert.equal(sources()[0]?.path, compactPath);
    const beforeSwitchBack = records()[0]?.id;
    assert(beforeSwitchBack);
    await rm(compactPath);
    await writeEntries(fullPath, turnEntries('Q2/A2', 0));
    await manager.scanAgent('antigravity');
    assert.equal(records().length, 1);
    assert.equal(sources()[0]?.id, firstSourceId);
    assert.equal(sources()[0]?.path, fullPath);

    // A malformed line must not clear previously imported history.
    const preservedIds = records().map((row) => row.id);
    await writeFile(
      fullPath,
      `${[...turnEntries('Q3/A3', 10), '{malformed json']
        .map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)))
        .join('\n')}\n`,
      'utf8',
    );
    await manager.scanAgent('antigravity');
    const afterMalformed = records();
    for (const id of preservedIds) {
      assert(
        afterMalformed.some((row) => row.id === id),
        `missing history record ${id}`,
      );
    }
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity root migration with rewritten transcript removes stale old-root projections', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-migrate-')));
  const oldBrain = join(root, 'antigravity-cli', 'brain-a');
  const migratedBrain = join(root, 'antigravity-cli', 'brain-b');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'sess-migrate';
  let logsDir = join(oldBrain, sessionId, '.system_generated', 'logs');
  let fullPath = join(logsDir, 'transcript_full.jsonl');
  const storage = new AsyncStorage(dbPath);
  let manager = new AgentSyncManager(storage, {
    adapters: [createAntigravityHistoryAdapter({ roots: [oldBrain] })],
    intervalMs: 0,
  });
  const turnEntries = (prefix: string, startStep: number) => [
    {
      step_index: startStep,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-29T04:00:00Z',
      content: `<USER_REQUEST>\n${prefix} question\n</USER_REQUEST>`,
    },
    {
      step_index: startStep + 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-29T04:00:02Z',
      model: 'gemini-4-neon-high',
      input_tokens: 50,
      output_tokens: 10,
      content: `${prefix} answer`,
    },
  ];
  const writeEntries = async (entries: readonly unknown[]) => {
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      fullPath,
      `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      'utf8',
    );
  };
  const records = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT id, session_id AS sessionId, branch_id AS branchId, json_extract(summary,'$.source') AS source, json_extract(summary,'$.antigravitySourceId') AS sourceKey, json_extract(summary,'$.antigravityRoot') AS root FROM records WHERE session_id = ? ORDER BY id",
        )
        .all(sessionId) as Array<{
        id: string;
        sessionId: string;
        branchId: string;
        source?: string | null;
        sourceKey?: string | null;
        root?: string | null;
      }>;
    } finally {
      db.close();
    }
  };

  try {
    await storage.waitUntilReady();
    await writeEntries([...turnEntries('Q1/A1', 0), ...turnEntries('Q2/A2', 2)]);
    await manager.scanAgent('antigravity');
    const before = records();
    assert.equal(before.length, 2);
    const oldRoot = before[0]?.root;
    assert(oldRoot);

    await manager.stop();
    await rename(oldBrain, migratedBrain);
    logsDir = join(migratedBrain, sessionId, '.system_generated', 'logs');
    fullPath = join(logsDir, 'transcript_full.jsonl');
    await writeEntries(turnEntries('Q2/A2', 0));
    manager = new AgentSyncManager(storage, {
      adapters: [createAntigravityHistoryAdapter({ roots: [migratedBrain] })],
      intervalMs: 0,
    });
    await manager.scanAgent('antigravity');

    const after = records();
    assert.equal(after.length, 1, 'migration + rewrite must leave only the new projection');
    assert.equal(after[0]?.root, migratedBrain);
    assert.equal(after[0]?.sourceKey != null, true);
    assert.equal(
      records().some((row) => row.root === oldRoot),
      false,
    );
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity replacement preserves unmarked legacy history records', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-legacy-')));
  const brain = join(root, 'antigravity-cli', 'brain');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'ag-legacy-session';
  const logsDir = join(brain, sessionId, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const storage = new AsyncStorage(dbPath);
  const adapter = createAntigravityHistoryAdapter({ roots: [brain] });
  const manager = new AgentSyncManager(storage, { adapters: [adapter], intervalMs: 0 });
  const turnEntries = (prefix: string, startStep: number) => [
    {
      step_index: startStep,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-29T04:00:00Z',
      content: `<USER_REQUEST>\n${prefix} question\n</USER_REQUEST>`,
    },
    {
      step_index: startStep + 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-29T04:00:02Z',
      model: 'gemini-4-neon-high',
      input_tokens: 50,
      output_tokens: 10,
      content: `${prefix} answer`,
    },
  ];
  const writeEntries = async (entries: readonly unknown[]) => {
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      fullPath,
      `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      'utf8',
    );
  };
  const readRecords = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT id, json_extract(summary,'$.antigravitySourceId') AS sourceKey FROM records WHERE session_id = ? ORDER BY id",
        )
        .all(sessionId) as Array<{ id: string; sourceKey?: string | null }>;
    } finally {
      db.close();
    }
  };

  try {
    await storage.waitUntilReady();
    await writeEntries([...turnEntries('Q1/A1', 0), ...turnEntries('Q2/A2', 2)]);
    await manager.scanAgent('antigravity');
    const legacyIds = readRecords().map((row) => row.id);
    assert.equal(legacyIds.length, 2);

    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        "UPDATE records SET summary = json_remove(summary, '$.antigravitySourceId', '$.antigravityRoot')",
      ).run();
    } finally {
      db.close();
    }

    await writeEntries(turnEntries('Q2/A2', 0));
    await manager.scanAgent('antigravity');
    const after = readRecords();
    assert.equal(after.length, 2);
    for (const id of legacyIds) assert(after.some((row) => row.id === id));
    assert.equal(after.filter((row) => row.sourceKey == null).length, 1);
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity A→B→A root round trip reuses the source and leaves only current projections', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-roundtrip-')));
  const brainA = join(root, 'antigravity-cli', 'brain-a');
  const brainB = join(root, 'antigravity-cli', 'brain-b');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'roundtrip-session';
  const storage = new AsyncStorage(dbPath);
  const makeManager = (brain: string) =>
    new AgentSyncManager(storage, {
      adapters: [createAntigravityHistoryAdapter({ roots: [brain] })],
      intervalMs: 0,
    });
  let manager = makeManager(brainA);
  const turnEntries = (prefix: string, startStep: number) => [
    {
      step_index: startStep,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-29T04:00:00Z',
      content: `<USER_REQUEST>\n${prefix} question\n</USER_REQUEST>`,
    },
    {
      step_index: startStep + 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-29T04:00:02Z',
      model: 'gemini-4-neon-high',
      input_tokens: 50,
      output_tokens: 10,
      content: `${prefix} answer`,
    },
  ];
  const writeEntries = async (brain: string, entries: readonly unknown[]) => {
    const logsDir = join(brain, sessionId, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      join(logsDir, 'transcript_full.jsonl'),
      `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      'utf8',
    );
  };
  const readRecords = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT id, json_extract(summary,'$.antigravitySourceId') AS sourceKey, json_extract(summary,'$.antigravityRoot') AS root FROM records WHERE session_id = ? ORDER BY id",
        )
        .all(sessionId) as Array<{ id: string; sourceKey?: string | null; root?: string | null }>;
    } finally {
      db.close();
    }
  };
  const readSources = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT id, status, root FROM agent_sources WHERE agent = 'antigravity' ORDER BY id",
        )
        .all() as Array<{ id: string; status: string; root: string }>;
    } finally {
      db.close();
    }
  };

  try {
    await storage.waitUntilReady();
    await writeEntries(brainA, [...turnEntries('A1', 0), ...turnEntries('A2', 2)]);
    await manager.scanAgent('antigravity');
    assert.equal(readRecords().length, 2);
    const sourceId = readSources()[0]?.id;
    assert(sourceId);

    await manager.stop();
    await rename(brainA, brainB);
    await writeEntries(brainB, [...turnEntries('B1', 0), ...turnEntries('B2', 2)]);
    manager = makeManager(brainB);
    await manager.scanAgent('antigravity');
    assert.equal(readRecords().length, 2);
    assert.equal(readSources().length, 1);
    assert.equal(readSources()[0]?.id, sourceId);

    await manager.stop();
    await rename(brainB, brainA);
    await writeEntries(brainA, [...turnEntries('A3', 0), ...turnEntries('A4', 2)]);
    manager = makeManager(brainA);
    await manager.scanAgent('antigravity');

    const afterRecords = readRecords();
    assert.equal(afterRecords.length, 2, 'round trip must leave only current-root projections');
    assert.equal((await storage.list([sessionId])).length, 2);
    assert.equal(
      afterRecords.every((row) => row.root === brainA),
      true,
    );
    assert.equal(new Set(afterRecords.map((row) => row.sourceKey)).size, 1);
    const afterSources = readSources();
    assert.equal(afterSources.length, 1);
    assert.equal(afterSources[0]?.id, sourceId);
    assert.equal(afterSources[0]?.status, 'available');
    assert.equal(afterSources[0]?.root, brainA);
    const totals = await storage.listSessionCostTotals();
    assert.equal(
      totals.reduce((sum, item) => sum + item.count, 0),
      2,
      'round trip must not double session cost request counts',
    );
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

function roundTripEntries(prefix: string, startStep: number) {
  return [
    {
      step_index: startStep,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-12-29T04:00:00Z',
      content: `<USER_REQUEST>\n${prefix} question\n</USER_REQUEST>`,
    },
    {
      step_index: startStep + 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-29T04:00:02Z',
      model: 'gemini-4-neon-high',
      input_tokens: 50,
      output_tokens: 10,
      content: `${prefix} answer`,
    },
  ];
}

async function writeRoundTripTranscript(
  brain: string,
  sessionId: string,
  entries: readonly unknown[],
): Promise<void> {
  const logsDir = join(brain, sessionId, '.system_generated', 'logs');
  await mkdir(logsDir, { recursive: true });
  await writeFile(
    join(logsDir, 'transcript_full.jsonl'),
    `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
    'utf8',
  );
}

function roundTripRecords(dbPath: string, sessionId: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT id, json_extract(summary,'$.antigravitySourceId') AS sourceKey, json_extract(summary,'$.antigravityRoot') AS root FROM records WHERE session_id = ? ORDER BY id",
      )
      .all(sessionId) as Array<{ id: string; sourceKey?: string | null; root?: string | null }>;
  } finally {
    db.close();
  }
}

test('Antigravity coexisting roots and missing migrated locations stay isolated', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-coexist-')));
  const brainA = join(root, 'antigravity-cli', 'brain-a');
  const brainB = join(root, 'antigravity-cli', 'brain-b');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'coexist-main';
  const otherSessionId = 'coexist-other';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createAntigravityHistoryAdapter({ roots: [brainA, brainB] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    await writeRoundTripTranscript(brainA, sessionId, [
      ...roundTripEntries('A1', 0),
      ...roundTripEntries('A2', 2),
    ]);
    await writeRoundTripTranscript(brainB, sessionId, [
      ...roundTripEntries('B1', 0),
      ...roundTripEntries('B2', 2),
    ]);
    await writeRoundTripTranscript(brainA, otherSessionId, [
      ...roundTripEntries('Other1', 0),
      ...roundTripEntries('Other2', 2),
    ]);
    await manager.scanAgent('antigravity');

    const initial = roundTripRecords(dbPath, sessionId);
    assert.equal(initial.length, 4);
    assert.equal(initial.filter((row) => row.root === brainA).length, 2);
    assert.equal(initial.filter((row) => row.root === brainB).length, 2);
    assert.equal(new Set(initial.map((row) => row.sourceKey)).size, 2);
    assert.equal(roundTripRecords(dbPath, otherSessionId).length, 2);

    await rm(brainB, { recursive: true, force: true });
    await manager.scanAgent('antigravity');
    const afterMissing = roundTripRecords(dbPath, sessionId);
    assert.deepEqual(
      afterMissing.map((row) => row.id),
      initial.map((row) => row.id),
    );
    assert.equal(roundTripRecords(dbPath, otherSessionId).length, 2);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const sources = db
        .prepare(
          "SELECT id, status FROM agent_sources WHERE agent = 'antigravity' AND session_id = ? ORDER BY status",
        )
        .all(sessionId) as Array<{ id: string; status: string }>;
      assert.equal(sources.length, 2);
      assert.equal(sources.filter((item) => item.status === 'available').length, 1);
      assert.equal(sources.filter((item) => item.status === 'missing').length, 1);
    } finally {
      db.close();
    }
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity prune preserves records referenced by recycle-bin snapshots', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-trash-')));
  const brain = join(root, 'antigravity-cli', 'brain');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'ag-trash-rewrite-session';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createAntigravityHistoryAdapter({ roots: [brain] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    await writeRoundTripTranscript(brain, sessionId, [
      ...roundTripEntries('A1', 0),
      ...roundTripEntries('A2', 2),
      ...roundTripEntries('A3', 4),
    ]);
    await manager.scanAgent('antigravity');
    const old = roundTripRecords(dbPath, sessionId);
    assert.equal(old.length, 3);
    const sourceId = old[0]?.sourceKey;
    assert(sourceId);
    const key = `session:${sessionId}`;
    assert.deepEqual((await storage.deleteHomeSessions([{ sessionId, key }])).deleted, [sessionId]);
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');

    const pruned = await storage.pruneStaleAntigravityProjection({
      sourceId,
      sessionId,
      keepRecordIds: old.slice(1).map((row) => row.id),
    });
    assert.equal(pruned, 0);
    const after = roundTripRecords(dbPath, sessionId);
    assert.deepEqual(
      after.map((row) => row.id),
      old.map((row) => row.id),
      'still-trashed projections must stay referenced after prune',
    );
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity zero-reply rewrite preserves previous projections', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-zero-reply-')));
  const brain = join(root, 'antigravity-cli', 'brain');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'zero-main';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createAntigravityHistoryAdapter({ roots: [brain] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    await writeRoundTripTranscript(brain, sessionId, [
      ...roundTripEntries('A1', 0),
      ...roundTripEntries('A2', 2),
    ]);
    await manager.scanAgent('antigravity');
    const before = roundTripRecords(dbPath, sessionId);
    assert.equal(before.length, 2);

    await writeRoundTripTranscript(brain, sessionId, [
      {
        step_index: 10,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-29T04:00:00Z',
        content: '<USER_REQUEST>\nonly a prompt\n</USER_REQUEST>',
      },
    ]);
    await manager.scanAgent('antigravity');
    assert.deepEqual(
      roundTripRecords(dbPath, sessionId).map((row) => row.id),
      before.map((row) => row.id),
    );
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity partial root discovery preserves previous projections', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-partial-')));
  const brain = join(root, 'antigravity-cli', 'brain');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'partial-main';
  const storage = new AsyncStorage(dbPath);
  const base = createAntigravityHistoryAdapter({ roots: [brain] });
  let manager = new AgentSyncManager(storage, { adapters: [base], intervalMs: 0 });

  try {
    await storage.waitUntilReady();
    await writeRoundTripTranscript(brain, sessionId, [
      ...roundTripEntries('A1', 0),
      ...roundTripEntries('A2', 2),
    ]);
    await manager.scanAgent('antigravity');
    const before = roundTripRecords(dbPath, sessionId);
    assert.equal(before.length, 2);

    await writeRoundTripTranscript(brain, sessionId, roundTripEntries('New', 10));
    await manager.stop();
    const partialAdapter: AgentHistoryAdapter = {
      ...base,
      discover: async (options) => ({
        ...(await base.discover(options)),
        partialRoots: [brain],
      }),
    };
    manager = new AgentSyncManager(storage, { adapters: [partialAdapter], intervalMs: 0 });
    await manager.scanAgent('antigravity');
    const duringPartial = roundTripRecords(dbPath, sessionId);
    assert.equal(duringPartial.length, 3);
    assert(duringPartial.some((row) => row.id === before[0]?.id));
    assert(duringPartial.some((row) => row.id === before[1]?.id));

    // Change the artifact identity again so the next complete scan reparses and prunes.
    await writeRoundTripTranscript(brain, sessionId, [
      ...roundTripEntries('New', 10),
      ...roundTripEntries('Next', 12),
    ]);
    await manager.stop();
    manager = new AgentSyncManager(storage, { adapters: [base], intervalMs: 0 });
    await manager.scanAgent('antigravity');
    assert.equal(roundTripRecords(dbPath, sessionId).length, 2);
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function verifyAntigravityTrashReviveRewrite(variant: 'full-to-compact' | 'renumber') {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), `loom-antigravity-trash-rewrite-${variant}-`)),
  );
  const brain = join(root, 'antigravity-cli', 'brain');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'ag-trash-rewrite-session';
  const logsDir = join(brain, sessionId, '.system_generated', 'logs');
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  const compactPath = join(logsDir, 'transcript.jsonl');
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createAntigravityHistoryAdapter({ roots: [brain] })],
    intervalMs: 0,
  });
  const writeEntries = async (filePath: string, entries: readonly unknown[]) => {
    await mkdir(logsDir, { recursive: true });
    await writeFile(
      filePath,
      `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
      'utf8',
    );
  };
  const activeRow = async () => {
    await storage.refreshHomeSessions([sessionId]);
    const page = await storage.homeSummaryPage(0, 50, 'updated', 'desc', '', 'active');
    return page.rows.find((row) => row.sessionId === sessionId);
  };
  const sessionCost = async () => {
    const totals = await storage.listSessionCostTotals();
    return {
      count: totals.reduce((sum, item) => sum + item.count, 0),
      amount: totals.reduce((sum, item) => sum + item.amount, 0),
    };
  };

  try {
    await storage.waitUntilReady();
    await writeEntries(fullPath, [
      ...roundTripEntries('Q1/A1', 0),
      ...roundTripEntries('Q2/A2', 2),
    ]);
    await manager.scanAgent('antigravity');
    const initial = roundTripRecords(dbPath, sessionId);
    assert.equal(initial.length, 2);
    const initialCost = await sessionCost();
    assert.equal(initialCost.count, 2);
    assert.equal((await activeRow())?.requests, 2);

    const key = `session:${sessionId}`;
    const deleted = await storage.deleteHomeSessions([{ sessionId, key }]);
    assert.deepEqual(deleted.deleted, [sessionId]);
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');
    assert.equal(roundTripRecords(dbPath, sessionId).length, 2);
    assert.equal(await activeRow(), undefined);
    assert.deepEqual(
      roundTripRecords(dbPath, sessionId).map((row) => row.id),
      initial.map((row) => row.id),
      'still-trashed projections must remain stored before the transcript revives the source',
    );

    if (variant === 'full-to-compact') {
      await rm(fullPath);
      await writeEntries(compactPath, [
        ...roundTripEntries('Q2/A2', 8),
        ...roundTripEntries('Q3/A3', 10),
      ]);
    } else {
      await writeEntries(fullPath, [
        ...roundTripEntries('Q2/A2', 8),
        ...roundTripEntries('Q3/A3', 10),
      ]);
    }
    await manager.scanAgent('antigravity');

    const after = roundTripRecords(dbPath, sessionId);
    assert.equal(after.length, 2, 'revived trash session must expose only rewritten turns');
    assert.equal(
      after.some((row) => initial.some((old) => old.id === row.id)),
      false,
      'stale pre-trash projections must be replaced after revive',
    );
    assert.equal((await activeRow())?.requests, 2);
    const afterCost = await sessionCost();
    assert.equal(afterCost.count, 2, 'revived rewrite must not double-count session cost');
    assert.equal(
      afterCost.amount,
      initialCost.amount,
      'revived rewrite must not double cost amount',
    );
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
}

test('Antigravity revived trash session replaces rewritten turns after full-to-compact switch', async () => {
  await verifyAntigravityTrashReviveRewrite('full-to-compact');
});

test('Antigravity revived trash session replaces rewritten turns after step renumbering', async () => {
  await verifyAntigravityTrashReviveRewrite('renumber');
});

test('Antigravity trashed projections survive until revive, then restore and purge stay consistent', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-trash-controls-')));
  const brain = join(root, 'antigravity-cli', 'brain');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'ag-trash-rewrite-session';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createAntigravityHistoryAdapter({ roots: [brain] })],
    intervalMs: 0,
  });
  const activeRow = async () => {
    await storage.refreshHomeSessions([sessionId]);
    const page = await storage.homeSummaryPage(0, 50, 'updated', 'desc', '', 'active');
    return page.rows.find((row) => row.sessionId === sessionId);
  };

  try {
    await storage.waitUntilReady();
    await writeRoundTripTranscript(brain, sessionId, [
      ...roundTripEntries('Q1/A1', 0),
      ...roundTripEntries('Q2/A2', 2),
    ]);
    await manager.scanAgent('antigravity');
    const initial = roundTripRecords(dbPath, sessionId);
    assert.equal(initial.length, 2);
    const key = `session:${sessionId}`;

    assert.deepEqual((await storage.deleteHomeSessions([{ sessionId, key }])).deleted, [sessionId]);
    await manager.scanAgent('antigravity');
    const whileTrashed = roundTripRecords(dbPath, sessionId);
    assert.equal(whileTrashed.length, 2, 'still-trashed old projections must not be pruned');
    assert.deepEqual(
      whileTrashed.map((row) => row.id),
      initial.map((row) => row.id),
    );
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');

    assert.equal(await storage.restoreTrashedSession(key), true);
    assert.equal(await storage.getTrashedSession({ key }), undefined);
    assert.equal(roundTripRecords(dbPath, sessionId).length, 2);
    assert.equal((await activeRow())?.requests, 2);

    assert.deepEqual((await storage.deleteHomeSessions([{ sessionId, key }])).deleted, [sessionId]);
    await writeRoundTripTranscript(brain, sessionId, [
      ...roundTripEntries('Q2/A2', 8),
      ...roundTripEntries('Q3/A3', 10),
    ]);
    await manager.scanAgent('antigravity');
    assert.equal(roundTripRecords(dbPath, sessionId).length, 2);
    assert.equal((await activeRow())?.requests, 2);

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    assert.equal(await storage.getTrashedSession({ key }), undefined);
    assert.equal(roundTripRecords(dbPath, sessionId).length, 2);
    assert.equal((await activeRow())?.requests, 2);
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

function antigravityTrashVisibility(storage: AsyncStorage, dbPath: string, sessionId: string) {
  const activeRow = async () => {
    await storage.refreshHomeSessions([sessionId]);
    const page = await storage.homeSummaryPage(0, 50, 'updated', 'desc', '', 'active');
    return page.rows.find((row) => row.sessionId === sessionId);
  };
  const sessionCost = async () => {
    const totals = await storage.listSessionCostTotals();
    return {
      count: totals.reduce((sum, item) => sum + item.count, 0),
      amount: totals.reduce((sum, item) => sum + item.amount, 0),
    };
  };
  const sources = (() => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare(
          "SELECT id, status, root FROM agent_sources WHERE agent = 'antigravity' AND session_id = ?",
        )
        .all(sessionId) as Array<{ id: string; status: string; root: string }>;
    } finally {
      db.close();
    }
  })();
  return { activeRow, sessionCost, sources };
}

test('Antigravity cross-root trash revive hides old root projections and purge does not resurrect them', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-cross-root-trash-')));
  const brainA = join(root, 'antigravity-cli', 'brain-a');
  const brainB = join(root, 'antigravity-cli', 'brain-b');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'ag-cross-root-trash-session';
  const storage = new AsyncStorage(dbPath);
  let manager = new AgentSyncManager(storage, {
    adapters: [createAntigravityHistoryAdapter({ roots: [brainA] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    await writeRoundTripTranscript(brainA, sessionId, [
      ...roundTripEntries('A1', 0),
      ...roundTripEntries('A2', 2),
    ]);
    await manager.scanAgent('antigravity');
    const initial = roundTripRecords(dbPath, sessionId);
    assert.equal(initial.length, 2);
    const state = antigravityTrashVisibility(storage, dbPath, sessionId);
    const initialCost = await state.sessionCost();
    assert.equal(initialCost.count, 2);
    const key = `session:${sessionId}`;
    assert.deepEqual((await storage.deleteHomeSessions([{ sessionId, key }])).deleted, [sessionId]);
    assert.equal((await storage.getTrashedSession({ key }))?.kind, 'agent');

    await manager.stop();
    await rename(brainA, brainB);
    await writeRoundTripTranscript(brainB, sessionId, [
      ...roundTripEntries('B1', 0),
      ...roundTripEntries('B2', 2),
    ]);
    manager = new AgentSyncManager(storage, {
      adapters: [createAntigravityHistoryAdapter({ roots: [brainB] })],
      intervalMs: 0,
    });
    await manager.scanAgent('antigravity');

    const afterRevive = await storage.list([sessionId]);
    assert.equal(afterRevive.length, 2, 'cross-root revive must not expose old projections');
    const afterReviveRows = roundTripRecords(dbPath, sessionId);
    const visibleOldRoot = afterRevive.some((row) => initial.some((old) => old.id === row.id));
    assert.equal(visibleOldRoot, false, 'old root turn ids must be hidden after cross-root revive');
    assert.equal(
      afterReviveRows.filter((row) => row.root === brainB).length,
      2,
      'new root projections must be present',
    );
    assert.equal((await state.activeRow())?.requests, 2);
    const revivedCost = await state.sessionCost();
    assert.equal(revivedCost.count, 2);
    assert.equal(revivedCost.amount, initialCost.amount);

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    assert.equal(await storage.getTrashedSession({ key }), undefined);
    const afterPurge = roundTripRecords(dbPath, sessionId);
    assert.equal(afterPurge.length, 2);
    assert.equal(
      afterPurge.every((row) => row.root === brainB),
      true,
    );
    assert.equal((await state.activeRow())?.requests, 2);
    const purgedCost = await state.sessionCost();
    assert.equal(purgedCost.count, 2);
    assert.equal(purgedCost.amount, initialCost.amount);
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('Antigravity multi-root single-root revive hides non-revived trash projections', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-antigravity-multi-root-trash-')));
  const brainA = join(root, 'antigravity-cli', 'brain-a');
  const brainB = join(root, 'antigravity-cli', 'brain-b');
  const dbPath = join(root, 'loom.sqlite');
  const sessionId = 'ag-multi-root-trash-session';
  const storage = new AsyncStorage(dbPath);
  const manager = new AgentSyncManager(storage, {
    adapters: [createAntigravityHistoryAdapter({ roots: [brainA, brainB] })],
    intervalMs: 0,
  });

  try {
    await storage.waitUntilReady();
    await writeRoundTripTranscript(brainA, sessionId, [
      ...roundTripEntries('A1', 0),
      ...roundTripEntries('A2', 2),
    ]);
    await writeRoundTripTranscript(brainB, sessionId, [
      ...roundTripEntries('B1', 0),
      ...roundTripEntries('B2', 2),
    ]);
    await manager.scanAgent('antigravity');
    const initial = roundTripRecords(dbPath, sessionId);
    assert.equal(initial.length, 4);
    assert.equal(initial.filter((row) => row.root === brainA).length, 2);
    assert.equal(initial.filter((row) => row.root === brainB).length, 2);
    const key = `session:${sessionId}`;
    assert.deepEqual((await storage.deleteHomeSessions([{ sessionId, key }])).deleted, [sessionId]);

    await writeRoundTripTranscript(brainA, sessionId, [
      ...roundTripEntries('A3', 0),
      ...roundTripEntries('A4', 2),
    ]);
    await manager.scanAgent('antigravity');

    const allAfterRevive = roundTripRecords(dbPath, sessionId);
    const oldBRoot = initial.filter((row) => row.root === brainB).map((row) => row.id);
    const newARoot = allAfterRevive.filter((row) => row.root === brainA).map((row) => row.id);
    assert.equal(newARoot.length, 2);
    assert.equal(
      allAfterRevive.some((row) => row.root === brainB),
      true,
      'non-revived root rows stay retained for restore while hidden',
    );
    assert.deepEqual(
      allAfterRevive
        .filter((row) => row.root === brainB)
        .map((row) => row.id)
        .sort(),
      oldBRoot.sort(),
    );
    const state = antigravityTrashVisibility(storage, dbPath, sessionId);
    const sources = state.sources.filter((row) => row.status === 'available');
    assert.equal(sources.length, 1);
    assert.equal(sources[0]?.root, brainA);
    assert.equal((await state.activeRow())?.requests, 2);
    const revivedCost = await state.sessionCost();
    assert.equal(revivedCost.count, 2);

    const purged = await storage.purgeTrashedSessions([{ sessionId, key }]);
    assert(purged.purged.includes(key));
    assert.equal(await storage.getTrashedSession({ key }), undefined);
    const afterPurge = roundTripRecords(dbPath, sessionId);
    assert.equal(afterPurge.length, 2, 'purge must drop non-revived root residues');
    assert.equal(
      afterPurge.every((row) => row.root === brainA),
      true,
    );
    assert.deepEqual(
      afterPurge.map((row) => row.id).sort(),
      newARoot.sort(),
      'revived root projections must survive purge unchanged',
    );
    assert.equal((await state.activeRow())?.requests, 2);
    const purgedCost = await state.sessionCost();
    assert.equal(purgedCost.count, 2);
  } finally {
    await manager.stop();
    await storage.close();
    await rm(root, { recursive: true, force: true });
  }
});
