#!/usr/bin/env node
// Exercises the real Storage implementation using a fresh disposable database.
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { cpus, freemem, tmpdir, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { Storage } from '../src/storage.ts';

const usage = `Usage: node scripts/storage-benchmark.ts --target raw|db --size 2GB|5GB|20GB|<bytes> [--temp-root PATH] [--output PATH]
Runs deterministic synthetic sessions using the application Storage implementation.
Sizes accept GB, GiB, MB, MiB, KB, KiB, or bytes. Output is JSON.
Raw bytes count request JSON, response JSON and raw response; the implicit
forwarded request and record metadata are excluded. Database size includes sidecars.
Targets are minima, exceeded by up to one record. Temporary files are removed.
Progress goes to stderr. --output saves the JSON to a new file as well as stdout;
it refuses to overwrite an existing file. Keep that file outside temporary roots.
Example: node scripts/storage-benchmark.ts --target raw --size 1MiB`;

function options(args: string[]) {
  if (args.includes('--help')) {
    console.log(usage);
    process.exit(0);
  }
  const values: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    const value = args[i + 1];
    if (
      !key ||
      !['--target', '--size', '--temp-root', '--output'].includes(key) ||
      !value ||
      values[key]
    )
      throw new Error(`Invalid argument: ${key}`);
    values[key] = value;
  }
  if (!values['--target'] || !['raw', 'db'].includes(values['--target']) || !values['--size'])
    throw new Error(usage);
  const match = /^(\d+)(GB|GiB|MB|MiB|KB|KiB)?$/i.exec(values['--size']);
  if (!match) throw new Error(`Invalid size: ${values['--size']}`);
  const factors: Record<string, number> = {
    GB: 1e9,
    GIB: 1024 ** 3,
    MB: 1e6,
    MIB: 1024 ** 2,
    KB: 1e3,
    KIB: 1024,
  };
  const size = Number(match[1]) * (factors[match[2]?.toUpperCase() ?? ''] ?? 1);
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new Error('Size must be a positive safe integer');
  return {
    target: values['--target'],
    size,
    root: resolve(values['--temp-root'] ?? tmpdir()),
    output: values['--output'] ? resolve(values['--output']) : undefined,
  };
}
function footprint(path: string) {
  return ['', '-wal', '-shm', '-journal'].reduce((sum, suffix) => {
    try {
      return sum + statSync(path + suffix).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return sum;
      throw error;
    }
  }, 0);
}
function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const p = (n: number) => (sorted.length ? sorted[Math.ceil(sorted.length * n) - 1] : null);
  return {
    count: values.length,
    mean: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null,
    p50: p(0.5),
    p95: p(0.95),
    p99: p(0.99),
    max: sorted.at(-1) ?? null,
  };
}
// One extendable-output hash per payload avoids repeatedly hashing 64-byte blocks.
// The key still makes each message deterministic and distinct across records.
function payload(key: string, length: number): string {
  return createHash('shake256', { outputLength: Math.ceil(length / 2) })
    .update(key)
    .digest('hex')
    .slice(0, length);
}
let cachedSession = -1;
let cachedMessages: string[] = [];
function record(index: number) {
  const session = Math.floor(index / 32);
  const turn = index % 32;
  const highReuse = session % 2 === 0;
  if (session !== cachedSession) {
    cachedSession = session;
    cachedMessages = [];
  }
  const messages = highReuse
    ? Array.from({ length: turn + 1 }, (_, i) => {
        if (cachedMessages[i] === undefined)
          cachedMessages[i] =
            `Session message ${i}: ${payload(`session:${session}:message:${i}`, 1024)}`;
        return { role: i % 2 ? 'assistant' : 'user', content: cachedMessages[i] };
      })
    : Array.from({ length: 8 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        content: `Independent message ${i}: ${payload(`record:${index}:message:${i}`, 1024)}`,
      }));
  const request = {
    model: 'synthetic-model',
    messages,
    tools: [
      {
        type: 'function',
        function: {
          name: 'lookup',
          description: 'Look up a value',
          parameters: { type: 'object', properties: { query: { type: 'string' } } },
        },
      },
    ],
  };
  const response = {
    id: `response-${index}`,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: payload(`response:${index}`, 1024) },
        finish_reason: 'stop',
      },
    ],
  };
  return {
    id: `record-${index}`,
    sessionId: `session-${session}`,
    createdAt: new Date(1700000000000 + index * 1000).toISOString(),
    request,
    response,
    rawResponse: JSON.stringify(response),
    highReuse,
  };
}
function main() {
  const config = options(process.argv.slice(2));
  const disk = statfsSync(config.root);
  const free = disk.bavail * disk.bsize;
  if (free < config.size * 1.2 + 64 * 1024 ** 2)
    throw new Error('Insufficient free space: requires target size plus 20% and 64 MiB');
  const dir = mkdtempSync(join(config.root, 'loom-sqlite-benchmark-'));
  const path = join(dir, 'benchmark.sqlite');
  let storage: Storage | undefined;
  try {
    storage = new Storage(path);
    const writes: number[] = [];
    let rawBytes = 0;
    let count = 0;
    let highReuseRequests = 0;
    const started = performance.now();
    let lastProgress = started;
    console.error(`Benchmark writing: target=${config.target}, bytes=${config.size}, temp=${dir}`);
    do {
      const item = record(count);
      const start = performance.now();
      storage.create({
        id: item.id,
        sessionId: item.sessionId,
        createdAt: item.createdAt,
        request: item.request,
        summary: { model: 'synthetic-model' },
      });
      storage.complete(item.id, {
        status: 'complete',
        response: item.response,
        rawResponse: item.rawResponse,
      });
      writes.push(performance.now() - start);
      rawBytes +=
        Buffer.byteLength(JSON.stringify(item.request)) +
        Buffer.byteLength(JSON.stringify(item.response)) +
        Buffer.byteLength(item.rawResponse);
      if (item.highReuse) highReuseRequests++;
      count++;
      const now = performance.now();
      if (now - lastProgress >= 5000) {
        const current = config.target === 'raw' ? rawBytes : footprint(path);
        const elapsed = (now - started) / 1000;
        const eta = current > 0 ? Math.max(0, ((config.size - current) * elapsed) / current) : 0;
        console.error(
          `Writing: ${count} records, ${current}/${config.size} bytes (${((100 * current) / config.size).toFixed(1)}%), ${elapsed.toFixed(1)}s elapsed, ~${eta.toFixed(1)}s remaining`,
        );
        lastProgress = now;
      }
      if (count % 32 === 0) {
        const remaining = statfsSync(config.root);
        if (remaining.bavail * remaining.bsize < 64 * 1024 ** 2)
          throw new Error('Stopping: less than 64 MiB free space remains');
      }
    } while ((config.target === 'raw' ? rawBytes : footprint(path)) < config.size);
    const writeSeconds = (performance.now() - started) / 1000;
    const databaseBytes = footprint(path);
    const summaryTimes: number[] = [];
    console.error(
      `Write complete: ${count} records, ${rawBytes} raw bytes, ${databaseBytes} database bytes; checking summaries`,
    );
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      const summaries = storage.list();
      summaryTimes.push(performance.now() - start);
      if (summaries.length !== count) throw new Error('Summary count mismatch');
    }
    const sampleCount = Math.min(count, 20);
    const indices = Array.from({ length: sampleCount }, (_, i) =>
      Math.floor((i * count) / sampleCount),
    );
    const detailTimes: number[] = [];
    const deleteTimes: number[] = [];
    console.error(`Checking and deleting ${sampleCount} sampled records`);
    for (const index of indices) {
      const expected = record(index);
      let start = performance.now();
      const actual = storage.get(expected.id);
      detailTimes.push(performance.now() - start);
      if (
        !actual ||
        JSON.stringify(actual.request) !== JSON.stringify(expected.request) ||
        JSON.stringify(actual.forwardedRequest) !== JSON.stringify(expected.request) ||
        JSON.stringify(actual.response) !== JSON.stringify(expected.response) ||
        actual.rawResponse !== expected.rawResponse
      )
        throw new Error(`Detail mismatch: ${expected.id}`);
      start = performance.now();
      const deleted = storage.delete(expected.id);
      deleteTimes.push(performance.now() - start);
      if (!deleted || storage.get(expected.id) !== undefined)
        throw new Error(`Delete failed: ${expected.id}`);
    }
    const afterDeleteBytes = footprint(path);
    const result = JSON.stringify(
      {
        implementation: 'src/storage.ts',
        target: config.target,
        requestedBytes: config.size,
        machine: {
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          cpu: cpus()[0]?.model,
          cpuCount: cpus().length,
          totalMemoryBytes: totalmem(),
          freeMemoryBytes: freemem(),
          initialFreeDiskBytes: free,
        },
        distribution: {
          seed: 'fixed SHAKE256 keys, no randomness',
          requestsPerSession: 32,
          sessionMix: 'alternating high and low reuse sessions',
          highReuse: 'cumulative 1–32 messages per request, each message 1024 hex characters',
          lowReuse: '8 unique messages per request, each 1024 hex characters',
          tool: 'one shared tool definition per request, deduplicated within session',
          response: '1024 hex characters, represented as JSON and raw JSON',
          highReuseRequests,
          lowReuseRequests: count - highReuseRequests,
          samples: 'up to 20 evenly spaced records; 5 full-list queries',
        },
        results: {
          requests: count,
          rawBytes,
          databaseBytes,
          afterDeleteBytes,
          writeSeconds,
          requestsPerSecond: count / writeSeconds,
          writeLatencyMs: stats(writes),
          summaryLatencyMs: stats(summaryTimes),
          detailLatencyMs: stats(detailTimes),
          deleteLatencyMs: stats(deleteTimes),
          memory: process.memoryUsage(),
        },
        limitations: [
          'Synthetic workload; no proxy or concurrent traffic',
          'Write latency includes create and complete transactions; throughput includes data generation',
          'list() returns all summaries; samples share a warm process and cache',
          'SQLite may retain freed pages after deletion; sizes include existing sidecars',
          'Memory is sampled after operations, not peak RSS',
          'Raw size excludes the implicit forwarded copy and metadata; response and rawResponse are counted separately',
        ],
      },
      null,
      2,
    );
    if (config.output) {
      writeFileSync(config.output, `${result}\n`, { flag: 'wx' });
      console.error(`Result saved: ${config.output}`);
    }
    console.log(result);
  } finally {
    try {
      storage?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
