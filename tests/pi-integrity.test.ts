import assert from 'node:assert/strict';
import type { FileHandle } from 'node:fs/promises';
import { appendFile, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  appendSegment,
  hashSegment,
  segmentFingerprint,
  verifySegments,
} from '../src/pi-integrity.ts';

test('appending a segment reads only the new byte range', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-integrity-'));
  try {
    const path = join(dir, 'history');
    await writeFile(path, 'prefix');
    const handle = await open(path, 'r');
    try {
      const first = await hashSegment(handle, 0, 6);
      await appendFile(path, 'tail');
      const positions: number[] = [];
      const observed = {
        read: async (buffer: Buffer, offset: number, length: number, position: number) => {
          positions.push(position);
          return handle.read(buffer, offset, length, position);
        },
      } as unknown as FileHandle;
      const segments = await appendSegment(observed, [first], 10);
      assert.notEqual(segmentFingerprint(segments, 10), segmentFingerprint([first], 6));
      assert.equal(segmentFingerprint(segments, 10), segmentFingerprint([...segments], 10));
      assert.throws(() => segmentFingerprint([first], 10), /Invalid/);
      assert.deepEqual(positions, [6]);
      assert.equal(await verifySegments(handle, segments, 10), true);
      await assert.rejects(appendSegment(observed, [first], 5), /Invalid/);
      await assert.rejects(appendSegment(observed, [{ ...first, offset: 1 }], 10), /Invalid/);
      await writeFile(path, 'PREFIXtail');
      assert.equal(await verifySegments(handle, segments, 10), false);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('segment integrity verifies old and appended bytes and detects prefix rewrites', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-integrity-'));
  const path = join(dir, 'history');
  try {
    await writeFile(path, 'first\n');
    const handle = await open(path, 'r');
    try {
      const first = await hashSegment(handle, 0, 6);
      await appendFile(path, 'second\n');
      const second = await hashSegment(handle, 6, 7);
      assert.equal(await verifySegments(handle, [first, second], 13), true);
      assert.equal(await verifySegments(handle, [first], 13), false);
      assert.equal(await verifySegments(handle, [first, second], 6), false);
      await writeFile(path, 'FIRST\nsecond\n');
      assert.equal(await verifySegments(handle, [first, second], 13), false);
      await assert.rejects(hashSegment(handle, 0, 100), /truncated/);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('segment verification rejects gaps, overlaps, invalid lengths and hashes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-integrity-'));
  try {
    const path = join(dir, 'history');
    await writeFile(path, 'abc');
    const handle = await open(path, 'r');
    try {
      const first = await hashSegment(handle, 0, 3);
      assert.equal(await verifySegments(handle, [{ ...first, offset: 1 }], 4), false);
      assert.equal(await verifySegments(handle, [first, first], 6), false);
      assert.equal(await verifySegments(handle, [{ ...first, hash: 'invalid' }], 3), false);
      await assert.rejects(hashSegment(handle, -1, 1), /Invalid/);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
