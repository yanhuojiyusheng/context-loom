#!/usr/bin/env node
// Run once per implementation in separate processes so peak RSS remains comparable.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Storage as StorageType } from '../src/storage.ts';

const usage =
  'node scripts/storage-refactor-benchmark.ts --storage /path/to/src/storage.ts [--sources 48] [--entries 64] [--records 240] [--output result.json]';
const args: Record<string, string> = {};
for (let i = 2; i < process.argv.length; i += 2) {
  const key = process.argv[i];
  const value = process.argv[i + 1];
  if (
    !key ||
    !['--storage', '--sources', '--entries', '--records', '--output'].includes(key) ||
    !value ||
    args[key]
  )
    throw new Error(usage);
  args[key] = value;
}
if (!args['--storage']) throw new Error(usage);
function positive(key: string, fallback: number): number {
  const value = Number(args[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${key}`);
  return value;
}
const config = {
  sources: positive('--sources', 48),
  entries: positive('--entries', 64),
  records: positive('--records', 240),
};
const modulePath = resolve(args['--storage']);
const { Storage } = (await import(pathToFileURL(modulePath).href)) as {
  Storage: typeof StorageType;
};
const directory = mkdtempSync(join(tmpdir(), 'loom-storage-comparison-'));
const database = join(directory, 'loom.sqlite');
const stamp = (i: number) => new Date(1793534400000 + i * 1000).toISOString();
function text(key: string, length: number): string {
  const seed = createHash('sha256').update(key).digest('hex');
  const line = `tool stdout ${key}: src/storage.ts:123 const content = ${seed}; check complete\n`;
  return line.repeat(Math.ceil(length / line.length)).slice(0, length);
}
function image(key: string): string {
  // Deterministic high-entropy data approximates already-compressed image bytes, rather than a
  // repeated base64 string that would make compression results unrealistically good.
  return createHash('shake256', { outputLength: 96 * 1024 })
    .update(key)
    .digest('base64');
}
function entries(source: number) {
  return Array.from({ length: config.entries }, (_, i) => {
    const commonPrefix = i < Math.floor(config.entries * 0.75);
    const owner = commonPrefix ? Math.floor(source / 4) * 4 : source;
    const key = `${owner}:${i}`;
    const role = i % 16 === 3 ? 'toolResult' : ['user', 'assistant', 'toolResult'][i % 3];
    const content: unknown[] = [{ type: 'text', text: text(key, 16 * 1024) }];
    if (i % 16 === 3) content.push({ type: 'image', mimeType: 'image/png', data: image(key) });
    const raw = {
      id: `entry-${i}`,
      parentId: i ? `entry-${i - 1}` : null,
      type: 'message',
      timestamp: stamp(i),
      message: {
        role,
        model: role === 'assistant' ? 'deepseek-flash' : undefined,
        content,
        ...(role === 'assistant'
          ? {
              responseId: `reply-${owner}-${i}`,
              usage: { input: 1000, output: 100, cacheRead: 500, cacheWrite: 0, totalTokens: 1600 },
            }
          : {}),
      },
      custom: { order: ['z', 'a'], owner, branch: !commonPrefix },
    };
    return {
      id: raw.id,
      parentId: raw.parentId,
      type: raw.type,
      timestamp: raw.timestamp,
      offset: i * 100,
      raw,
    };
  });
}
function captured(i: number) {
  const request = {
    model: 'deepseek-flash',
    messages: [
      { role: 'system', content: text('system', 4096) },
      { role: 'user', content: text(`request-${i}`, 16 * 1024) },
    ],
  };
  const raw = `data: ${JSON.stringify({ choices: [{ delta: { content: text(`response-${i}`, 8192) } }] })}\n\ndata: [DONE]\n\n`;
  const response = {
    model: 'deepseek-flash',
    choices: [{ message: { role: 'assistant', content: text(`response-${i}`, 8192) } }],
    usage: {
      prompt_tokens: 1500,
      completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 500 },
    },
    raw,
  };
  return {
    id: `record-${i}`,
    sessionId: `session-${i % config.sources}`,
    createdAt: stamp(i),
    request,
    response,
    raw,
  };
}
function footprint(): number {
  return ['', '-wal', '-shm', '-journal'].reduce((bytes, suffix) => {
    try {
      return bytes + statSync(database + suffix).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return bytes;
      throw error;
    }
  }, 0);
}
function statistics(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(sorted.length * p) - 1] ?? 0;
  return {
    count: values.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: sorted.at(-1) ?? 0,
  };
}
function timed<T>(times: number[], operation: () => T): T {
  const start = performance.now();
  const value = operation();
  times.push(performance.now() - start);
  return value;
}
const storage = new Storage(database);
let closed = false;
try {
  const piWrite: number[] = [],
    proxyWrite: number[] = [];
  const inputHash = createHash('sha256');
  let rawBytes = 0,
    peakFootprint = footprint(),
    obsoleteGenerations = 0;
  for (let s = 0; s < config.sources; s++) {
    const source = {
      id: `source-${s}`,
      sessionId: `session-${s}`,
      path: `/synthetic/${s}.jsonl`,
      root: '/synthetic',
      identity: `device:inode-${s}`,
      status: 'available',
    };
    storage.putPiSource(source);
    const rows = entries(s);
    const serialized = JSON.stringify(rows);
    inputHash.update(serialized);
    rawBytes += Buffer.byteLength(serialized);
    timed(piWrite, () =>
      storage.commitPiBatch({
        sourceId: source.id,
        generation: 0,
        expectedOffset: 0,
        offset: config.entries * 100,
        entries: rows,
        checkpoint: {
          hash: `prefix-${s}`,
          header: {
            id: source.sessionId,
            ...(s % 4 ? { parentSession: `/synthetic/${Math.floor(s / 4) * 4}.jsonl` } : {}),
          },
        },
      }),
    );
    // Retain some obsolete generations to exercise the storage cost of branch/history retention.
    if (s % 8 === 0) {
      const generation = storage.beginPiGeneration(source.id);
      let offset = 0;
      while (offset < config.entries * 100)
        offset = storage.copyPiGenerationBatch(source.id, 0, generation, offset, 16, {
          hash: 'copied',
        });
      obsoleteGenerations++;
    }
    peakFootprint = Math.max(peakFootprint, footprint());
  }
  console.error(
    `pi histories written: ${config.sources} sources / ${config.sources * config.entries} active entries`,
  );
  for (let i = 0; i < config.records; i++) {
    const item = captured(i);
    const serialized = JSON.stringify(item);
    inputHash.update(serialized);
    rawBytes += Buffer.byteLength(serialized);
    timed(proxyWrite, () => {
      storage.create({
        id: item.id,
        sessionId: item.sessionId,
        createdAt: item.createdAt,
        request: item.request,
      });
      storage.complete(item.id, {
        status: 'complete',
        response: item.response,
        rawResponse: item.raw,
        summary: { responseModel: item.response.model, usage: item.response.usage },
      });
    });
    peakFootprint = Math.max(peakFootprint, footprint());
  }
  const cold: number[] = [];
  timed(cold, () => storage.listSessionCostTotals());
  const lists: number[] = [],
    homes: number[] = [],
    costs: number[] = [],
    details: number[] = [];
  storage.listPiSources();
  storage.homeSessionPage(0, 20, 'tokens');
  for (let i = 0; i < 20; i++) {
    const sources = timed(lists, () => storage.listPiSources());
    assert.equal(sources.length, config.sources);
    timed(homes, () => storage.homeSessionPage(0, 20, 'tokens'));
    timed(costs, () => storage.listSessionCostTotals());
  }
  for (let i = 0; i < Math.min(8, config.sources); i++) {
    const expected = entries(i).map((row) => JSON.parse(JSON.stringify(row.raw)));
    const restored = timed(details, () => storage.listPiEntries(`source-${i}`));
    assert.deepEqual(
      restored.map((row) => row.raw),
      expected,
    );
    const item = captured(i % config.records);
    assert.deepEqual(storage.get(item.id)?.request, item.request);
    assert.deepEqual(storage.get(item.id)?.response, item.response);
    assert.equal(storage.get(item.id)?.rawResponse, item.raw);
  }
  storage.close();
  closed = true;
  const result = {
    node: process.version,
    platform: process.platform,
    storageModule: modulePath,
    config,
    inputHash: inputHash.digest('hex'),
    rawInputBytes: rawBytes,
    obsoleteGenerations,
    databaseBytes: footprint(),
    peakFootprintBytes: peakFootprint,
    peakRssBytes: process.resourceUsage().maxRSS * 1024,
    timingsMs: {
      piBatchWrite: statistics(piWrite),
      proxyCreateComplete: statistics(proxyWrite),
      piSourceList: statistics(lists),
      homeTokensPage: statistics(homes),
      costCold: statistics(cold),
      costWarm: statistics(costs),
      piFullSourceDetail: statistics(details),
    },
    limitations:
      'Synthetic data; warm SQLite/OS caches; full-source detail still materializes a whole source. RSS includes deterministic payload generation. Excludes HTTP and tokenizer work. Input hash must match between runs. Final database size is after closing/checkpointing; peak footprint is sampled after writes.',
  };
  if (args['--output'])
    writeFileSync(resolve(args['--output']), `${JSON.stringify(result, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
  console.log(JSON.stringify(result, null, 2));
} finally {
  if (!closed) storage.close();
  rmSync(directory, { recursive: true, force: true });
}
