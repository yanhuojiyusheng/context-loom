#!/usr/bin/env node
// Compare schema11 and incremental storage in independent processes using identical inputs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { PiPayloadStore as PayloadType } from '../src/pi-payload.ts';
import type { Storage as StorageType } from '../src/storage.ts';

const usage =
  'node scripts/storage-incremental-benchmark.ts --storage /path/to/src/storage.ts [--requests 1000] [--output result.json]';
const args: Record<string, string> = {};
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i],
    value = process.argv[i + 1];
  if (!key || !['--storage', '--requests', '--output'].includes(key) || !value || args[key])
    throw new Error(usage);
  args[key] = value;
}
if (!args['--storage']) throw new Error(usage);
const requests = Number(args['--requests'] ?? 1000);
if (!Number.isSafeInteger(requests) || requests < 2)
  throw new Error('requests must be an integer >= 2');
const modulePath = resolve(args['--storage']);
const { Storage } = (await import(pathToFileURL(modulePath).href)) as {
  Storage: typeof StorageType;
};
const { PiPayloadStore } = (await import(
  new URL('./pi-payload.ts', pathToFileURL(modulePath)).href
)) as { PiPayloadStore: typeof PayloadType };
const directory = mkdtempSync(join(tmpdir(), 'loom-incremental-benchmark-'));
const database = join(directory, 'loom.sqlite'),
  cacheDirectory = join(directory, 'pi-payloads');
const storage = new Storage(database);
const incremental = typeof storage.putPiPayload === 'function';
const payloads = new PiPayloadStore(
  cacheDirectory,
  incremental
    ? {
        async putPiPayload(key, body, at) {
          storage.putPiPayload(key, body, at);
        },
        async readPiPayload(key) {
          return storage.readPiPayload(key);
        },
        async listPiPayloads() {
          return storage.listPiPayloads();
        },
        async deletePiPayloads(entries) {
          storage.deletePiPayloads(entries);
        },
      }
    : undefined,
);
const stamp = (i: number) => new Date(1793534400000 + i * 1000).toISOString();
const entropy = (key: string, bytes: number) =>
  createHash('shake256', { outputLength: bytes }).update(key).digest('base64');
const image = entropy('same-compressed-image', 96 * 1024),
  editable = entropy('editable-large-output', 48 * 1024);
const messages: Record<string, unknown>[] = [];
const rawMessage = (i: number) => ({
  role: i % 2 ? 'assistant' : 'user',
  content: `turn ${i}: ${entropy(`message-${i}`, 384)}\nWindows\0😀\r\n`,
});
function body(i: number) {
  const revision = Math.floor(i / 32),
    at = (revision * 257) % editable.length;
  messages[0] = {
    role: 'user',
    content: [
      { type: 'text', text: `${editable.slice(0, at)} revised-${revision} ${editable.slice(at)}` },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } },
    ],
  };
  messages.push(rawMessage(i));
  return {
    model: 'captured-model',
    messages: [...messages],
    tools: [
      {
        type: 'function',
        function: {
          name: 'inspect',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
    ],
    stream: true,
    unknown: { z: '\0😀', a: [null, false] },
  };
}
function size(path: string): number {
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  return info.isDirectory()
    ? readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0)
    : info.size;
}
function footprint() {
  return size(directory);
}
function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: values.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1] ?? 0,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0,
    max: sorted.at(-1) ?? 0,
  };
}
function timed<T>(times: number[], fn: () => T): T {
  const begin = performance.now();
  const result = fn();
  times.push(performance.now() - begin);
  return result;
}
const writes: number[] = [],
  cacheWrites: number[] = [],
  reads: number[] = [],
  comparisons: number[] = [],
  piWrites: number[] = [];
const inputHash = createHash('sha256');
let rawInputBytes = 0,
  peakFootprint = 0,
  lastRaw = '',
  lastKey = '',
  closed = false;
