import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type {
  AgentArtifact,
  AgentHistoryAdapter,
  CanonicalSession,
  CanonicalTurn,
} from '../src/agent-history.ts';
import { AgentSyncManager } from '../src/agent-sync.ts';
import { AsyncStorage } from '../src/async-storage.ts';
import { jsonHash } from '../src/storage-codec.ts';

const SESSION_ID = 'claude-r2-02-session';
const SOURCE_ID = 'source-r2-02';
const LIVE_ID = 'live-r2-02-capture';
const TURN_ID = 'turn-r2-02';

function artifact(): AgentArtifact {
  return {
    agent: 'claude-code',
    sourceId: SOURCE_ID,
    backend: 'jsonl',
    artifactKind: 'file',
    root: '/tmp/root',
    resolvedRoot: '/tmp/root',
    path: '/tmp/root/session.jsonl',
    dir: '/tmp/root',
    sessionId: SESSION_ID,
    identity: 'dev:1',
    size: 100,
    mtimeMs: 1000,
  };
}

function turn(createdAt: string): CanonicalTurn {
  const messages = [{ role: 'user', content: 'Live prompt' }];
  return {
    id: TURN_ID,
    agent: 'claude-code',
    sourceId: SOURCE_ID,
    sessionId: SESSION_ID,
    seq: 1,
    turn: 1,
    step: 1,
    createdAt,
    contentHash: 'hash-r2-02',
    unitHashes: { messages: messages.map((m) => jsonHash(JSON.stringify(m))), tools: [] },
    request: { model: 'claude-sonnet-4-5', messages },
    response: {
      messages: [{ role: 'assistant', content: 'Live reply' }],
      model: 'claude-sonnet-4-5',
      responseId: 'resp-r2-02',
      usage: null,
      complete: true,
      parseError: false,
      upstreamError: null,
    },
    status: 'complete',
    summary: {
      source: 'claude-code-history',
      client: 'claude-code',
      provider: 'anthropic',
      responseId: 'resp-r2-02',
      responseModel: 'claude-sonnet-4-5',
      usage: null,
      agentHistory: { contentHash: 'hash-r2-02' },
    },
  };
}

function adapter(createdAt: string): AgentHistoryAdapter {
  return {
    agent: 'claude-code',
    sourceTag: 'claude-code-history',
    roots: ['/tmp/root'],
    async discover() {
      return { artifacts: [artifact()], missingRoots: [] };
    },
    async parse(): Promise<CanonicalSession> {
      const art = artifact();
      return {
        agent: 'claude-code',
        sourceId: SOURCE_ID,
        sessionId: SESSION_ID,
        backend: 'jsonl',
        artifactKind: 'file',
        path: art.path,
        dir: art.dir,
        root: art.resolvedRoot,
        identity: art.identity,
        size: art.size,
        mtimeMs: art.mtimeMs,
        cwd: '/tmp',
        sessionName: 'R2-02',
        firstUser: 'Live prompt',
        origin: null,
        parentSession: null,
        lastModel: 'claude-sonnet-4-5',
        lastProvider: 'anthropic',
        updatedAt: createdAt,
        replies: 1,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        totalTokens: null,
        truncated: false,
        warnings: [],
        turns: [turn(createdAt)],
      };
    },
  };
}

describe('R2-02 reconciled capture deletion fence', () => {
  it('does not resurrect a deleted reconciled live capture as a history record on rescan', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-r2-02-'));
    const storage = new AsyncStorage(join(dir, 'loom.sqlite'));
    const createdAt = new Date().toISOString();
    const manager = new AgentSyncManager(storage, {
      adapters: [adapter(createdAt)],
      intervalMs: 0,
    });
    try {
      await storage.waitUntilReady();
      await storage.create({
        id: LIVE_ID,
        sessionId: `unassigned-${LIVE_ID}`,
        createdAt,
        request: {
          model: 'claude-sonnet-4-5',
          messages: [{ role: 'user', content: 'Live prompt' }],
        },
        summary: {
          client: 'claude-code',
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
        },
      });
      await storage.complete(LIVE_ID, {
        status: 'complete',
        response: {
          messages: [{ role: 'assistant', content: 'Live reply' }],
          model: 'claude-sonnet-4-5',
          responseId: 'resp-r2-02',
          complete: true,
        },
        summary: {
          client: 'claude-code',
          responseId: 'resp-r2-02',
          complete: true,
        },
      });

      await manager.scan();
      const reconciled = await storage.list([SESSION_ID]);
      assert.equal(reconciled.length, 1);
      assert.equal(String(reconciled[0]?.id), LIVE_ID);
      assert.equal(await storage.get(TURN_ID), undefined);

      assert.equal(await storage.delete(LIVE_ID), true);
      assert.equal((await storage.list([SESSION_ID])).length, 0);

      await manager.scan({ force: true });
      const rescanned = await storage.list([SESSION_ID]);
      assert.equal(rescanned.length, 0);
      assert.equal(await storage.get(TURN_ID), undefined);
    } finally {
      await manager.stop();
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
