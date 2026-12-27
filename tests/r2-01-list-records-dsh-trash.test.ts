import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Storage } from '../src/storage.ts';

function addRecord(storage: Storage, id: string, sessionId: string): void {
  storage.create({
    id,
    sessionId,
    createdAt: '2026-12-21T00:00:00.000Z',
    request: { messages: [{ role: 'user', content: 'hello' }] },
    summary: { firstUser: 'hello', model: 'model-x' },
  });
  storage.complete(id, {
    status: 'complete',
    rawResponse: '',
    response: {
      model: 'model-x',
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      },
    },
    summary: { responseModel: 'model-x', complete: true },
  });
}

const baseAgentSource = {
  path: '/tmp/source/session.jsonl',
  dir: '/tmp/source',
  root: '/tmp',
  identity: 'identity-1',
  size: 100,
  mtimeMs: 1,
  cwd: '/workspace',
  sessionName: 'Agent session',
  firstUser: 'hello',
  origin: null,
  parentSession: null,
  lastModel: 'model-x',
  lastProvider: 'provider',
  updatedAt: '2026-12-21T00:00:00.000Z',
  replies: 1,
  inputTokens: 10,
  outputTokens: 5,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 15,
  truncated: false,
  warnings: [],
};

describe('R2-01 listRecords hides DSH/agent trash records', () => {
  for (const kind of ['dsh', 'agent'] as const) {
    it(`hides retained ${kind} trash records from active and global listings`, () => {
      const storage = new Storage(':memory:');
      try {
        const sessionId = `session-${kind}`;
        const recordId = `record-${kind}`;
        if (kind === 'dsh') {
          storage.upsertDshSource({
            ...baseAgentSource,
            id: 'dsh-source',
            sessionId,
            backend: 'jsonl',
          });
        } else {
          storage.upsertAgentSource({
            ...baseAgentSource,
            id: 'codex-source',
            agent: 'codex',
            sessionId,
            backend: 'jsonl',
            artifactKind: 'file',
          });
        }
        addRecord(storage, recordId, sessionId);

        const result = storage.deleteHomeSessions([{ sessionId, key: `session:${sessionId}` }]);
        assert.deepEqual(result.deleted, [sessionId]);
        assert.equal(storage.getTrashedSession({ sessionId })?.kind, kind);

        const page = storage.sessionRecordPage(sessionId);
        assert.equal(page.total, 0);
        assert.deepEqual(page.records, []);
        assert.deepEqual(
          storage.list([sessionId]).map((item) => item.id),
          [],
        );
        assert.deepEqual(
          storage.list().map((item) => item.id),
          [],
        );

        // Trash management paths explicitly opting into trash records still see the retained record.
        assert.deepEqual(
          storage.list([sessionId], false, undefined, true, true).map((item) => item.id),
          [recordId],
        );

        // Reopening a plain-deleted session grows its file: sync marks the source available again,
        // so the stale trash snapshot must stop hiding the now-active retained record.
        const revived = { ...baseAgentSource, identity: 'identity-2', size: 101, mtimeMs: 2 };
        if (kind === 'dsh') {
          storage.upsertDshSource({ ...revived, id: 'dsh-source', sessionId, backend: 'jsonl' });
        } else {
          storage.upsertAgentSource({
            ...revived,
            id: 'codex-source',
            agent: 'codex',
            sessionId,
            backend: 'jsonl',
            artifactKind: 'file',
          });
        }
        assert.deepEqual(
          storage.list([sessionId]).map((item) => item.id),
          [recordId],
        );
      } finally {
        storage.close();
      }
    });
  }
});