let finalBody: ReturnType<typeof body> | undefined;
try {
  for (let i = 0; i < requests; i++) {
    const request = body(i),
      forwarded = { ...request, model: 'forwarded-model' };
    const raw = JSON.stringify(request, null, 2),
      rawResponse = `data: {"id":${i},"text":"ok"}\n\ndata: [DONE]\n\n`;
    const response = {
      id: `response-${i}`,
      model: 'deepseek-flash',
      choices: [{ message: { role: 'assistant', content: `answer ${i}` } }],
      raw: rawResponse,
    };
    inputHash.update(raw).update(JSON.stringify(forwarded)).update(JSON.stringify(response));
    rawInputBytes +=
      Buffer.byteLength(raw) +
      Buffer.byteLength(JSON.stringify(forwarded)) +
      Buffer.byteLength(JSON.stringify(response));
    timed(writes, () => {
      storage.create({
        id: `record-${i}`,
        sessionId: 'long-session',
        createdAt: stamp(i),
        request,
        forwardedRequest: forwarded,
      });
      storage.complete(`record-${i}`, { status: 'complete', response, rawResponse });
    });
    const begin = performance.now();
    lastKey = await payloads.put('long-session', raw);
    cacheWrites.push(performance.now() - begin);
    lastRaw = raw;
    if (i === 0 || i === Math.floor(requests / 2) || i === requests - 1) {
      const stored = storage.get(`record-${i}`);
      assert.deepEqual(stored?.request, request);
      assert.deepEqual(stored?.forwardedRequest, forwarded);
      assert.deepEqual(stored?.response, response);
      assert.equal(stored?.rawResponse, rawResponse);
    }
    if (i % 20 === 0) peakFootprint = Math.max(peakFootprint, footprint());
    finalBody = request;
    if ((i + 1) % 100 === 0) process.stderr.write(`stored ${i + 1}/${requests}\n`);
  }
  assert.ok(finalBody);
  const rows = finalBody.messages.map((message, i) => ({
    id: `entry-${i}`,
    parentId: i ? `entry-${i - 1}` : null,
    type: 'message',
    timestamp: stamp(i),
    offset: i,
    raw: { id: `entry-${i}`, type: 'message', message },
  }));
  const serializedRows = JSON.stringify(rows);
  // The same large image/text also occurs in Pi history, including copies with different metadata.
  for (let s = 0; s < 2; s++) {
    const sourceId = `pi-${s}`;
    inputHash.update(JSON.stringify({ sourceId, rows }));
    rawInputBytes += Buffer.byteLength(serializedRows);
    storage.putPiSource({
      id: sourceId,
      sessionId: 'long-session',
      path: `/synthetic/pi-${s}.jsonl`,
      root: '/synthetic',
      identity: `inode-${s}`,
      status: 'available',
    });
    timed(piWrites, () =>
      storage.commitPiBatch({
        sourceId,
        generation: 0,
        expectedOffset: 0,
        offset: rows.length,
        entries: rows,
        checkpoint: { hash: 'fixed', header: { id: 'long-session' } },
      }),
    );
  }
  assert.deepEqual(storage.listPiEntries('pi-1')[0]?.raw, rows[0]?.raw);
  // Let the existing asynchronous cache pruning finish without including it in random-read times.
  const cacheLimit = Math.min(requests, 200 + (requests % 20)),
    settleDeadline = performance.now() + 10000;
  while (true) {
    let count = 0;
    if (incremental) count = storage.listPiPayloads().length;
    else {
      try {
        count = readdirSync(cacheDirectory).filter((name) =>
          /^[a-f0-9]{16}\.json$/.test(name),
        ).length;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (count <= cacheLimit) break;
    if (performance.now() > settleDeadline) throw new Error('Cache pruning did not settle');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(await payloads.read(lastKey), lastRaw);
  for (let i = 0; i < 24; i++) {
    const index = (i * 7919 + 13) % requests;
    timed(reads, () => {
      const record = storage.get(`record-${index}`);
      assert.ok(record);
      assert.equal((record.request.messages as unknown[]).length, index + 2);
    });
  }
  for (let i = 0; i < 30; i++) {
    const after = 1 + ((i * 7919 + 13) % (requests - 1)),
      before = Math.max(0, after - (i % 3 ? 1 : 17));
    timed(comparisons, () => {
      if (incremental) {
        const difference = storage.compareRequests(`record-${before}`, `record-${after}`);
        assert.ok(difference);
        assert.equal(difference.equal, false);
      } else {
        const left = storage.get(`record-${before}`),
          right = storage.get(`record-${after}`);
        assert.ok(left && right);
        assert.notEqual(JSON.stringify(left.request), JSON.stringify(right.request));
      }
    });
  }
  peakFootprint = Math.max(peakFootprint, footprint());
  storage.close();
  closed = true;
  const db = new DatabaseSync(database, { readOnly: true });
  let schema: number,
    counts: Record<string, number>,
    content: Record<string, unknown> | null = null;
  try {
    schema = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    counts = {};
    for (const table of [
      'records',
      'units',
      'refs',
      'pi_entries',
      ...(incremental
        ? ['request_snapshots', 'content_objects', 'content_chunks', 'content_parts', 'pi_payloads']
        : []),
    ])
      counts[table] = Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
    if (incremental)
      content = {
        snapshotMaxDepth: db.prepare('SELECT max(depth) AS n FROM request_snapshots').get()?.n,
        inlineBytes: db
          .prepare('SELECT coalesce(sum(length(body)),0) AS n FROM content_objects')
          .get()?.n,
        chunkBytes: db
          .prepare('SELECT coalesce(sum(length(body)),0) AS n FROM content_chunks')
          .get()?.n,
        logicalObjectBytes: db.prepare('SELECT sum(raw_size) AS n FROM content_objects').get()?.n,
      };
  } finally {
    db.close();
  }
  // Linux VmHWM excludes the inherited pre-exec high-water mark of the tool launcher.
  let maxRSSBytes = process.resourceUsage().maxRSS * 1024;
  let maxRSSOrigin = 'resourceUsage';
  try {
    const highWater = /^VmHWM:\s+(\d+) kB$/m.exec(readFileSync('/proc/self/status', 'utf8'));
    if (highWater?.[1]) {
      maxRSSBytes = Number(highWater[1]) * 1024;
      maxRSSOrigin = 'proc-self-VmHWM';
    }
  } catch {
    /* non-Linux fallback */
  }
  const result = {
    implementation: { module: modulePath, schema, node: process.version, incremental },
    config: {
      requests,
      editedTextBytes: Buffer.byteLength(editable),
      imageBase64Bytes: Buffer.byteLength(image),
      rootEditEvery: 32,
      recentPayloads: 200,
    },
    inputHash: inputHash.digest('hex'),
    rawInputBytes,
    counts,
    content,
    bytes: {
      database: size(database),
      cacheFiles: size(cacheDirectory),
      total: footprint(),
      sampledPeakFootprint: peakFootprint,
    },
    milliseconds: {
      createAndComplete: stats(writes),
      rawPayloadPut: stats(cacheWrites),
      randomGet: stats(reads),
      comparison: stats(comparisons),
      piBatch: stats(piWrites),
    },
    comparisonStrategy: incremental
      ? 'manifest hashes and ordered splices'
      : 'two full request reads and equality, no text diff',
    maxRSSBytes,
    maxRSSOrigin,
    limitations: [
      'Deterministic synthetic workload; not a prediction for existing history.',
      'Old cache uses its original file backend; new cache uses synchronous adapters to the same storage implementation, not HTTP/worker scheduling.',
      'Comparison baseline only loads two requests and checks equality; it does not compute a line diff.',
      'Filesystem cache is warm; peak RSS includes input generation; timings are machine-specific.',
    ],
  };
  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (args['--output']) writeFileSync(resolve(args['--output']), json, { flag: 'wx' });
  process.stdout.write(json);
} finally {
  if (!closed) storage.close();
  rmSync(directory, { recursive: true, force: true });
}
