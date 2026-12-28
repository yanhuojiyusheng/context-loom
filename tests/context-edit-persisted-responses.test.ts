import './isolate-pi.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ContextAnchor, ContextEditPlan } from '../src/context-edit.ts';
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
