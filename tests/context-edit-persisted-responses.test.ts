import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  type ContextAnchor,
  type ContextEditPlan,
  previewContextEdit,
} from '../src/context-edit.ts';
import type { PiNativeContext } from '../src/pi-current.ts';
import { piCurrentRequest } from '../src/pi-current-context.ts';
import { createLoomServer } from '../src/server.ts';

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  return `http://127.0.0.1:${address.port}`;
}

async function closeLoom(loom: ReturnType<typeof createLoomServer>) {
  loom.closeAllConnections();
  await new Promise<void>((resolve) => loom.close(() => resolve()));
  await loom.shutdown(5000);
}

async function waitRecord(base: string, id: string) {
  for (let i = 0; i < 200; i++) {
    const res = await fetch(`${base}/api/requests/${id}`);
    if (res.status === 200) {
      const data = (await res.json()) as Record<string, unknown>;
      if (data.complete === true) return data;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for record ${id}`);
}

for (const stream of [false, true]) {
  test(`persisted Responses latest baseline restores reasoning and unknown item semantics (${stream ? 'SSE' : 'JSON'})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'loom-persisted-responses-'));
    const receivedBodies: Record<string, unknown>[] = [];
    const reasoningItem = {
      type: 'reasoning',
      id: 'rs_1',
      summary: [{ type: 'summary_text', text: 'secret thoughts' }],
    };
    const unknownItem = {
      type: 'web_search_call',
      id: 'ws_1',
      status: 'completed',
      action: { type: 'search', query: 'loom' },
    };
    const assistantItem = {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'answer 1', annotations: [] }],
    };
    const responseOutput = [reasoningItem, unknownItem, assistantItem];
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
          string,
          unknown
        >;
        receivedBodies.push(parsed);
        if (receivedBodies.length === 1) {
          if (stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const events = [
              {
                type: 'response.created',
                response: { id: 'resp-1', model: 'test-model', status: 'in_progress' },
              },
              ...responseOutput.map((item, output_index) => ({
                type: 'response.output_item.done',
                output_index,
                item,
              })),
              {
                type: 'response.completed',
                response: {
                  id: 'resp-1',
                  model: 'test-model',
                  status: 'completed',
                  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
                },
              },
            ];
            for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
            res.end('data: [DONE]\n\n');
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'resp-1',
                object: 'response',
                model: 'test-model',
                status: 'completed',
                output: responseOutput,
                usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
              }),
            );
          }
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `resp-${receivedBodies.length}`,
            object: 'response',
            model: 'test-model',
            status: 'completed',
            output: [
              {
                type: 'message',
                id: `msg-${receivedBodies.length}`,
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'ok', annotations: [] }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
          }),
        );
      });
    });
    let loom = createLoomServer({ dataDir: dir });
    const sessionId = 'persisted-responses-session';
    const firstPayload = {
      model: 'test-model',
      stream,
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] }],
    };
    const followupPayload = {
      model: 'test-model',
      stream: false,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] },
        reasoningItem,
        unknownItem,
        assistantItem,
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u2' }] },
      ],
    };
    try {
      await loom.ready();
      const upstreamBase = await listen(upstream);
      let loomBase = await listen(loom);
      const proxyUrl = () => `${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/responses`;
      const send = async (payload: Record<string, unknown>) => {
        const res = await fetch(proxyUrl(), {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 200);
        await res.text();
        const id = res.headers.get('x-loom-record-id') ?? '';
        assert.ok(id);
        return id;
      };

      const firstRecord = await send(firstPayload);
      await waitRecord(loomBase, firstRecord);
      assert.equal(receivedBodies.length, 1);

      // Reopen from disk so no in-memory WeakSet state can survive from the original request.
      await closeLoom(loom);
      loom = createLoomServer({ dataDir: dir });
      await loom.ready();
      loomBase = await listen(loom);

      const editRes = await fetch(
        `${loomBase}/api/sessions/${sessionId}/context-edit?source=latest`,
      );
      assert.equal(editRes.status, 200);
      const edit = (await editRes.json()) as {
        preview: {
          baselineSource: string;
          items: Array<{
            anchor: ContextAnchor;
            originalText: string;
            status?: string;
            effectiveText?: string;
          }>;
        };
      };
      assert.equal(edit.preview.baselineSource, 'latest-request');
      assert.equal(edit.preview.items.length, 4);
      const reasoningAnchor = edit.preview.items[1]?.anchor;
      const unknownAnchor = edit.preview.items[2]?.anchor;
      const assistantAnchor = edit.preview.items[3]?.anchor;
      assert(reasoningAnchor && unknownAnchor && assistantAnchor);

      const putPlan = async (plan: ContextEditPlan) => {
        const res = await fetch(
          `${loomBase}/api/sessions/${sessionId}/context-edit?source=latest`,
          {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ plan, apply: true }),
          },
        );
        assert.equal(res.status, 200);
        return (await res.json()) as {
          preview: {
            changedCount: number;
            deletedCount: number;
            modifiedCount: number;
            placeholderCount: number;
            strippedReasoningCount: number;
            earliestChangedIndex: number | null;
            items: Array<{ status?: string; effectiveText?: string }>;
          };
        };
      };
      const sendFollowup = async () => {
        const recordId = await send(followupPayload);
        const detail = (await waitRecord(loomBase, recordId)) as {
          forwardedSame: boolean;
          contextEdit: {
            changed: boolean;
            matchedOps: number;
            unmatchedOps: number;
            deletedCount: number;
            modifiedCount: number;
            placeholderCount: number;
            strippedReasoningCount: number;
            insertedCount: number;
            earliestChangedIndex: number | null;
          };
        };
        const nativeRes = await fetch(`${loomBase}/api/requests/${recordId}?native=1`);
        assert.equal(nativeRes.status, 200);
        const native = (await nativeRes.json()) as {
          request: { input: unknown };
          forwardedRequest: { input: unknown };
        };
        return { detail, native };
      };

      for (const text of ['', 'REPLACED']) {
        const putBody = await putPlan({
          presetIds: [],
          ops: [
            {
              id: `replace-unknown-${text || 'empty'}`,
              op: 'replace_text',
              anchor: unknownAnchor,
              text,
            },
          ],
        });
        assert.equal(putBody.preview.changedCount, 0);
        assert.equal(putBody.preview.deletedCount, 0);
        assert.equal(putBody.preview.modifiedCount, 0);
        assert.equal(putBody.preview.placeholderCount, 0);
        assert.equal(putBody.preview.strippedReasoningCount, 0);
        assert.equal(putBody.preview.earliestChangedIndex, null);

        const { detail, native } = await sendFollowup();
        assert.equal(receivedBodies.at(-1)?.input !== undefined, true);
        assert.deepEqual(receivedBodies.at(-1)?.input, followupPayload.input);
        assert.equal(detail.forwardedSame, true);
        assert.equal(detail.contextEdit.changed, false);
        assert.equal(detail.contextEdit.matchedOps, 1);
        assert.equal(detail.contextEdit.unmatchedOps, 0);
        assert.equal(detail.contextEdit.deletedCount, 0);
        assert.equal(detail.contextEdit.modifiedCount, 0);
        assert.equal(detail.contextEdit.placeholderCount, 0);
        assert.equal(detail.contextEdit.strippedReasoningCount, 0);
        assert.equal(detail.contextEdit.insertedCount, 0);
        assert.equal(detail.contextEdit.earliestChangedIndex, null);
        assert.deepEqual(native.request.input, followupPayload.input);
        assert.deepEqual(native.forwardedRequest.input, followupPayload.input);
      }

      for (const text of [undefined, 'PLACEHOLDER'] as const) {
        const placeholderPut = await putPlan({
          presetIds: [],
          ops: [
            {
              id: `placeholder-unknown-${text === undefined ? 'default' : 'text'}`,
              op: 'placeholder',
              anchor: unknownAnchor,
              ...(text !== undefined ? { text } : {}),
            },
          ],
        });
        assert.equal(placeholderPut.preview.changedCount, 0);
        assert.equal(placeholderPut.preview.deletedCount, 0);
        assert.equal(placeholderPut.preview.modifiedCount, 0);
        assert.equal(placeholderPut.preview.placeholderCount, 0);
        assert.equal(placeholderPut.preview.strippedReasoningCount, 0);
        assert.equal(placeholderPut.preview.earliestChangedIndex, null);
        assert.equal(placeholderPut.preview.items[2]?.status ?? 'unchanged', 'unchanged');

        const { detail, native } = await sendFollowup();
        assert.deepEqual(receivedBodies.at(-1)?.input, followupPayload.input);
        assert.equal(detail.forwardedSame, true);
        assert.equal(detail.contextEdit.changed, false);
        assert.equal(detail.contextEdit.matchedOps, 1);
        assert.equal(detail.contextEdit.unmatchedOps, 0);
        assert.equal(detail.contextEdit.deletedCount, 0);
        assert.equal(detail.contextEdit.modifiedCount, 0);
        assert.equal(detail.contextEdit.placeholderCount, 0);
        assert.equal(detail.contextEdit.strippedReasoningCount, 0);
        assert.equal(detail.contextEdit.insertedCount, 0);
        assert.equal(detail.contextEdit.earliestChangedIndex, null);
        assert.deepEqual(native.request.input, followupPayload.input);
        assert.deepEqual(native.forwardedRequest.input, followupPayload.input);
      }

      const stripPut = await putPlan({
        presetIds: [],
        ops: [{ id: 'strip-reasoning', op: 'strip_reasoning', anchor: reasoningAnchor }],
      });
      assert.equal(stripPut.preview.changedCount, 1);
      assert.equal(stripPut.preview.deletedCount, 0);
      assert.equal(stripPut.preview.modifiedCount, 0);
      assert.equal(stripPut.preview.placeholderCount, 0);
      assert.equal(stripPut.preview.strippedReasoningCount, 1);
      assert.equal(stripPut.preview.earliestChangedIndex, 1);
      assert.equal(stripPut.preview.items[1]?.status, 'reasoning-stripped');
      const strippedInput = [
        followupPayload.input[0],
        unknownItem,
        assistantItem,
        followupPayload.input[4],
      ];
      {
        const { detail, native } = await sendFollowup();
        assert.deepEqual(receivedBodies.at(-1)?.input, strippedInput);
        assert.equal(detail.forwardedSame, false);
        assert.equal(detail.contextEdit.changed, true);
        assert.equal(detail.contextEdit.matchedOps, 1);
        assert.equal(detail.contextEdit.unmatchedOps, 0);
        assert.equal(detail.contextEdit.deletedCount, 0);
        assert.equal(detail.contextEdit.modifiedCount, 0);
        assert.equal(detail.contextEdit.placeholderCount, 0);
        assert.equal(detail.contextEdit.strippedReasoningCount, 1);
        assert.equal(detail.contextEdit.insertedCount, 0);
        assert.equal(
          detail.contextEdit.earliestChangedIndex,
          stripPut.preview.earliestChangedIndex,
        );
        assert.deepEqual(native.request.input, followupPayload.input);
        assert.deepEqual(native.forwardedRequest.input, strippedInput);
      }

      const replacePut = await putPlan({
        presetIds: [],
        ops: [
          { id: 'replace-answer', op: 'replace_text', anchor: assistantAnchor, text: 'REPLACED' },
        ],
      });
      assert.equal(replacePut.preview.changedCount, 1);
      assert.equal(replacePut.preview.deletedCount, 0);
      assert.equal(replacePut.preview.modifiedCount, 1);
      assert.equal(replacePut.preview.placeholderCount, 0);
      assert.equal(replacePut.preview.strippedReasoningCount, 0);
      assert.equal(replacePut.preview.earliestChangedIndex, 3);
      assert.equal(replacePut.preview.items[3]?.status, 'modified');
      assert.equal(replacePut.preview.items[3]?.effectiveText, 'REPLACED');
      const replacedAssistantItem = {
        ...assistantItem,
        content: [{ ...assistantItem.content[0], text: 'REPLACED' }],
      };
      const replacedInput = [
        followupPayload.input[0],
        reasoningItem,
        unknownItem,
        replacedAssistantItem,
        followupPayload.input[4],
      ];
      {
        const { detail, native } = await sendFollowup();
        assert.deepEqual(receivedBodies.at(-1)?.input, replacedInput);
        assert.equal(detail.forwardedSame, false);
        assert.equal(detail.contextEdit.changed, true);
        assert.equal(detail.contextEdit.matchedOps, 1);
        assert.equal(detail.contextEdit.unmatchedOps, 0);
        assert.equal(detail.contextEdit.deletedCount, 0);
        assert.equal(detail.contextEdit.modifiedCount, 1);
        assert.equal(detail.contextEdit.placeholderCount, 0);
        assert.equal(detail.contextEdit.strippedReasoningCount, 0);
        assert.equal(detail.contextEdit.insertedCount, 0);
        assert.equal(
          detail.contextEdit.earliestChangedIndex,
          replacePut.preview.earliestChangedIndex,
        );
        assert.deepEqual(native.request.input, followupPayload.input);
        assert.deepEqual(native.forwardedRequest.input, replacedInput);
      }
    } finally {
      await closeLoom(loom).catch(() => {});
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('persisted legacy draft with composite Pi anchor counts reasoning-only strip as stripped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-persisted-legacy-strip-'));
  const receivedBodies: Record<string, unknown>[] = [];
  const reasoningItem = {
    type: 'reasoning',
    id: 'rs_1',
    summary: [{ type: 'summary_text', text: 'secret thoughts' }],
  };
  const functionCallItem = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_1',
    name: 'bash',
    arguments: '{}',
  };
  const functionCallOutputItem = {
    type: 'function_call_output',
    call_id: 'call_1',
    output: 'out',
  };
  const userMessage = (text: string) => ({
    type: 'message',
    role: 'user',
    content: [{ type: 'input_text', text }],
  });
  const payload = {
    model: 'test-model',
    stream: false,
    input: [
      userMessage('u1'),
      reasoningItem,
      userMessage('u2'),
      functionCallItem,
      functionCallOutputItem,
      userMessage('u3'),
    ],
  };
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `resp-${receivedBodies.length}`,
          object: 'response',
          model: 'test-model',
          status: 'completed',
          output: [
            {
              type: 'message',
              id: `msg-${receivedBodies.length}`,
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'ok', annotations: [] }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        }),
      );
    });
  });
  let loom = createLoomServer({ dataDir: dir });
  const sessionId = 'legacy-composite-strip-session';
  try {
    await loom.ready();
    const upstreamBase = await listen(upstream);
    let loomBase = await listen(loom);
    const proxyUrl = () => `${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/responses`;
    const send = async () => {
      const res = await fetch(proxyUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 200);
      await res.text();
      const id = res.headers.get('x-loom-record-id') ?? '';
      assert.ok(id);
      return id;
    };

    const firstRecord = await send();
    await waitRecord(loomBase, firstRecord);
    assert.equal(receivedBodies.length, 1);

    const previewRes = await fetch(
      `${loomBase}/api/sessions/${sessionId}/context-edit?source=latest`,
    );
    assert.equal(previewRes.status, 200);
    const edit = (await previewRes.json()) as {
      preview: {
        baselineSource: string;
        items: Array<{ anchor: ContextAnchor; originalText: string }>;
      };
    };
    assert.equal(edit.preview.baselineSource, 'latest-request');
    const reasoningView = edit.preview.items.find(
      (item) =>
        item.anchor.kind === 'message' &&
        item.anchor.role === 'assistant' &&
        item.originalText === '',
    );
    assert(reasoningView);
    const legacyReasoningAnchor = { ...reasoningView.anchor } as Record<string, unknown>;
    delete legacyReasoningAnchor.baseline;
    const legacyPlan = {
      presetIds: [],
      ops: [
        {
          id: 'strip-legacy-reasoning',
          op: 'strip_reasoning',
          anchor: legacyReasoningAnchor,
        },
        {
          id: 'keep-legacy-call',
          op: 'keep',
          anchor: { kind: 'tool_call', callId: 'call_1|fc_1' },
        },
      ],
    };

    await closeLoom(loom);
    const db = new DatabaseSync(join(dir, 'loom.sqlite'));
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO context_edits
         (session_id, enabled, draft_json, active_json, draft_revision, active_revision, updated_at, applied_at)
       VALUES (?, 1, ?, ?, 1, 1, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         enabled = 1,
         draft_json = excluded.draft_json,
         active_json = excluded.active_json,
         draft_revision = excluded.draft_revision,
         active_revision = excluded.active_revision,
         updated_at = excluded.updated_at,
         applied_at = excluded.applied_at`,
    ).run(sessionId, JSON.stringify(legacyPlan), JSON.stringify(legacyPlan), now, now);
    db.close();

    loom = createLoomServer({ dataDir: dir });
    await loom.ready();
    loomBase = await listen(loom);
    const latestRes = await fetch(
      `${loomBase}/api/sessions/${sessionId}/context-edit?source=latest`,
    );
    assert.equal(latestRes.status, 200);
    const latest = (await latestRes.json()) as {
      preview: {
        baselineSource: string;
        deletedCount: number;
        modifiedCount: number;
        placeholderCount: number;
        strippedReasoningCount: number;
        items: Array<{ status?: string }>;
      };
    };
    assert.equal(latest.preview.baselineSource, 'latest-request');
    assert.equal(latest.preview.deletedCount, 0);
    assert.equal(latest.preview.modifiedCount, 0);
    assert.equal(latest.preview.placeholderCount, 0);
    assert.equal(latest.preview.strippedReasoningCount, 1);
    assert.equal(
      latest.preview.items.filter((item) => item.status === 'reasoning-stripped').length,
      1,
    );

    const recordId = await send();
    const detail = (await waitRecord(loomBase, recordId)) as {
      forwardedSame: boolean;
      contextEdit: {
        changed: boolean;
        matchedOps: number;
        unmatchedOps: number;
        deletedCount: number;
        modifiedCount: number;
        placeholderCount: number;
        strippedReasoningCount: number;
        insertedCount: number;
        earliestChangedIndex: number | null;
      };
    };
    const expectedInput = [
      payload.input[0],
      payload.input[2],
      payload.input[3],
      payload.input[4],
      payload.input[5],
    ];
    assert.deepEqual(receivedBodies.at(-1)?.input, expectedInput);
    assert.equal(detail.forwardedSame, false);
    assert.equal(detail.contextEdit.changed, true);
    assert.equal(detail.contextEdit.matchedOps, 2);
    assert.equal(detail.contextEdit.unmatchedOps, 0);
    assert.equal(detail.contextEdit.deletedCount, 0);
    assert.equal(detail.contextEdit.modifiedCount, 0);
    assert.equal(detail.contextEdit.placeholderCount, 0);
    assert.equal(detail.contextEdit.strippedReasoningCount, 1);
    assert.equal(detail.contextEdit.insertedCount, 0);
    assert.equal(detail.contextEdit.earliestChangedIndex, 1);
  } finally {
    await closeLoom(loom).catch(() => {});
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

const groupedUser = (text: string) => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text }],
});
const groupedReasoning = {
  type: 'reasoning',
  id: 'rs_1',
  summary: [{ type: 'summary_text', text: 'plan' }],
};
const groupedAssistant = (text: string) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text }],
});
const toolCallItem = (callId: string, itemId?: string) => ({
  type: 'function_call',
  ...(itemId ? { id: itemId } : {}),
  call_id: callId,
  name: 'bash',
  arguments: '{}',
});
const toolOutputItem = (callId: string) => ({
  type: 'function_call_output',
  call_id: callId,
  output: `out-${callId}`,
});

function piCurrentMarkerOp(): ContextEditPlan['ops'][number] {
  return {
    id: 'pi-current-marker',
    op: 'keep',
    anchor: {
      kind: 'message',
      role: 'assistant',
      contentHash: 'deadbeef',
      occurrence: 0,
      baseline: 'pi-current',
    },
  };
}

async function startGroupedFallbackHarness() {
  const dir = await mkdtemp(join(tmpdir(), 'loom-grouped-fallback-'));
  const receivedBodies: Record<string, unknown>[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url?.includes('/messages')) {
        res.end(
          JSON.stringify({
            id: `msg-${receivedBodies.length}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-test',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 1 },
          }),
        );
        return;
      }
      if (req.url?.includes('/chat/completions')) {
        res.end(
          JSON.stringify({
            id: `chat-${receivedBodies.length}`,
            object: 'chat.completion',
            created: 0,
            model: 'test-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'ok' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: `resp-${receivedBodies.length}`,
          object: 'response',
          model: 'test-model',
          status: 'completed',
          output: [groupedAssistant('ok')],
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        }),
      );
    });
  });
  const loom = createLoomServer({ dataDir: dir });
  await loom.ready();
  const upstreamBase = await listen(upstream);
  const loomBase = await listen(loom);
  const send = async (
    sessionId: string,
    payload: Record<string, unknown>,
    protocol: 'responses' | 'messages' | 'chat' = 'responses',
  ) => {
    const route = protocol === 'chat' ? 'chat/completions' : protocol;
    const res = await fetch(`${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-loom-session': sessionId,
        ...(protocol === 'messages' ? { 'anthropic-version': '2023-06-01' } : {}),
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 200);
    await res.text();
    const id = res.headers.get('x-loom-record-id') ?? '';
    assert.ok(id);
    return waitRecord(loomBase, id);
  };
  const putPlan = async (sessionId: string, plan: ContextEditPlan, source?: 'latest') => {
    const res = await fetch(
      `${loomBase}/api/sessions/${sessionId}/context-edit${source ? `?source=${source}` : ''}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plan, apply: true }),
      },
    );
    assert.equal(res.status, 200);
    return (await res.json()) as {
      state?: { draft?: { baselineSource?: string; ops?: ContextEditPlan['ops'] } };
      preview: {
        baselineSource: string;
        changedCount: number;
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        earliestChangedIndex: number | null;
        items: Array<{ anchor: ContextAnchor; originalText: string; status: string }>;
      };
    };
  };
  const getPreview = async (sessionId: string) => {
    const res = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`);
    assert.equal(res.status, 200);
    return (await res.json()) as {
      state?: { draft?: { baselineSource?: string; ops?: ContextEditPlan['ops'] } };
      baselineMessages?: Array<Record<string, unknown>>;
      preview: {
        baselineSource: string;
        changedCount: number;
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        earliestChangedIndex: number | null;
        items: Array<{ anchor: ContextAnchor; originalText: string; status: string }>;
      };
    };
  };
  return {
    loomBase,
    receivedBodies,
    send,
    putPlan,
    getPreview,
    close: async () => {
      await closeLoom(loom).catch(() => {});
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('persisted pi-current draft fallback projects latest baseline for preview/forwarding parity', async () => {
  const harness = await startGroupedFallbackHarness();
  const payload = {
    model: 'test-model',
    stream: false,
    instructions: 'sys',
    input: [groupedUser('u1'), groupedReasoning, groupedAssistant('a1'), groupedUser('u2')],
  };
  const snapshot: PiNativeContext = {
    capturedAt: '2026-01-01T00:00:00Z',
    branchId: null,
    systemPrompt: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'u1' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
          { type: 'text', text: 'a1' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'u2' }] },
    ],
    tools: [],
    model: null,
    thinkingLevel: null,
  };
  const piCanonical = piCurrentRequest(snapshot).messages as Record<string, unknown>[];
  const piBaseline = previewContextEdit(
    piCanonical,
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const mergedAnchor = piBaseline.items[2]?.anchor;
  assert(mergedAnchor);
  const cases = [
    { id: 'strip', op: 'strip_reasoning' as const, stripped: 1, deleted: 0, modified: 0 },
    { id: 'keep', op: 'keep' as const, stripped: 0, deleted: 0, modified: 0 },
    { id: 'delete', op: 'delete' as const, stripped: 0, deleted: 1, modified: 0 },
    { id: 'clear', op: 'replace_text' as const, text: '', stripped: 0, deleted: 1, modified: 0 },
    { id: 'replace', op: 'replace_text' as const, text: 'X', stripped: 0, deleted: 0, modified: 1 },
  ];
  try {
    for (const testCase of cases) {
      const sessionId = `session-pi-${testCase.id}`;
      await harness.send(sessionId, payload);
      const op: ContextEditPlan['ops'][number] =
        testCase.op === 'replace_text'
          ? {
              id: `pi-${testCase.id}`,
              op: 'replace_text',
              anchor: mergedAnchor,
              text: testCase.text ?? '',
            }
          : {
              id: `pi-${testCase.id}`,
              op: testCase.op,
              anchor: mergedAnchor,
            };
      const plan: ContextEditPlan = { presetIds: [], ops: [op] };
      const put = await harness.putPlan(sessionId, plan);
      assert.equal(put.preview.baselineSource, 'latest-request');
      const preview = (await harness.getPreview(sessionId)).preview;
      assert.equal(preview.baselineSource, 'latest-request');
      assert.equal(preview.strippedReasoningCount, testCase.stripped, testCase.id);
      assert.equal(preview.deletedCount, testCase.deleted, testCase.id);
      assert.equal(preview.modifiedCount, testCase.modified, testCase.id);
      assert.equal(preview.unmatchedOps, 0, testCase.id);
      const record = await harness.send(sessionId, payload);
      const contextEdit = record.contextEdit as {
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        earliestChangedIndex: number | null;
      };
      assert.equal(record.forwardedSame, testCase.op === 'keep', testCase.id);
      assert.equal(contextEdit.strippedReasoningCount, preview.strippedReasoningCount, testCase.id);
      assert.equal(contextEdit.deletedCount, preview.deletedCount, testCase.id);
      assert.equal(contextEdit.modifiedCount, preview.modifiedCount, testCase.id);
      assert.equal(contextEdit.unmatchedOps, preview.unmatchedOps, testCase.id);
      assert.equal(contextEdit.earliestChangedIndex, preview.earliestChangedIndex, testCase.id);
      const sent = harness.receivedBodies.at(-1)?.input as Array<Record<string, unknown>>;
      if (testCase.op === 'keep') {
        assert.deepEqual(sent, payload.input, testCase.id);
      } else if (testCase.op === 'strip_reasoning') {
        assert.deepEqual(sent, [payload.input[0], payload.input[2], payload.input[3]], testCase.id);
      } else if (testCase.op === 'replace_text' && testCase.text === 'X') {
        assert.deepEqual(
          sent,
          [payload.input[0], payload.input[1], groupedAssistant('X'), payload.input[3]],
          testCase.id,
        );
      } else {
        assert.deepEqual(sent, [payload.input[0], payload.input[3]], testCase.id);
      }
    }
  } finally {
    await harness.close();
  }
});

test('persisted legacy composite draft keeps grouped fallback preview/forwarding safe', async () => {
  const harness = await startGroupedFallbackHarness();
  const functionCall = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_1',
    name: 'bash',
    arguments: '{}',
  };
  const functionOutput = { type: 'function_call_output', call_id: 'call_1', output: 'out' };
  const payload = {
    model: 'test-model',
    stream: false,
    instructions: 'sys',
    input: [
      groupedUser('u1'),
      groupedReasoning,
      groupedAssistant('a1'),
      groupedUser('u2'),
      functionCall,
      functionOutput,
    ],
  };
  try {
    const seedSession = 'session-legacy-seed';
    await harness.send(seedSession, payload);
    const rawRes = await fetch(
      `${harness.loomBase}/api/sessions/${seedSession}/context-edit?source=latest`,
    );
    assert.equal(rawRes.status, 200);
    const raw = (await rawRes.json()) as {
      preview: { items: Array<{ anchor: ContextAnchor }> };
    };
    const reasoningAnchor = { ...raw.preview.items[2]?.anchor } as Record<string, unknown>;
    const assistantAnchor = { ...raw.preview.items[3]?.anchor } as Record<string, unknown>;
    delete reasoningAnchor.baseline;
    delete assistantAnchor.baseline;
    assert.equal(reasoningAnchor.kind, 'message');
    assert.equal(assistantAnchor.kind, 'message');
    const compositeKeep: ContextEditPlan['ops'][number] = {
      id: 'keep-call',
      op: 'keep',
      anchor: { kind: 'tool_call', callId: 'call_1|fc_1' },
    };
    const cases: Array<{
      id: string;
      op: ContextEditPlan['ops'][number];
      unmatched: number;
      deleted: number;
      modified: number;
      stripped: number;
      changed: boolean;
      sent: unknown[];
    }> = [
      {
        id: 'strip-reasoning-item',
        op: {
          id: 'strip-reasoning-item',
          op: 'strip_reasoning',
          anchor: reasoningAnchor as unknown as ContextAnchor,
        },
        unmatched: 1,
        deleted: 0,
        modified: 0,
        stripped: 0,
        changed: false,
        sent: payload.input,
      },
      {
        id: 'strip-merged-assistant',
        op: {
          id: 'strip-merged-assistant',
          op: 'strip_reasoning',
          anchor: assistantAnchor as unknown as ContextAnchor,
        },
        unmatched: 0,
        deleted: 0,
        modified: 0,
        stripped: 1,
        changed: true,
        sent: [
          payload.input[0],
          payload.input[2],
          payload.input[3],
          payload.input[4],
          payload.input[5],
        ],
      },
      {
        id: 'delete-assistant',
        op: {
          id: 'delete-assistant',
          op: 'delete',
          anchor: assistantAnchor as unknown as ContextAnchor,
        },
        unmatched: 0,
        deleted: 1,
        modified: 0,
        stripped: 0,
        changed: true,
        sent: [payload.input[0], payload.input[3], payload.input[4], payload.input[5]],
      },
      {
        id: 'clear-assistant',
        op: {
          id: 'clear-assistant',
          op: 'replace_text',
          anchor: assistantAnchor as unknown as ContextAnchor,
          text: '',
        },
        unmatched: 0,
        deleted: 1,
        modified: 0,
        stripped: 0,
        changed: true,
        sent: [payload.input[0], payload.input[3], payload.input[4], payload.input[5]],
      },
      {
        id: 'replace-assistant',
        op: {
          id: 'replace-assistant',
          op: 'replace_text',
          anchor: assistantAnchor as unknown as ContextAnchor,
          text: 'X',
        },
        unmatched: 0,
        deleted: 0,
        modified: 1,
        stripped: 0,
        changed: true,
        sent: [
          payload.input[0],
          payload.input[1],
          groupedAssistant('X'),
          payload.input[3],
          payload.input[4],
          payload.input[5],
        ],
      },
    ];
    for (const testCase of cases) {
      const sessionId = `session-legacy-${testCase.id}`;
      await harness.send(sessionId, payload);
      const put = await harness.putPlan(sessionId, {
        presetIds: [],
        ops: [testCase.op, compositeKeep],
      });
      assert.equal(put.preview.baselineSource, 'latest-request');
      const preview = (await harness.getPreview(sessionId)).preview;
      assert.equal(preview.unmatchedOps, testCase.unmatched, testCase.id);
      assert.equal(preview.deletedCount, testCase.deleted, testCase.id);
      assert.equal(preview.modifiedCount, testCase.modified, testCase.id);
      assert.equal(preview.strippedReasoningCount, testCase.stripped, testCase.id);
      const record = await harness.send(sessionId, payload);
      const contextEdit = record.contextEdit as {
        changed: boolean;
        matchedOps: number;
        unmatchedOps: number;
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        earliestChangedIndex: number | null;
      };
      assert.equal(contextEdit.changed, testCase.changed, testCase.id);
      assert.equal(contextEdit.matchedOps, 2 - testCase.unmatched, testCase.id);
      assert.equal(contextEdit.unmatchedOps, preview.unmatchedOps, testCase.id);
      assert.equal(contextEdit.deletedCount, preview.deletedCount, testCase.id);
      assert.equal(contextEdit.modifiedCount, preview.modifiedCount, testCase.id);
      assert.equal(contextEdit.strippedReasoningCount, preview.strippedReasoningCount, testCase.id);
      assert.equal(contextEdit.earliestChangedIndex, preview.earliestChangedIndex, testCase.id);
      assert.equal(record.forwardedSame, !contextEdit.changed, testCase.id);
      assert.deepEqual(harness.receivedBodies.at(-1)?.input, testCase.sent, testCase.id);
    }
  } finally {
    await harness.close();
  }
});

test('latest fallback normalizes mixed composite/short tool anchors without mutating saved draft', async () => {
  const harness = await startGroupedFallbackHarness();
  const payload = {
    model: 'test-model',
    stream: false,
    instructions: 'sys',
    input: [groupedUser('u1'), toolCallItem('call_1', 'fc_1'), toolOutputItem('call_1')],
  };
  const plan: ContextEditPlan = {
    presetIds: [],
    ops: [
      { id: 'keep-long', op: 'keep', anchor: { kind: 'tool_call', callId: 'call_1|fc_1' } },
      { id: 'delete-short', op: 'delete', anchor: { kind: 'tool_result', callId: 'call_1' } },
    ],
  };
  try {
    const sessionId = 'session-mixed-short-composite';
    await harness.send(sessionId, payload);
    const put = await harness.putPlan(sessionId, plan);
    assert.equal(put.preview.baselineSource, 'latest-request');
    assert.equal(put.preview.unmatchedOps, 0);
    assert.equal(put.preview.deletedCount, 2);
    const storedCallIds = (ops?: ContextEditPlan['ops']) =>
      ops?.map((op) =>
        op.anchor.kind === 'tool_call' || op.anchor.kind === 'tool_result'
          ? op.anchor.callId
          : undefined,
      );
    assert.deepEqual(storedCallIds(put.state?.draft?.ops), ['call_1|fc_1', 'call_1']);
    const get = await harness.getPreview(sessionId);
    assert.deepEqual(storedCallIds(get.state?.draft?.ops), ['call_1|fc_1', 'call_1']);
    const preview = get.preview;
    assert.equal(preview.unmatchedOps, 0);
    assert.equal(preview.deletedCount, 2);
    const record = await harness.send(sessionId, payload);
    const contextEdit = record.contextEdit as {
      changed: boolean;
      matchedOps: number;
      unmatchedOps: number;
      deletedCount: number;
      modifiedCount: number;
      strippedReasoningCount: number;
      earliestChangedIndex: number | null;
    };
    assert.equal(contextEdit.changed, true);
    assert.equal(contextEdit.matchedOps, 2);
    assert.equal(contextEdit.unmatchedOps, preview.unmatchedOps);
    assert.equal(contextEdit.deletedCount, preview.deletedCount);
    assert.equal(contextEdit.modifiedCount, preview.modifiedCount);
    assert.equal(contextEdit.strippedReasoningCount, preview.strippedReasoningCount);
    assert.equal(contextEdit.earliestChangedIndex, preview.earliestChangedIndex);
    assert.equal(record.forwardedSame, false);
    assert.deepEqual(harness.receivedBodies.at(-1)?.input, [payload.input[0]]);
  } finally {
    await harness.close();
  }
});

test('latest fallback matches grouped alias rules for shared-short and parallel tool calls', async () => {
  const harness = await startGroupedFallbackHarness();
  const cases = [
    {
      id: 'same-short-two-function-calls',
      input: [
        groupedUser('u1'),
        toolCallItem('call_1', 'fc_1'),
        toolCallItem('call_1', 'fc_2'),
        groupedUser('u2'),
      ],
      ops: [
        {
          id: 'keep-first',
          op: 'keep' as const,
          anchor: { kind: 'tool_call' as const, callId: 'call_1|fc_1' },
        },
        {
          id: 'delete-second',
          op: 'delete' as const,
          anchor: { kind: 'tool_call' as const, callId: 'call_1|fc_2' },
        },
      ],
      deleted: 1,
      sent: [groupedUser('u1'), groupedUser('u2')],
    },
    {
      id: 'same-short-two-composite-candidates',
      input: [groupedUser('u1'), toolCallItem('call_1', 'fc_1'), toolOutputItem('call_1')],
      ops: [
        {
          id: 'keep-first',
          op: 'keep' as const,
          anchor: { kind: 'tool_call' as const, callId: 'call_1|fc_1' },
        },
        {
          id: 'delete-second-result',
          op: 'delete' as const,
          anchor: { kind: 'tool_result' as const, callId: 'call_1|fc_2' },
        },
      ],
      deleted: 2,
      sent: [groupedUser('u1')],
    },
    {
      id: 'parallel-calls-no-crosstalk',
      input: [
        groupedUser('u1'),
        toolCallItem('call_1', 'fc_1'),
        toolOutputItem('call_1'),
        toolCallItem('call_2', 'fc_2'),
        toolOutputItem('call_2'),
      ],
      ops: [
        {
          id: 'keep-first',
          op: 'keep' as const,
          anchor: { kind: 'tool_call' as const, callId: 'call_1|fc_1' },
        },
        {
          id: 'delete-second-result',
          op: 'delete' as const,
          anchor: { kind: 'tool_result' as const, callId: 'call_2' },
        },
      ],
      deleted: 2,
      sent: [groupedUser('u1'), toolCallItem('call_1', 'fc_1'), toolOutputItem('call_1')],
    },
  ];
  try {
    for (const testCase of cases) {
      const payload = {
        model: 'test-model',
        stream: false,
        instructions: 'sys',
        input: testCase.input,
      };
      const sessionId = `session-alias-${testCase.id}`;
      await harness.send(sessionId, payload);
      const put = await harness.putPlan(sessionId, { presetIds: [], ops: testCase.ops });
      assert.equal(put.preview.baselineSource, 'latest-request', testCase.id);
      assert.equal(put.preview.unmatchedOps, 0, testCase.id);
      assert.equal(put.preview.deletedCount, testCase.deleted, testCase.id);
      const preview = (await harness.getPreview(sessionId)).preview;
      const record = await harness.send(sessionId, payload);
      const contextEdit = record.contextEdit as {
        matchedOps: number;
        unmatchedOps: number;
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        earliestChangedIndex: number | null;
      };
      assert.equal(contextEdit.matchedOps, testCase.ops.length, testCase.id);
      assert.equal(contextEdit.unmatchedOps, preview.unmatchedOps, testCase.id);
      assert.equal(contextEdit.deletedCount, preview.deletedCount, testCase.id);
      assert.equal(contextEdit.modifiedCount, preview.modifiedCount, testCase.id);
      assert.equal(contextEdit.strippedReasoningCount, preview.strippedReasoningCount, testCase.id);
      assert.equal(contextEdit.earliestChangedIndex, preview.earliestChangedIndex, testCase.id);
      assert.deepEqual(harness.receivedBodies.at(-1)?.input, testCase.sent, testCase.id);
    }
  } finally {
    await harness.close();
  }
});

test('latest fallback normalizes short-only tool anchors against raw function call ids', async () => {
  const harness = await startGroupedFallbackHarness();
  const cases = [
    { id: 'with-long-item-id', itemId: 'fc_1', canonical: 'call_1|fc_1' },
    { id: 'without-long-item-id', itemId: undefined, canonical: 'call_1' },
  ];
  try {
    for (const testCase of cases) {
      const payload = {
        model: 'test-model',
        stream: false,
        instructions: 'sys',
        input: [
          groupedUser('u1'),
          toolCallItem('call_1', testCase.itemId),
          toolOutputItem('call_1'),
        ],
      };
      const sessionId = `session-short-${testCase.id}`;
      await harness.send(sessionId, payload);
      const put = await harness.putPlan(sessionId, {
        presetIds: [],
        ops: [
          {
            id: 'delete-short-result',
            op: 'delete',
            anchor: { kind: 'tool_result', callId: 'call_1', baseline: 'pi-current' },
          },
        ],
      });
      assert.equal(put.preview.baselineSource, 'latest-request', testCase.id);
      assert.equal(put.preview.unmatchedOps, 0, testCase.id);
      assert.equal(put.preview.deletedCount, 2, testCase.id);
      assert.deepEqual(
        put.state?.draft?.ops?.map((op) =>
          op.anchor.kind === 'tool_result' ? op.anchor.callId : undefined,
        ),
        ['call_1'],
        testCase.id,
      );
      const get = await harness.getPreview(sessionId);
      const baselineMessages = get.baselineMessages ?? [];
      const toolResultMessage = baselineMessages.find((message) => message.role === 'tool');
      assert.equal(toolResultMessage?.tool_call_id, testCase.canonical, testCase.id);
      const assistantToolMessage = baselineMessages.find((message) =>
        Array.isArray(message.tool_calls),
      );
      const toolCalls = assistantToolMessage?.tool_calls as Array<{ id?: string }> | undefined;
      assert.equal(toolCalls?.[0]?.id, testCase.canonical, testCase.id);
      const preview = get.preview;
      const record = await harness.send(sessionId, payload);
      const contextEdit = record.contextEdit as {
        matchedOps: number;
        unmatchedOps: number;
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        earliestChangedIndex: number | null;
      };
      assert.equal(contextEdit.matchedOps, 1, testCase.id);
      assert.equal(contextEdit.unmatchedOps, preview.unmatchedOps, testCase.id);
      assert.equal(contextEdit.deletedCount, preview.deletedCount, testCase.id);
      assert.equal(contextEdit.modifiedCount, preview.modifiedCount, testCase.id);
      assert.equal(contextEdit.strippedReasoningCount, preview.strippedReasoningCount, testCase.id);
      assert.equal(contextEdit.earliestChangedIndex, preview.earliestChangedIndex, testCase.id);
      assert.deepEqual(harness.receivedBodies.at(-1)?.input, [groupedUser('u1')], testCase.id);
    }
  } finally {
    await harness.close();
  }
});

test('latest fallback only projects grouped baseline for Responses requests', async () => {
  const harness = await startGroupedFallbackHarness();
  const cases = [
    {
      protocol: 'responses' as const,
      payload: {
        model: 'test-model',
        stream: false,
        instructions: 'sys',
        input: [
          groupedUser('u1'),
          groupedAssistant('a1'),
          groupedAssistant('a2'),
          groupedUser('u2'),
        ],
      },
      assistantCount: 2,
    },
    {
      protocol: 'chat' as const,
      payload: {
        model: 'gpt-test',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: 'a1' },
          { role: 'assistant', content: 'a2' },
          { role: 'user', content: 'u2' },
        ],
      },
      assistantCount: 3,
    },
    {
      protocol: 'messages' as const,
      payload: {
        model: 'claude-test',
        max_tokens: 64,
        system: 'sys',
        messages: [
          { role: 'user', content: 'u1' },
          { role: 'assistant', content: 'a1' },
          { role: 'assistant', content: 'a2' },
          { role: 'user', content: 'u2' },
        ],
      },
      assistantCount: 3,
    },
  ];
  try {
    for (const testCase of cases) {
      const sessionId = `session-projection-${testCase.protocol}`;
      await harness.send(sessionId, testCase.payload, testCase.protocol);
      const put = await harness.putPlan(sessionId, {
        presetIds: [],
        ops: [piCurrentMarkerOp()],
      });
      assert.equal(put.preview.baselineSource, 'latest-request', testCase.protocol);
      const res = await fetch(`${harness.loomBase}/api/sessions/${sessionId}/context-edit`);
      assert.equal(res.status, 200);
      const data = (await res.json()) as {
        baselineMessages?: Array<Record<string, unknown>>;
      };
      assert(Array.isArray(data.baselineMessages), testCase.protocol);
      const assistantMessages = data.baselineMessages.filter((m) => m.role === 'assistant');
      assert.equal(assistantMessages.length, testCase.assistantCount, testCase.protocol);
    }
  } finally {
    await harness.close();
  }
});

test('PUT composite anchor baseline inference is Responses-specific', async () => {
  const harness = await startGroupedFallbackHarness();
  const cases = [
    {
      protocol: 'responses' as const,
      payload: {
        model: 'test-model',
        stream: false,
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'u1' }] }],
      },
      expectedBaseline: undefined,
    },
    {
      protocol: 'chat' as const,
      payload: {
        model: 'gpt-test',
        messages: [{ role: 'user', content: 'u1' }],
      },
      expectedBaseline: 'latest-request',
    },
    {
      protocol: 'messages' as const,
      payload: {
        model: 'claude-test',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'u1' }],
      },
      expectedBaseline: 'latest-request',
    },
  ];
  try {
    for (const testCase of cases) {
      const sessionId = `session-composite-${testCase.protocol}`;
      await harness.send(sessionId, testCase.payload, testCase.protocol);
      const put = await harness.putPlan(sessionId, {
        presetIds: [],
        ops: [
          {
            id: 'keep-composite',
            op: 'keep',
            anchor: { kind: 'tool_call', callId: 'call_1|fc_1' },
          },
        ],
      });
      assert.equal(put.preview.baselineSource, 'latest-request', testCase.protocol);
      assert.equal(put.state?.draft?.baselineSource, testCase.expectedBaseline, testCase.protocol);
    }
  } finally {
    await harness.close();
  }
});

test('pi-current fallback preview counts match grouped forwarding for reasoning-only and projected empty-summary drafts', async () => {
  const harness = await startGroupedFallbackHarness();
  const cases = [
    {
      id: 'standalone-reasoning',
      input: [groupedUser('u1'), groupedReasoning, groupedUser('u2')],
      deleted: 1,
      stripped: 0,
    },
    {
      id: 'projected-empty-summary',
      input: [
        groupedUser('u1'),
        {
          type: 'reasoning',
          id: 'rs_empty',
          summary: [{ type: 'summary_text', text: '' }],
        },
        groupedAssistant('a1'),
        groupedUser('u2'),
      ],
      deleted: 0,
      stripped: 1,
    },
  ];
  try {
    for (const testCase of cases) {
      const payload = {
        model: 'test-model',
        stream: false,
        instructions: 'sys',
        input: testCase.input,
      };
      const sessionId = `session-reasoning-${testCase.id}`;
      await harness.send(sessionId, payload);
      const put = await harness.putPlan(sessionId, {
        presetIds: ['builtin-strip-old-reasoning'],
        ops: [piCurrentMarkerOp()],
      });
      assert.equal(put.preview.baselineSource, 'latest-request', testCase.id);
      assert.equal(put.preview.deletedCount, testCase.deleted, testCase.id);
      assert.equal(put.preview.strippedReasoningCount, testCase.stripped, testCase.id);
      const preview = (await harness.getPreview(sessionId)).preview;
      const record = await harness.send(sessionId, payload);
      const contextEdit = record.contextEdit as {
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        earliestChangedIndex: number | null;
      };
      assert.equal(contextEdit.deletedCount, preview.deletedCount, testCase.id);
      assert.equal(contextEdit.modifiedCount, preview.modifiedCount, testCase.id);
      assert.equal(contextEdit.strippedReasoningCount, preview.strippedReasoningCount, testCase.id);
      assert.equal(contextEdit.unmatchedOps, preview.unmatchedOps, testCase.id);
      assert.equal(contextEdit.earliestChangedIndex, preview.earliestChangedIndex, testCase.id);
    }
  } finally {
    await harness.close();
  }
});

test('latest fallback preview anchors keep legacy composite draft unpinned after appending u2 edit', async () => {
  const harness = await startGroupedFallbackHarness();
  const payload = {
    model: 'test-model',
    stream: false,
    instructions: 'sys',
    input: [
      groupedUser('u1'),
      groupedReasoning,
      groupedAssistant('a1'),
      groupedUser('u2'),
      toolCallItem('call_1', 'fc_1'),
      toolOutputItem('call_1'),
    ],
  };
  try {
    const sessionId = 'session-legacy-fallback-anchor';
    await harness.send(sessionId, payload);
    const seeded = await harness.putPlan(
      sessionId,
      {
        presetIds: [],
        ops: [
          {
            id: 'delete-call',
            op: 'delete',
            anchor: { kind: 'tool_call', callId: 'call_1|fc_1' },
          },
        ],
      },
      'latest',
    );
    assert.equal(seeded.preview.baselineSource, 'latest-request');
    assert.equal(seeded.state?.draft?.baselineSource, undefined);
    assert.equal(seeded.preview.unmatchedOps, 0);
    const u2 = seeded.preview.items.find((item) => item.originalText === 'u2');
    assert(u2);
    assert.equal(u2.anchor.baseline, undefined);

    const put = await harness.putPlan(
      sessionId,
      {
        presetIds: [],
        ops: [
          ...(seeded.state?.draft?.ops ?? []),
          { id: 'edit-u2', op: 'replace_text', anchor: u2.anchor, text: 'u2-edited' },
        ],
      },
      'latest',
    );
    assert.equal(put.state?.draft?.baselineSource, undefined);
    assert.equal(put.preview.baselineSource, 'latest-request');
    assert.equal(put.preview.unmatchedOps, 0);

    const reload = await harness.getPreview(sessionId);
    assert.equal(reload.preview.baselineSource, put.preview.baselineSource);
    assert.equal(reload.preview.deletedCount, put.preview.deletedCount);
    assert.equal(reload.preview.modifiedCount, put.preview.modifiedCount);
    assert.equal(reload.preview.unmatchedOps, 0);

    const record = await harness.send(sessionId, payload);
    const contextEdit = record.contextEdit as {
      matchedOps: number;
      unmatchedOps: number;
      deletedCount: number;
      modifiedCount: number;
    };
    assert.equal(contextEdit.matchedOps, 2);
    assert.equal(contextEdit.unmatchedOps, 0);
    assert.equal(contextEdit.deletedCount, put.preview.deletedCount);
    assert.equal(contextEdit.modifiedCount, put.preview.modifiedCount);
    assert.deepEqual(harness.receivedBodies.at(-1)?.input, [
      payload.input[0],
      payload.input[1],
      payload.input[2],
      groupedUser('u2-edited'),
    ]);
  } finally {
    await harness.close();
  }
});

test('latest fallback preview anchors keep pi-current draft baseline after appending u2 edit', async () => {
  const harness = await startGroupedFallbackHarness();
  const payload = {
    model: 'test-model',
    stream: false,
    instructions: 'sys',
    input: [groupedUser('u1'), groupedReasoning, groupedAssistant('a1'), groupedUser('u2')],
  };
  const snapshot: PiNativeContext = {
    capturedAt: '2026-01-01T00:00:00Z',
    branchId: null,
    systemPrompt: 'sys',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'u1' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
          { type: 'text', text: 'a1' },
        ],
      },
      { role: 'user', content: [{ type: 'text', text: 'u2' }] },
    ],
    tools: [],
    model: null,
    thinkingLevel: null,
  };
  const piBaseline = previewContextEdit(
    piCurrentRequest(snapshot).messages as Record<string, unknown>[],
    { presetIds: [], ops: [] },
    { baselineSource: 'pi-current' },
  );
  const mergedAnchor = piBaseline.items[2]?.anchor;
  assert(mergedAnchor);
  try {
    const sessionId = 'session-pi-fallback-anchor';
    await harness.send(sessionId, payload);
    const seeded = await harness.putPlan(
      sessionId,
      {
        presetIds: [],
        ops: [{ id: 'delete-merged', op: 'delete', anchor: mergedAnchor }],
      },
      'latest',
    );
    assert.equal(seeded.state?.draft?.baselineSource, 'pi-current');
    assert.equal(seeded.preview.baselineSource, 'latest-request');
    assert.equal(seeded.preview.unmatchedOps, 0);
    const u2 = seeded.preview.items.find((item) => item.originalText === 'u2');
    assert(u2);
    assert.equal(u2.anchor.baseline, 'pi-current');

    const put = await harness.putPlan(
      sessionId,
      {
        presetIds: [],
        ops: [
          ...(seeded.state?.draft?.ops ?? []),
          { id: 'edit-u2', op: 'replace_text', anchor: u2.anchor, text: 'u2-edited' },
        ],
      },
      'latest',
    );
    assert.equal(put.state?.draft?.baselineSource, 'pi-current');
    assert.equal(put.preview.baselineSource, 'latest-request');
    assert.equal(put.preview.unmatchedOps, 0);

    const reload = await harness.getPreview(sessionId);
    assert.equal(reload.preview.baselineSource, put.preview.baselineSource);
    assert.equal(reload.preview.deletedCount, put.preview.deletedCount);
    assert.equal(reload.preview.modifiedCount, put.preview.modifiedCount);
    assert.equal(reload.preview.unmatchedOps, 0);

    const record = await harness.send(sessionId, payload);
    const contextEdit = record.contextEdit as {
      matchedOps: number;
      unmatchedOps: number;
      deletedCount: number;
      modifiedCount: number;
    };
    assert.equal(contextEdit.matchedOps, 2);
    assert.equal(contextEdit.unmatchedOps, 0);
    assert.equal(contextEdit.deletedCount, put.preview.deletedCount);
    assert.equal(contextEdit.modifiedCount, put.preview.modifiedCount);
    const sent = harness.receivedBodies.at(-1)?.input as Array<Record<string, unknown>>;
    assert.equal(
      sent.some((item) => item.type === 'reasoning'),
      false,
    );
    assert.deepEqual(sent, [payload.input[0], groupedUser('u2-edited')]);
  } finally {
    await harness.close();
  }
});

test('normal latest-request preview anchors still pin latest-request after appending op', async () => {
  const harness = await startGroupedFallbackHarness();
  const payload = {
    model: 'test-model',
    stream: false,
    instructions: 'sys',
    input: [groupedUser('u1'), groupedUser('u2')],
  };
  try {
    const sessionId = 'session-normal-latest-anchor';
    await harness.send(sessionId, payload);
    const preview = await harness.getPreview(sessionId);
    assert.equal(preview.preview.baselineSource, 'latest-request');
    const u2 = preview.preview.items.find((item) => item.originalText === 'u2');
    assert(u2);
    assert.equal(u2.anchor.baseline, 'latest-request');

    const put = await harness.putPlan(
      sessionId,
      {
        presetIds: [],
        ops: [{ id: 'edit-u2', op: 'replace_text', anchor: u2.anchor, text: 'u2-edited' }],
      },
      'latest',
    );
    assert.equal(put.state?.draft?.baselineSource, 'latest-request');
    assert.equal(put.preview.baselineSource, 'latest-request');
    assert.equal(put.preview.unmatchedOps, 0);

    await harness.send(sessionId, payload);
    assert.deepEqual(harness.receivedBodies.at(-1)?.input, [
      payload.input[0],
      groupedUser('u2-edited'),
    ]);
  } finally {
    await harness.close();
  }
});

test('persisted legacy draft on Pi-current Responses stays consistent across preview, apply, and forwarding', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-legacy-pi-current-'));
  const piDir = await realpath(await mkdtemp(join(tmpdir(), 'loom-legacy-pi-current-pi-')));
  const sessionId = 'legacy-pi-current';
  const piJsonl = (...items: unknown[]) =>
    `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
  await writeFile(
    join(piDir, `${sessionId}.jsonl`),
    piJsonl(
      { type: 'session', version: 3, id: sessionId },
      {
        type: 'message',
        id: 'u',
        parentId: null,
        message: { role: 'user', content: 'hello' },
      },
      {
        type: 'message',
        id: 'a',
        parentId: 'u',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
            { type: 'text', text: 'answer' },
          ],
        },
      },
    ),
  );
  const receivedBodies: Record<string, unknown>[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `resp-${receivedBodies.length}`,
          object: 'response',
          model: 'test-model',
          status: 'completed',
          output: [groupedAssistant('ok')],
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        }),
      );
    });
  });
  let loom = createLoomServer({ dataDir: dir, piRoots: [piDir] });
  try {
    await loom.ready();
    const upstreamBase = await listen(upstream);
    let loomBase = await listen(loom);
    const initialRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`);
    assert.equal(initialRes.status, 200);
    const initial = (await initialRes.json()) as {
      preview: {
        baselineSource: string;
        items: Array<{ anchor: ContextAnchor; originalText: string }>;
      };
    };
    assert.equal(initial.preview.baselineSource, 'pi-current');
    const assistantItem = initial.preview.items.find(
      (item) => item.anchor.kind === 'message' && item.anchor.role === 'assistant',
    );
    assert(assistantItem);
    const legacyAnchor = { ...assistantItem.anchor } as Record<string, unknown>;
    delete legacyAnchor.baseline;
    const legacyPlan = {
      presetIds: [],
      ops: [{ id: 'strip-legacy-reasoning', op: 'strip_reasoning', anchor: legacyAnchor }],
    };

    await closeLoom(loom);
    const db = new DatabaseSync(join(dir, 'loom.sqlite'));
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO context_edits
         (session_id, enabled, draft_json, active_json, draft_revision, active_revision, updated_at, applied_at)
       VALUES (?, 0, ?, ?, 1, 0, ?, NULL)`,
    ).run(sessionId, JSON.stringify(legacyPlan), JSON.stringify({ presetIds: [], ops: [] }), now);
    db.close();

    loom = createLoomServer({ dataDir: dir, piRoots: [piDir] });
    await loom.ready();
    loomBase = await listen(loom);
    const applyRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit/apply`, {
      method: 'POST',
    });
    assert.equal(applyRes.status, 200);
    const applied = (await applyRes.json()) as {
      state: {
        draft: { baselineSource?: string };
        active: { baselineSource?: string };
      };
      preview: {
        baselineSource: string;
        changedCount: number;
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        earliestChangedIndex: number | null;
      };
    };
    assert.equal(applied.preview.baselineSource, 'pi-current');
    assert.equal(applied.preview.strippedReasoningCount, 1);
    assert.equal(applied.preview.deletedCount, 0);
    assert.equal(applied.preview.modifiedCount, 0);
    assert.equal(applied.preview.unmatchedOps, 0);

    const payload = {
      model: 'test-model',
      stream: false,
      instructions: 'sys',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        groupedReasoning,
        groupedAssistant('answer'),
      ],
    };
    const sendRes = await fetch(`${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
      body: JSON.stringify(payload),
    });
    assert.equal(sendRes.status, 200);
    await sendRes.text();
    const recordId = sendRes.headers.get('x-loom-record-id') ?? '';
    assert.ok(recordId);
    const detail = (await waitRecord(loomBase, recordId)) as {
      forwardedSame: boolean;
      contextEdit: {
        changed: boolean;
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        earliestChangedIndex: number | null;
      };
    };
    assert.equal(detail.forwardedSame, false);
    assert.equal(detail.contextEdit.changed, true);
    assert.equal(detail.contextEdit.strippedReasoningCount, applied.preview.strippedReasoningCount);
    assert.equal(detail.contextEdit.deletedCount, applied.preview.deletedCount);
    assert.equal(detail.contextEdit.modifiedCount, applied.preview.modifiedCount);
    assert.equal(detail.contextEdit.unmatchedOps, applied.preview.unmatchedOps);
    assert.deepEqual(receivedBodies.at(-1)?.input, [payload.input[0], payload.input[2]]);
    assert.equal(applied.state.draft.baselineSource, 'pi-current');
    assert.equal(applied.state.active.baselineSource, 'pi-current');
  } finally {
    await closeLoom(loom).catch(() => {});
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
    await rm(piDir, { recursive: true, force: true });
  }
});

