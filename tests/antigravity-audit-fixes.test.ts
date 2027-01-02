import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  discoverAntigravitySessionArtifacts,
  inferAntigravityProvider,
  readAntigravityTranscriptSession,
  readAntigravityTranscriptSessionAsync,
} from '../src/antigravity-history.ts';
import { createAntigravityRoutes } from '../src/server-antigravity-routes.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Antigravity provider inference, stable fileIdentity, and atomic meta writes', () => {
  it('recognizes Carbon/Hydrogen/Argon/Orchestrator as google and o4* as openai', () => {
    assert.equal(inferAntigravityProvider('Gemini Carbon (Medium)'), 'google');
    assert.equal(inferAntigravityProvider('Orchestrator (Carbon)'), 'google');
    assert.equal(inferAntigravityProvider('Gemini Hydrogen (High)'), 'google');
    assert.equal(inferAntigravityProvider('gemini-4-argon'), 'google');
    assert.equal(inferAntigravityProvider('o4-mini'), 'openai');
    assert.equal(inferAntigravityProvider('o4'), 'openai');
    assert.equal(inferAntigravityProvider('claude-sonnet-4'), 'anthropic');
    assert.equal(inferAntigravityProvider('unknown-custom'), 'antigravity');
  });

  it('includes dev:ino and detects transcript appends in fileIdentity', async () => {
    const root = makeTempDir('loom-ag-identity-');
    try {
      const brain = join(root, 'antigravity-cli', 'brain');
      const convId = '11111111-2222-3333-4444-555555555555';
      const logsDir = join(brain, convId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const transcript = join(logsDir, 'transcript_full.jsonl');
      writeFileSync(transcript, '{"type":"USER_INPUT","content":"hello"}\n', 'utf8');

      const first = await discoverAntigravitySessionArtifacts([brain]);
      assert.equal(first.artifacts.length, 1);
      const id1 = first.artifacts[0]!.identity;
      const size1 = first.artifacts[0]!.size;
      // Format: v1:<dev>:<ino>:<size>:<mtimeMs>
      assert.match(id1, /^v1:\d+:\d+:\d+:\d+$/u);

      appendFileSync(transcript, '{"type":"PLANNER_RESPONSE","content":"world"}\n', 'utf8');

      const second = await discoverAntigravitySessionArtifacts([brain]);
      assert.equal(second.artifacts.length, 1);
      assert.notEqual(second.artifacts[0]!.identity, id1);
      assert.equal(
        second.artifacts[0]!.identity.split(':').slice(0, 3).join(':'),
        id1.split(':').slice(0, 3).join(':'),
      );
      assert.ok(second.artifacts[0]!.size > size1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes antigravity-meta.json atomically on stop without leaving temp files', async () => {
    const dataDir = makeTempDir('loom-ag-meta-');
    try {
      const routes = createAntigravityRoutes({
        dataDir,
        isShuttingDown: () => false,
      });
      // Exercise hook route via minimal mock req/res.
      const body = Buffer.from(
        JSON.stringify({
          conversationId: 'conv-atomic-1',
          cwd: '/workspace/demo',
          modelName: 'Orchestrator (Carbon)',
        }),
        'utf8',
      );
      let statusCode = 0;
      const res = {
        headersSent: false,
        writeHead: (code: number) => {
          statusCode = code;
        },
        end: () => {},
      } as unknown as Parameters<typeof routes.handle>[1];
      const req = { method: 'POST' } as unknown as Parameters<typeof routes.handle>[0];
      await routes.handle(req, res, '/api/agents/antigravity/hook', async () => body);
      assert.equal(statusCode, 202);
      routes.stop();

      const files = readdirSync(dataDir);
      assert.ok(files.includes('antigravity-meta.json'));
      assert.equal(
        files.some((f) => f.endsWith('.tmp')),
        false,
        'Atomic rename must not leave .tmp files behind',
      );
      const saved = JSON.parse(readFileSync(join(dataDir, 'antigravity-meta.json'), 'utf8')) as {
        'conv-atomic-1'?: { cwd?: string };
      };
      assert.equal(saved['conv-atomic-1']?.cwd, '/workspace/demo');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('supports targeted sessionId discovery and async transcript parsing matching sync output', async () => {
    const root = makeTempDir('loom-ag-targeted-');
    try {
      const brain = join(root, 'antigravity-cli', 'brain');
      const targetId = 'aaaaaaaa-1111-2222-3333-444444444444';
      const otherId = 'bbbbbbbb-1111-2222-3333-444444444444';
      const targetLogs = join(brain, targetId, '.system_generated', 'logs');
      const otherLogs = join(brain, otherId, '.system_generated', 'logs');
      mkdirSync(targetLogs, { recursive: true });
      mkdirSync(otherLogs, { recursive: true });
      const targetTranscript = join(targetLogs, 'transcript_full.jsonl');
      writeFileSync(
        targetTranscript,
        `${[
          JSON.stringify({ type: 'USER_INPUT', content: 'Targeted prompt', step_index: 0 }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            model: 'Orchestrator (Carbon)',
            content: 'Targeted answer',
            step_index: 1,
          }),
        ].join('\n')}\n`,
        'utf8',
      );
      writeFileSync(
        join(otherLogs, 'transcript_full.jsonl'),
        `${JSON.stringify({ type: 'USER_INPUT', content: 'Other prompt' })}\n`,
        'utf8',
      );

      const full = await discoverAntigravitySessionArtifacts([brain]);
      assert.equal(full.artifacts.length, 2);

      const targeted = await discoverAntigravitySessionArtifacts([brain], { sessionId: targetId });
      assert.deepEqual(
        targeted.artifacts.map((a) => a.sessionId),
        [targetId],
      );

      const syncParsed = readAntigravityTranscriptSession(targetTranscript, {
        sessionId: targetId,
      });
      const asyncParsed = await readAntigravityTranscriptSessionAsync(targetTranscript, {
        sessionId: targetId,
      });
      assert.deepEqual(asyncParsed, syncParsed);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
