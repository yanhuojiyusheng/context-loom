import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';

export type PiScanStamp = { path: string; stamp: string };

export function piScanStamp(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}:${stats.mode}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

export interface IntegritySegment {
  offset: number;
  length: number;
  hash: string;
}

/** Hash just the requested interval, using bounded memory. */
export async function hashSegment(
  handle: FileHandle,
  offset: number,
  length: number,
): Promise<IntegritySegment> {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length <= 0 ||
    !Number.isSafeInteger(offset + length)
  )
    throw new Error('Invalid segment');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(Math.min(length, 1024 * 1024));
  let read = 0;
  while (read < length) {
    const result = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, length - read),
      offset + read,
    );
    if (!result.bytesRead) throw new Error('File truncated during segment verification');
    hash.update(buffer.subarray(0, result.bytesRead));
    read += result.bytesRead;
  }
  return { offset, length, hash: hash.digest('hex') };
}

/** Validate stored boundaries without reading file contents. */
function segmentEnd(segments: readonly IntegritySegment[]): number | undefined {
  if (!segments.length) return undefined;
  let end = 0;
  for (const segment of segments) {
    if (
      segment.offset !== end ||
      !/^[0-9a-f]{64}$/.test(segment.hash) ||
      !Number.isSafeInteger(segment.length) ||
      segment.length <= 0 ||
      !Number.isSafeInteger(end + segment.length)
    )
      return undefined;
    end += segment.length;
  }
  return end;
}

export function segmentFingerprint(
  segments: readonly IntegritySegment[],
  expectedEnd: number,
): string {
  if (
    !Number.isSafeInteger(expectedEnd) ||
    expectedEnd <= 0 ||
    segmentEnd(segments) !== expectedEnd
  )
    throw new Error('Invalid segment checkpoint');
  const hash = createHash('sha256').update('loom/pi/segments/v1\n');
  for (const segment of segments)
    hash.update(`${segment.offset}:${segment.length}:${segment.hash}\n`);
  return hash.digest('hex');
}

/** Append a segment without reading previously verified bytes. */
export async function appendSegment(
  handle: FileHandle,
  segments: readonly IntegritySegment[],
  end: number,
): Promise<IntegritySegment[]> {
  const offset = segmentEnd(segments);
  if (offset === undefined || !Number.isSafeInteger(end) || end < offset)
    throw new Error('Invalid segment checkpoint');
  if (end === offset) return segments.map((segment) => ({ ...segment }));
  return [
    ...segments.map((segment) => ({ ...segment })),
    await hashSegment(handle, offset, end - offset),
  ];
}

/** Re-read all recorded segments to detect changed prefixes. */
export async function verifySegments(
  handle: FileHandle,
  segments: readonly IntegritySegment[],
  expectedEnd: number,
): Promise<boolean> {
  if (
    !Number.isSafeInteger(expectedEnd) ||
    expectedEnd <= 0 ||
    segmentEnd(segments) !== expectedEnd
  )
    return false;
  let offset = 0;
  for (const segment of segments) {
    if (
      segment.offset !== offset ||
      !/^[0-9a-f]{64}$/.test(segment.hash) ||
      !Number.isSafeInteger(segment.length) ||
      segment.length <= 0 ||
      !Number.isSafeInteger(offset + segment.length)
    )
      return false;
    try {
      const actual = await hashSegment(handle, offset, segment.length);
      if (actual.hash !== segment.hash) return false;
    } catch {
      return false;
    }
    offset += segment.length;
  }
  return segments.length > 0;
}