test('active legacy no-baseline Pi-current Responses preview matches conservative per-item forwarding and re-apply', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-active-legacy-pi-current-'));
  const piDir = await realpath(await mkdtemp(join(tmpdir(), 'loom-active-legacy-pi-current-pi-')));
  const sessionId = 'active-legacy-pi-current';
  const piJsonl = (...items: unknown[]) =>
    `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
  await writeFile(
    join(piDir, `${sessionId}.jsonl`),
    piJsonl(
      { type: 'session', version: 3, id: sessionId },
      {
        type: 'message',
        id: 'u',
        parentId: null,
        message: { role: 'user', content: 'hello' },
      },
      {
        type: 'message',
        id: 'a',
        parentId: 'u',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
            { type: 'text', text: 'running' },
            { type: 'toolCall', id: 'call_a', name: 'bash', arguments: {} },
          ],
        },
      },
      {
        type: 'message',
        id: 't',
        parentId: 'a',
        message: {
          role: 'toolResult',
          toolCallId: 'call_a',
          toolName: 'bash',
          content: [{ type: 'text', text: 'out a' }],
        },
      },
    ),
  );
  const receivedBodies: Record<string, unknown>[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `resp-${receivedBodies.length}`,
          object: 'response',
          model: 'test-model',
          status: 'completed',
          output: [groupedAssistant('ok')],
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        }),
      );
    });
  });
  let loom = createLoomServer({ dataDir: dir, piRoots: [piDir] });
  try {
    await loom.ready();
    const upstreamBase = await listen(upstream);
    let loomBase = await listen(loom);
    const initialRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`);
    assert.equal(initialRes.status, 200);
    const initial = (await initialRes.json()) as {
      preview: {
        baselineSource: string;
        items: Array<{ anchor: ContextAnchor; originalText: string }>;
      };
    };
    assert.equal(initial.preview.baselineSource, 'pi-current');
    const assistantItem = initial.preview.items.find(
      (item) =>
        item.anchor.kind === 'message' &&
        item.anchor.role === 'assistant' &&
        item.originalText === 'running',
    );
    assert(assistantItem);
    const legacyAnchor = { ...assistantItem.anchor } as Record<string, unknown>;
    delete legacyAnchor.baseline;
    const legacyPlan = {
      presetIds: [],
      ops: [{ id: 'delete-legacy-assistant', op: 'delete', anchor: legacyAnchor }],
    };

    await closeLoom(loom);
    const db = new DatabaseSync(join(dir, 'loom.sqlite'));
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO context_edits
         (session_id, enabled, draft_json, active_json, draft_revision, active_revision, updated_at, applied_at)
       VALUES (?, 1, ?, ?, 1, 1, ?, ?)`,
    ).run(sessionId, JSON.stringify(legacyPlan), JSON.stringify(legacyPlan), now, now);
    db.close();

    loom = createLoomServer({ dataDir: dir, piRoots: [piDir] });
    await loom.ready();
    loomBase = await listen(loom);
    const previewRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`);
    assert.equal(previewRes.status, 200);
    const before = (await previewRes.json()) as {
      preview: {
        baselineSource: string;
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        protocolUncertain?: boolean;
        items: Array<{
          index: number;
          anchor: ContextAnchor;
          status: string;
          effectiveText?: string;
          originalTokens?: number;
          effectiveTokens?: number;
          textCleared?: boolean;
        }>;
      };
    };
    assert.equal(before.preview.baselineSource, 'pi-current');
    assert.equal(before.preview.deletedCount, 1);
    assert.equal(before.preview.modifiedCount, 0);
    assert.equal(before.preview.strippedReasoningCount, 0);
    assert.equal(before.preview.unmatchedOps, 0);
    assert.equal(before.preview.protocolUncertain, true);
    assert.deepEqual(
      before.preview.items.map((item) => item.index),
      [0, 1, 2],
    );
    const beforeAssistant = before.preview.items.find(
      (item) => item.anchor.kind === 'message' && item.anchor.role === 'assistant',
    );
    assert.equal(beforeAssistant?.status, 'modified');
    assert.equal(beforeAssistant?.textCleared, true);
    assert.equal(beforeAssistant?.effectiveText, '');
    assert((beforeAssistant?.originalTokens ?? 0) > (beforeAssistant?.effectiveTokens ?? 0));
    assert((beforeAssistant?.effectiveTokens ?? 0) > 0);
    assert.equal(
      before.preview.items.find((item) => item.anchor.kind === 'tool_result')?.status,
      'unchanged',
    );

    const payload = {
      model: 'test-model',
      stream: false,
      instructions: 'sys',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'plan' }] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'running' }] },
        { type: 'function_call', id: 'fc_a', call_id: 'call_a', name: 'bash', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_a', output: 'out a' },
      ],
    };
    const send = async () => {
      const sendRes = await fetch(
        `${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/responses`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
          body: JSON.stringify(payload),
        },
      );
      assert.equal(sendRes.status, 200);
      await sendRes.text();
      const recordId = sendRes.headers.get('x-loom-record-id') ?? '';
      assert.ok(recordId);
      const detail = (await waitRecord(loomBase, recordId)) as {
        forwardedSame: boolean;
        contextEdit: {
          changed: boolean;
          deletedCount: number;
          modifiedCount: number;
          strippedReasoningCount: number;
          unmatchedOps: number;
        };
      };
      assert.equal(detail.forwardedSame, false);
      assert.equal(detail.contextEdit.changed, true);
      assert.equal(detail.contextEdit.deletedCount, before.preview.deletedCount);
      assert.equal(detail.contextEdit.modifiedCount, before.preview.modifiedCount);
      assert.equal(
        detail.contextEdit.strippedReasoningCount,
        before.preview.strippedReasoningCount,
      );
      assert.equal(detail.contextEdit.unmatchedOps, before.preview.unmatchedOps);
      assert.deepEqual(receivedBodies.at(-1)?.input, [
        payload.input[0],
        payload.input[1],
        payload.input[3],
        payload.input[4],
      ]);
    };
    await send();

    const toggleRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(toggleRes.status, 200);
    const toggled = (await toggleRes.json()) as {
      state: {
        enabled: boolean;
        draft: { baselineSource?: string };
        active: { baselineSource?: string };
      };
      preview: {
        deletedCount: number;
        modifiedCount: number;
        protocolUncertain?: boolean;
        items: Array<{ anchor: ContextAnchor; status: string }>;
      };
    };
    assert.equal(toggled.state.enabled, false);
    assert.equal(toggled.state.draft.baselineSource, undefined);
    assert.equal(toggled.state.active.baselineSource, undefined);
    assert.equal(toggled.preview.deletedCount, 1);
    assert.equal(toggled.preview.modifiedCount, 0);
    assert.equal(toggled.preview.protocolUncertain, undefined);
    assert.equal(
      toggled.preview.items.find((item) => item.anchor.kind === 'tool_result')?.status,
      'unchanged',
    );

    const applyRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit/apply`, {
      method: 'POST',
    });
    assert.equal(applyRes.status, 200);
    const applied = (await applyRes.json()) as {
      state: {
        draft: { baselineSource?: string };
        active: { baselineSource?: string };
      };
      preview: { deletedCount: number; modifiedCount: number; strippedReasoningCount: number };
    };
    assert.equal(applied.state.draft.baselineSource, undefined);
    assert.equal(applied.state.active.baselineSource, undefined);
    assert.equal(applied.preview.deletedCount, 1);
    assert.equal(applied.preview.modifiedCount, 0);
    assert.equal(applied.preview.strippedReasoningCount, 0);
    await send();
  } finally {
    await closeLoom(loom).catch(() => {});
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
    await rm(piDir, { recursive: true, force: true });
  }
});

test('active legacy no-baseline Pi-current preview only uses conservative split for confirmed Responses', async () => {
  for (const testCase of [
    { api: 'openai-responses', expectedDeleted: 1, expectedUncertain: undefined },
    { api: 'anthropic-messages', expectedDeleted: 2, expectedUncertain: undefined },
    { api: undefined, expectedDeleted: 1, expectedUncertain: undefined },
  ] as Array<{ api: string | undefined; expectedDeleted: number; expectedUncertain: undefined }>) {
    const dir = await mkdtemp(join(tmpdir(), 'loom-legacy-protocol-'));
    const piDir = await realpath(await mkdtemp(join(tmpdir(), 'loom-legacy-protocol-pi-')));
    const sessionId = 'legacy-protocol-session';
    const piJsonl = (...items: unknown[]) =>
      `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
    await writeFile(
      join(piDir, `${sessionId}.jsonl`),
      piJsonl(
        { type: 'session', version: 3, id: sessionId },
        {
          type: 'message',
          id: 'u',
          parentId: null,
          message: { role: 'user', content: 'hello' },
        },
        {
          type: 'message',
          id: 'a',
          parentId: 'u',
          message: {
            role: 'assistant',
            model: 'test-model',
            provider: 'test',
            api: testCase.api,
            content: [
              { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig' },
              { type: 'text', text: 'running' },
              { type: 'toolCall', id: 'call_a', name: 'bash', arguments: {} },
            ],
          },
        },
        {
          type: 'message',
          id: 't',
          parentId: 'a',
          message: {
            role: 'toolResult',
            toolCallId: 'call_a',
            toolName: 'bash',
            content: [{ type: 'text', text: 'out a' }],
          },
        },
      ),
    );
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'resp-latest',
            object: 'response',
            model: 'test-model',
            status: 'completed',
            output: [groupedAssistant('ok')],
            usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
          }),
        );
      });
    });
    let loom = createLoomServer({ dataDir: dir, piRoots: [piDir] });
    try {
      await loom.ready();
      const upstreamBase = await listen(upstream);
      let loomBase = await listen(loom);
      const seedRes = await fetch(
        `${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/responses`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
          body: JSON.stringify({
            model: 'test-model',
            stream: false,
            instructions: 'sys',
            input: [
              { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
            ],
          }),
        },
      );
      assert.equal(seedRes.status, 200);
      await seedRes.text();
      const seedRecordId = seedRes.headers.get('x-loom-record-id') ?? '';
      assert.ok(seedRecordId);
      await waitRecord(loomBase, seedRecordId);
      const initialRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`);
      assert.equal(initialRes.status, 200);
      const initial = (await initialRes.json()) as {
        preview: { items: Array<{ anchor: ContextAnchor; originalText: string }> };
      };
      const assistantItem = initial.preview.items.find(
        (item) =>
          item.anchor.kind === 'message' &&
          item.anchor.role === 'assistant' &&
          item.originalText === 'running',
      );
      assert(assistantItem);
      const legacyAnchor = { ...assistantItem.anchor } as Record<string, unknown>;
      delete legacyAnchor.baseline;
      const legacyPlan = {
        presetIds: [],
        ops: [{ id: 'delete-legacy-assistant', op: 'delete', anchor: legacyAnchor }],
      };
      await closeLoom(loom);
      const db = new DatabaseSync(join(dir, 'loom.sqlite'));
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO context_edits
           (session_id, enabled, draft_json, active_json, draft_revision, active_revision, updated_at, applied_at)
         VALUES (?, 1, ?, ?, 1, 1, ?, ?)`,
      ).run(sessionId, JSON.stringify(legacyPlan), JSON.stringify(legacyPlan), now, now);
      db.close();
      loom = createLoomServer({ dataDir: dir, piRoots: [piDir] });
      await loom.ready();
      loomBase = await listen(loom);
      const previewRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`);
      assert.equal(previewRes.status, 200);
      const body = (await previewRes.json()) as {
        preview: { deletedCount: number; protocolUncertain?: boolean };
      };
      assert.equal(body.preview.deletedCount, testCase.expectedDeleted);
      assert.equal(body.preview.protocolUncertain, testCase.expectedUncertain);
    } finally {
      await closeLoom(loom).catch(() => {});
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
      await rm(piDir, { recursive: true, force: true });
    }
  }
});

test('active legacy no-baseline Pi-current reasoning-only strip preview matches per-item forwarding', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-legacy-pi-strip-'));
  const piDir = await realpath(await mkdtemp(join(tmpdir(), 'loom-legacy-pi-strip-pi-')));
  const sessionId = 'legacy-pi-strip-session';
  const piJsonl = (...items: unknown[]) =>
    `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
  await writeFile(
    join(piDir, `${sessionId}.jsonl`),
    piJsonl(
      { type: 'session', version: 3, id: sessionId },
      {
        type: 'message',
        id: 'u',
        parentId: null,
        message: { role: 'user', content: 'hello' },
      },
      {
        type: 'message',
        id: 'a',
        parentId: 'u',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'secret thoughts', thinkingSignature: 'sig' }],
        },
      },
    ),
  );
  const receivedBodies: Record<string, unknown>[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `resp-${receivedBodies.length}`,
          object: 'response',
          model: 'test-model',
          status: 'completed',
          output: [groupedAssistant('ok')],
          usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
        }),
      );
    });
  });
  let loom = createLoomServer({ dataDir: dir, piRoots: [piDir] });
  try {
    await loom.ready();
    const upstreamBase = await listen(upstream);
    let loomBase = await listen(loom);
    const initialRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`);
    assert.equal(initialRes.status, 200);
    const initial = (await initialRes.json()) as {
      preview: {
        baselineSource: string;
        items: Array<{ anchor: ContextAnchor; originalText: string }>;
      };
    };
    const assistantItem = initial.preview.items.find(
      (item) => item.anchor.kind === 'message' && item.anchor.role === 'assistant',
    );
    assert(assistantItem);
    const legacyAnchor = { ...assistantItem.anchor } as Record<string, unknown>;
    delete legacyAnchor.baseline;
    const legacyPlan = {
      presetIds: [],
      ops: [{ id: 'strip-legacy-reasoning', op: 'strip_reasoning', anchor: legacyAnchor }],
    };

    await closeLoom(loom);
    const db = new DatabaseSync(join(dir, 'loom.sqlite'));
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO context_edits
         (session_id, enabled, draft_json, active_json, draft_revision, active_revision, updated_at, applied_at)
       VALUES (?, 1, ?, ?, 1, 1, ?, ?)`,
    ).run(sessionId, JSON.stringify(legacyPlan), JSON.stringify(legacyPlan), now, now);
    db.close();

    loom = createLoomServer({ dataDir: dir, piRoots: [piDir] });
    await loom.ready();
    loomBase = await listen(loom);
    const previewRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit`);
    assert.equal(previewRes.status, 200);
    const before = (await previewRes.json()) as {
      preview: {
        baselineSource: string;
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
        unmatchedOps: number;
        protocolUncertain?: boolean;
        items: Array<{
          anchor: ContextAnchor;
          status: string;
          effectiveText?: string;
          originalTokens?: number;
          effectiveTokens?: number;
        }>;
      };
    };
    assert.equal(before.preview.baselineSource, 'pi-current');
    assert.equal(before.preview.deletedCount, 0);
    assert.equal(before.preview.modifiedCount, 0);
    assert.equal(before.preview.strippedReasoningCount, 1);
    assert.equal(before.preview.unmatchedOps, 0);
    assert.equal(before.preview.protocolUncertain, true);
    const previewAssistant = before.preview.items.find(
      (item) => item.anchor.kind === 'message' && item.anchor.role === 'assistant',
    );
    assert.equal(previewAssistant?.status, 'reasoning-stripped');
    assert.equal(previewAssistant?.effectiveText, '');
    assert((previewAssistant?.originalTokens ?? 0) > (previewAssistant?.effectiveTokens ?? 0));

    const payload = {
      model: 'test-model',
      stream: false,
      instructions: 'sys',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        {
          type: 'reasoning',
          id: 'rs_1',
          summary: [{ type: 'summary_text', text: 'secret thoughts' }],
        },
      ],
    };
    const send = async () => {
      const sendRes = await fetch(
        `${loomBase}/proxy/${encodeURIComponent(upstreamBase)}/responses`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-loom-session': sessionId },
          body: JSON.stringify(payload),
        },
      );
      assert.equal(sendRes.status, 200);
      await sendRes.text();
      const recordId = sendRes.headers.get('x-loom-record-id') ?? '';
      assert.ok(recordId);
      const detail = (await waitRecord(loomBase, recordId)) as {
        forwardedSame: boolean;
        contextEdit: {
          changed: boolean;
          deletedCount: number;
          modifiedCount: number;
          strippedReasoningCount: number;
          unmatchedOps: number;
        };
      };
      assert.equal(detail.forwardedSame, false);
      assert.equal(detail.contextEdit.changed, true);
      assert.equal(detail.contextEdit.deletedCount, before.preview.deletedCount);
      assert.equal(detail.contextEdit.modifiedCount, before.preview.modifiedCount);
      assert.equal(
        detail.contextEdit.strippedReasoningCount,
        before.preview.strippedReasoningCount,
      );
      assert.equal(detail.contextEdit.unmatchedOps, before.preview.unmatchedOps);
      assert.deepEqual(receivedBodies.at(-1)?.input, [payload.input[0]]);
    };
    await send();

    const toggleRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(toggleRes.status, 200);
    const toggled = (await toggleRes.json()) as {
      preview: { deletedCount: number; strippedReasoningCount: number };
    };
    assert.equal(toggled.preview.deletedCount, 0);
    assert.equal(toggled.preview.strippedReasoningCount, 1);
    const applyRes = await fetch(`${loomBase}/api/sessions/${sessionId}/context-edit/apply`, {
      method: 'POST',
    });
    assert.equal(applyRes.status, 200);
    const applied = (await applyRes.json()) as {
      preview: {
        deletedCount: number;
        modifiedCount: number;
        strippedReasoningCount: number;
      };
    };
    assert.equal(applied.preview.deletedCount, 0);
    assert.equal(applied.preview.modifiedCount, 0);
    assert.equal(applied.preview.strippedReasoningCount, 1);
    await send();
  } finally {
    await closeLoom(loom).catch(() => {});
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
    await rm(piDir, { recursive: true, force: true });
  }
});
