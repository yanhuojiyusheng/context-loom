import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { AgentArtifact, AgentHistoryAdapter, CanonicalSession } from '../src/agent-history.ts';
import { buildTaggedProxyUrl } from '../src/agent-registry.ts';
import {
  archiveAndRemoveAgentDir,
  archiveAndRemoveAgentFile,
  removeArchivedAgentLocal,
  restoreArchivedAgentDir,
  restoreArchivedAgentFile,
} from '../src/agent-trash.ts';
import { createLoomServer } from '../src/server.ts';
import { jsonHash } from '../src/storage-codec.ts';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for condition');
}

test('agent-trash archives and restores single-file sessions safely with integrity and overwrite protection', async () => {
  const base = tempDir('loom-agent-trash-file-');
  const dataDir = join(base, 'data');
  const root = join(base, 'claude-projects');
  const projectDir = join(root, 'my-repo');
  mkdirSync(projectDir, { recursive: true });
  const filePath = join(projectDir, 'sess-1.jsonl');
  const originalContent = '{"type":"user","text":"hello"}\n{"type":"assistant","text":"world"}\n';
  writeFileSync(filePath, originalContent, 'utf8');
  chmodSync(filePath, 0o640);

  const resolvedRoot = await realpath(root);
  const info = statSync(filePath);

  try {
    // Reject locked files.
    await assert.rejects(
      archiveAndRemoveAgentFile({
        agent: 'claude-code',
        dataDir,
        roots: [root],
        resolvedRoot,
        filePath,
        checkLocked: async () => true,
      }),
      /currently active or locked/,
    );
    assert.equal(existsSync(filePath), true);

    // Reject symlinks (when platform allows creating file symlinks).
    const linkPath = join(projectDir, 'link.jsonl');
    let createdSymlink = false;
    try {
      symlinkSync(filePath, linkPath);
      createdSymlink = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
    if (createdSymlink) {
      await assert.rejects(
        archiveAndRemoveAgentFile({
          agent: 'claude-code',
          dataDir,
          roots: [root],
          resolvedRoot,
          filePath: linkPath,
        }),
        /not a regular claude-code session file/,
      );
      rmSync(linkPath);
    }

    // Archive and remove cleanly.
    const meta = await archiveAndRemoveAgentFile({
      agent: 'claude-code',
      dataDir,
      roots: [root],
      resolvedRoot,
      filePath,
      expectedIdentity: `${info.dev}:${info.ino}`,
    });
    assert.equal(meta.kind, 'file');
    assert.equal(meta.fileCount, 1);
    assert.equal(existsSync(filePath), false);

    // Restore back to original path.
    const restored = await restoreArchivedAgentFile({
      agent: 'claude-code',
      dataDir,
      roots: [root],
      resolvedRoot,
      filePath,
      archive: meta,
    });
    assert.equal(restored.fileCount, 1);
    assert.equal(readFileSync(filePath, 'utf8'), originalContent);

    // Refuse to overwrite an existing file at target path.
    await assert.rejects(
      restoreArchivedAgentFile({
        agent: 'claude-code',
        dataDir,
        roots: [root],
        resolvedRoot,
        filePath,
        archive: meta,
      }),
      /already exists at the original path/,
    );

    await removeArchivedAgentLocal(dataDir, 'claude-code', meta.archiveName);

    // Restore also succeeds when roots/filePath use a symlinked alias (like macOS /var or Windows 8.3 paths).
    const aliasRoot = join(base, 'claude-projects-alias');
    let createdDirLink = false;
    try {
      symlinkSync(root, aliasRoot, 'dir');
      createdDirLink = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
    if (createdDirLink) {
      const aliasFile = join(aliasRoot, 'my-repo', 'sess-1.jsonl');
      const aliasMeta = await archiveAndRemoveAgentFile({
        agent: 'claude-code',
        dataDir,
        roots: [aliasRoot],
        resolvedRoot,
        filePath: aliasFile,
      });
      assert.equal(existsSync(filePath), false);
      const aliasRestored = await restoreArchivedAgentFile({
        agent: 'claude-code',
        dataDir,
        roots: [aliasRoot],
        resolvedRoot,
        filePath: aliasFile,
        archive: aliasMeta,
      });
      assert.equal(aliasRestored.fileCount, 1);
      assert.equal(readFileSync(filePath, 'utf8'), originalContent);
      await removeArchivedAgentLocal(dataDir, 'claude-code', aliasMeta.archiveName);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('agent-trash archives and restores directory-based agent sessions cleanly', async () => {
  const base = tempDir('loom-agent-trash-dir-');
  const dataDir = join(base, 'data');
  const root = join(base, 'sessions');
  const sessionDir = join(root, 'proj', 'sess-dir-1');
  mkdirSync(join(sessionDir, 'sub'), { recursive: true });
  writeFileSync(join(sessionDir, 'events.jsonl'), '{"a":1}\n', 'utf8');
  writeFileSync(join(sessionDir, 'sub', 'meta.json'), '{"ok":true}\n', 'utf8');

  const resolvedRoot = await realpath(root);
  try {
    const meta = await archiveAndRemoveAgentDir({
      agent: 'opencode',
      dataDir,
      roots: [root],
      resolvedRoot,
      sessionDir,
    });
    assert.equal(meta.kind, 'dir');
    assert.equal(meta.fileCount, 2);
    assert.equal(existsSync(sessionDir), false);

    const restored = await restoreArchivedAgentDir({
      agent: 'opencode',
      dataDir,
      roots: [root],
      resolvedRoot,
      sessionDir,
      archive: meta,
    });
    assert.equal(restored.fileCount, 2);
    assert.equal(readFileSync(join(sessionDir, 'events.jsonl'), 'utf8'), '{"a":1}\n');
    assert.equal(readFileSync(join(sessionDir, 'sub', 'meta.json'), 'utf8'), '{"ok":true}\n');
    await removeArchivedAgentLocal(dataDir, 'opencode', meta.archiveName);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('AgentSyncManager reconciles unassigned tagged proxy captures with synced disk sessions and exposes /api/sync', async () => {
  const base = tempDir('loom-agent-sync-reconcile-');
  const dataDir = join(base, 'data');
  const claudeRoot = join(base, 'claude-sessions');
  mkdirSync(claudeRoot, { recursive: true });
  const sessionFile = join(claudeRoot, 'claude-sess-1.jsonl');
  writeFileSync(sessionFile, '{"v":1}\n', 'utf8');

  const upstream = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_reconcile_live_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Live reconciled reply' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 20, output_tokens: 8 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const sourceId = 'claude_mock_source_1';
  const sessionId = 'claude-sess-1';
  const mockClaudeAdapter: AgentHistoryAdapter = {
    agent: 'claude-code',
    sourceTag: 'claude-code-history',
    roots: [claudeRoot],
    async discover() {
      const resolvedRoot = await realpath(claudeRoot);
      const resolvedFile = await realpath(sessionFile);
      const st = statSync(resolvedFile);
      const artifact: AgentArtifact = {
        agent: 'claude-code',
        sourceId,
        backend: 'jsonl',
        artifactKind: 'file',
        root: claudeRoot,
        resolvedRoot,
        path: resolvedFile,
        dir: dirname(resolvedFile),
        sessionId,
        identity: `${st.dev}:${st.ino}`,
        size: st.size,
        mtimeMs: st.mtimeMs,
      };
      return { artifacts: [artifact], missingRoots: [] };
    },
    async parse(artifact): Promise<CanonicalSession> {
      const t1CreatedAt = new Date().toISOString();
      const t2CreatedAt = new Date(Date.now() + 1000).toISOString();
      const t1Messages = [{ role: 'user', content: 'Live prompt from wrap' }];
      const t2Messages = [
        { role: 'user', content: 'Live prompt from wrap' },
        { role: 'assistant', content: 'Live reconciled reply' },
        { role: 'user', content: 'Follow-up offline turn' },
      ];
      return {
        agent: 'claude-code',
        sourceId: artifact.sourceId,
        sessionId,
        backend: 'jsonl',
        artifactKind: 'file',
        path: artifact.path,
        dir: artifact.dir,
        root: artifact.resolvedRoot,
        identity: artifact.identity,
        size: artifact.size,
        mtimeMs: artifact.mtimeMs,
        cwd: '/tmp/claude-project',
        sessionName: 'Reconcile Demo',
        firstUser: 'Live prompt from wrap',
        origin: null,
        parentSession: null,
        lastModel: 'claude-sonnet-4-5',
        lastProvider: 'anthropic',
        updatedAt: t2CreatedAt,
        replies: 2,
        inputTokens: 50,
        outputTokens: 18,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 68,
        truncated: false,
        warnings: [],
        turns: [
          {
            id: deterministicUuid('claude-turn-1'),
            agent: 'claude-code',
            sourceId: artifact.sourceId,
            sessionId,
            seq: 1,
            turn: 1,
            step: 1,
            createdAt: t1CreatedAt,
            contentHash: 'hash-turn-1',
            unitHashes: { messages: t1Messages.map((m) => jsonHash(JSON.stringify(m))), tools: [] },
            request: {
              model: 'claude-sonnet-4-5',
              messages: t1Messages,
            },
            response: {
              messages: [{ role: 'assistant', content: 'Live reconciled reply' }],
              model: 'claude-sonnet-4-5',
              responseId: 'msg_reconcile_live_1',
              usage: { input_tokens: 20, output_tokens: 8 },
              complete: true,
              parseError: false,
              upstreamError: null,
            },
            status: 'complete',
            summary: {
              source: 'claude-code-history',
              client: 'claude-code',
              provider: 'anthropic',
              responseId: 'msg_reconcile_live_1',
              responseModel: 'claude-sonnet-4-5',
              usage: { input_tokens: 20, output_tokens: 8 },
              agentHistory: { contentHash: 'hash-turn-1' },
            },
          },
          {
            id: deterministicUuid('claude-turn-2'),
            agent: 'claude-code',
            sourceId: artifact.sourceId,
            sessionId,
            seq: 2,
            turn: 2,
            step: 1,
            createdAt: t2CreatedAt,
            contentHash: 'hash-turn-2',
            unitHashes: { messages: t2Messages.map((m) => jsonHash(JSON.stringify(m))), tools: [] },
            request: {
              model: 'claude-sonnet-4-5',
              messages: t2Messages,
            },
            response: {
              messages: [{ role: 'assistant', content: 'Historical disk reply' }],
              model: 'claude-sonnet-4-5',
              responseId: 'msg_disk_only_2',
              usage: { input_tokens: 30, output_tokens: 10 },
              complete: true,
              parseError: false,
              upstreamError: null,
            },
            status: 'complete',
            summary: {
              source: 'claude-code-history',
              client: 'claude-code',
              provider: 'anthropic',
              responseId: 'msg_disk_only_2',
              responseModel: 'claude-sonnet-4-5',
              usage: { input_tokens: 30, output_tokens: 10 },
              agentHistory: { contentHash: 'hash-turn-2' },
            },
          },
        ],
      };
    },
  };

  const loomServer = createLoomServer({
    dataDir,
    agentAdapters: [mockClaudeAdapter],
  });
  await loomServer.ready();
  await new Promise<void>((resolve) => loomServer.listen(0, '127.0.0.1', resolve));
  const loomUrl = `http://127.0.0.1:${(loomServer.address() as AddressInfo).port}`;

  try {
    // 1. Send a tagged Claude Code request without x-loom-session (creates unassigned-<id>).
    const proxyBase = buildTaggedProxyUrl(loomUrl, 'claude-code', upstreamUrl);
    const proxyRes = await fetch(`${proxyBase}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-5',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'Live prompt from wrap' }],
      }),
    });
    assert.equal(proxyRes.status, 200);
    const liveRecordId = proxyRes.headers.get('x-loom-record-id');
    assert.ok(liveRecordId);
    await proxyRes.json();

    // Wait for the unassigned live capture to settle on disk.
    await waitFor(async () => {
      const res = await fetch(`${loomUrl}/api/requests`);
      const items = (await res.json()) as Array<{
        id: string;
        sessionId: string;
        complete?: boolean;
      }>;
      const found = items.find((item) => item.id === liveRecordId && item.complete);
      if (found && found.sessionId === `unassigned-${liveRecordId}`) return found;
      return undefined;
    });

    // 2. Check GET /api/sync lists both dsh and claude-code adapters.
    const statusRes = await fetch(`${loomUrl}/api/sync`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as {
      pi: { phase: string };
      agents: Record<string, { phase: string }>;
    };
    assert.ok(statusBody.pi);
    assert.ok(statusBody.agents.dsh);
    assert.ok(statusBody.agents['claude-code']);

    // 3. Trigger POST /api/sync for claude-code.
    const syncRes = await fetch(`${loomUrl}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude-code', force: true }),
    });
    assert.equal(syncRes.status, 200);
    const syncBody = (await syncRes.json()) as {
      ok: boolean;
      agent: string;
      state: { phase: string; completed: number; failed: number };
    };
    assert.equal(syncBody.ok, true);
    assert.equal(syncBody.agent, 'claude-code');
    assert.equal(syncBody.state.phase, 'idle');
    assert.equal(syncBody.state.completed, 1);
    assert.equal(syncBody.state.failed, 0);

    // 4. Verify live capture was re-attributed from unassigned-<id> to claude-sess-1 without duplication!
    const allRes = await fetch(`${loomUrl}/api/requests`);
    const allRecords = (await allRes.json()) as Array<{
      id: string;
      sessionId: string;
      source?: string;
      client?: string;
    }>;
    assert.equal(allRecords.length, 2);
    assert.equal(
      allRecords.some((item) => item.sessionId.startsWith('unassigned-')),
      false,
    );
    const liveRec = allRecords.find((item) => item.id === liveRecordId);
    assert.ok(liveRec);
    assert.equal(liveRec.sessionId, sessionId);
    assert.equal(liveRec.client, 'claude-code');
    assert.equal(liveRec.source, undefined);

    const diskRec = allRecords.find((item) => item.id === deterministicUuid('claude-turn-2'));
    assert.ok(diskRec);
    assert.equal(diskRec.sessionId, sessionId);
    assert.equal(diskRec.source, 'claude-code-history');
    assert.equal(diskRec.client, 'claude-code');
  } finally {
    loomServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      loomServer.close((err) => (err ? reject(err) : resolve())),
    );
    await loomServer.shutdown();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(base, { recursive: true, force: true });
  }
});

test('unified Home Agent filter, Settings agentRoots, and archiveLocalFiles Trash delete/restore/purge work for generic adapters', async () => {
  const base = tempDir('loom-agent-home-trash-');
  const dataDir = join(base, 'data');
  const claudeRoot = join(base, 'claude-projects');
  const projDir = join(claudeRoot, 'demo-project');
  mkdirSync(projDir, { recursive: true });
  const sessionId = 'claude-trash-sess-1';
  const sessionFile = join(projDir, `${sessionId}.jsonl`);
  const rawFileContent = '{"role":"user","content":"Archive me safely"}\n';
  writeFileSync(sessionFile, rawFileContent, 'utf8');

  const sourceId = 'claude_trash_source_1';
  const mockClaudeAdapter: AgentHistoryAdapter = {
    agent: 'claude-code',
    sourceTag: 'claude-code-history',
    roots: [claudeRoot],
    async discover() {
      if (!existsSync(sessionFile)) return { artifacts: [], missingRoots: [] };
      const resolvedRoot = await realpath(claudeRoot);
      const resolvedFile = await realpath(sessionFile);
      const st = statSync(resolvedFile);
      return {
        artifacts: [
          {
            agent: 'claude-code',
            sourceId,
            backend: 'jsonl',
            artifactKind: 'file',
            root: claudeRoot,
            resolvedRoot,
            path: resolvedFile,
            dir: dirname(resolvedFile),
            sessionId,
            identity: `${st.dev}:${st.ino}`,
            size: st.size,
            mtimeMs: st.mtimeMs,
          },
        ],
        missingRoots: [],
      };
    },
    async parse(artifact): Promise<CanonicalSession> {
      const nowIso = new Date().toISOString();
      const msgs = [{ role: 'user', content: 'Archive me safely' }];
      return {
        agent: 'claude-code',
        sourceId: artifact.sourceId,
        sessionId,
        backend: 'jsonl',
        artifactKind: 'file',
        path: artifact.path,
        dir: artifact.dir,
        root: artifact.resolvedRoot,
        identity: artifact.identity,
        size: artifact.size,
        mtimeMs: artifact.mtimeMs,
        cwd: '/tmp/claude-demo',
        sessionName: 'Claude Archive Demo',
        firstUser: 'Archive me safely',
        origin: null,
        parentSession: null,
        lastModel: 'claude-sonnet-4-5',
        lastProvider: 'anthropic',
        updatedAt: nowIso,
        replies: 1,
        inputTokens: 15,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 20,
        truncated: false,
        warnings: [],
        turns: [
          {
            id: deterministicUuid('claude-trash-turn-1'),
            agent: 'claude-code',
            sourceId: artifact.sourceId,
            sessionId,
            seq: 1,
            turn: 1,
            step: 1,
            createdAt: nowIso,
            contentHash: 'hash-trash-1',
            unitHashes: { messages: msgs.map((m) => jsonHash(JSON.stringify(m))), tools: [] },
            request: { model: 'claude-sonnet-4-5', messages: msgs },
            response: {
              messages: [{ role: 'assistant', content: 'Archived reply' }],
              model: 'claude-sonnet-4-5',
              responseId: 'msg_trash_1',
              usage: { input_tokens: 15, output_tokens: 5 },
              complete: true,
              parseError: false,
              upstreamError: null,
            },
            status: 'complete',
            summary: {
              source: 'claude-code-history',
              client: 'claude-code',
              provider: 'anthropic',
              responseId: 'msg_trash_1',
              responseModel: 'claude-sonnet-4-5',
              usage: { input_tokens: 15, output_tokens: 5 },
              agentHistory: { contentHash: 'hash-trash-1' },
            },
          },
        ],
      };
    },
    async archiveLocal(opts) {
      return archiveAndRemoveAgentFile({
        agent: 'claude-code',
        dataDir: opts.dataDir,
        roots: [claudeRoot],
        resolvedRoot: opts.resolvedRoot,
        filePath: opts.targetPath,
        expectedIdentity: opts.expectedIdentity ?? null,
      });
    },
    async restoreLocal(opts) {
      return restoreArchivedAgentFile({
        agent: 'claude-code',
        dataDir: opts.dataDir,
        roots: [claudeRoot],
        resolvedRoot: opts.resolvedRoot,
        filePath: opts.targetPath,
        archive: opts.archive,
      });
    },
    async removeArchive(targetDataDir, archiveName) {
      await removeArchivedAgentLocal(targetDataDir, 'claude-code', archiveName);
    },
  };

  const loomServer = createLoomServer({
    dataDir,
    agentAdapters: [mockClaudeAdapter],
  });
  await loomServer.ready();
  await new Promise<void>((resolve) => loomServer.listen(0, '127.0.0.1', resolve));
  const loomUrl = `http://127.0.0.1:${(loomServer.address() as AddressInfo).port}`;

  try {
    // 1. Sync Claude session and verify Settings info.agentRoots.
    const syncRes = await fetch(`${loomUrl}/api/sync`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'claude-code', force: true }),
    });
    assert.equal(syncRes.status, 200);

    const settingsRes = await fetch(`${loomUrl}/api/settings`);
    assert.equal(settingsRes.status, 200);
    const settingsBody = (await settingsRes.json()) as {
      info?: { agentRoots?: Record<string, string[]> };
    };
    assert.deepEqual(settingsBody.info?.agentRoots?.['claude-code'], [claudeRoot]);

    // 2. Verify Home Agent filter matches claude-code and excludes dsh.
    const claudeRows = await waitFor(async () => {
      const res = await fetch(`${loomUrl}/api/home/sessions?format=summary&agent=claude-code`);
      const body = (await res.json()) as {
        rows: Array<{
          key: string;
          sessionId: string;
          client?: string;
          agentSource?: { agent: string; artifactKind: string };
        }>;
      };
      return body.rows.length === 1 ? body.rows : undefined;
    });
    assert.equal(claudeRows[0]?.sessionId, sessionId);
    assert.equal(claudeRows[0]?.client, 'claude-code');
    assert.equal(claudeRows[0]?.agentSource?.agent, 'claude-code');
    assert.equal(claudeRows[0]?.agentSource?.artifactKind, 'file');

    const dshOnly = (await (
      await fetch(`${loomUrl}/api/home/sessions?format=summary&agent=dsh`)
    ).json()) as { rows: unknown[] };
    assert.equal(dshOnly.rows.length, 0);

    // 3. Delete with unified archiveLocalFiles: true -> archives and removes local .jsonl file.
    const delRes = await fetch(`${loomUrl}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ key: `session:${sessionId}`, sessionId, sourceId: null }],
        archiveLocalFiles: true,
      }),
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { ok: boolean; archivedAgentCount: number };
    assert.equal(delBody.ok, true);
    assert.equal(delBody.archivedAgentCount, 1);
    assert.equal(existsSync(sessionFile), false);

    // Verify Trash row carries localFileArchived and trashKind='agent'.
    const trashBody = (await (
      await fetch(`${loomUrl}/api/home/sessions?format=summary&view=trash&agent=claude-code`)
    ).json()) as {
      rows: Array<{
        key: string;
        trashKind?: string;
        localFileArchived?: { kind: string; archiveName: string };
      }>;
    };
    assert.equal(trashBody.rows.length, 1);
    assert.equal(trashBody.rows[0]?.trashKind, 'agent');
    assert.equal(trashBody.rows[0]?.localFileArchived?.kind, 'file');

    // 4. Restore from Trash -> restores .jsonl file byte-identically and re-syncs back to Active.
    const restoreRes = await fetch(`${loomUrl}/api/home/sessions/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: `session:${sessionId}` }),
    });
    assert.equal(restoreRes.status, 200);
    const restoreBody = (await restoreRes.json()) as {
      ok: boolean;
      kind: string;
      agent: string;
      localFileRestored?: boolean;
    };
    assert.equal(restoreBody.ok, true);
    assert.equal(restoreBody.kind, 'agent');
    assert.equal(restoreBody.agent, 'claude-code');
    assert.equal(restoreBody.localFileRestored, true);
    assert.equal(existsSync(sessionFile), true);
    assert.equal(readFileSync(sessionFile, 'utf8'), rawFileContent);

    const activeAfterRestore = (await (
      await fetch(`${loomUrl}/api/home/sessions?format=summary&agent=claude-code`)
    ).json()) as { rows: Array<{ sessionId: string }> };
    assert.equal(activeAfterRestore.rows.length, 1);
    assert.equal(activeAfterRestore.rows[0]?.sessionId, sessionId);

    // 5. Delete again and purge permanently -> archive removed cleanly.
    const delRes2 = await fetch(`${loomUrl}/api/home/sessions/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ key: `session:${sessionId}`, sessionId, sourceId: null }],
        archiveLocalFiles: true,
      }),
    });
    assert.equal(delRes2.status, 200);
    assert.equal(existsSync(sessionFile), false);

    const trashBeforePurge = (await (
      await fetch(`${loomUrl}/api/home/sessions?format=summary&view=trash&agent=claude-code`)
    ).json()) as {
      rows: Array<{ localFileArchived?: { archiveName: string } }>;
    };
    const archiveName = trashBeforePurge.rows[0]?.localFileArchived?.archiveName;
    assert.ok(archiveName);
    const archiveDiskPath = join(dataDir, 'agent-trash', 'claude-code', archiveName);
    assert.equal(existsSync(archiveDiskPath), true);

    const purgeRes = await fetch(`${loomUrl}/api/home/sessions/purge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessions: [{ key: `session:${sessionId}`, sessionId, sourceId: null }],
      }),
    });
    assert.equal(purgeRes.status, 200);
    assert.equal(existsSync(archiveDiskPath), false);
  } finally {
    loomServer.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      loomServer.close((err) => (err ? reject(err) : resolve())),
    );
    await loomServer.shutdown();
    rmSync(base, { recursive: true, force: true });
  }
});
