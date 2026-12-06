import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { jsonHash } from './storage-codec.ts';
import type { ContentStore } from './storage-content.ts';

export type SnapshotEntry = [string, 'value', unknown] | [string, 'refs', number[]];
const maxDepth = 16;
type Patch = [number, number, string];

export function snapshotUnits(text: string): Set<number> {
  const entries = JSON.parse(text) as SnapshotEntry[];
  if (!Array.isArray(entries)) throw new Error('Invalid request snapshot');
  const ids = new Set<number>();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 3 || typeof entry[0] !== 'string')
      throw new Error('Invalid request snapshot entry');
    if (entry[1] === 'refs') {
      if (!Array.isArray(entry[2])) throw new Error('Invalid request snapshot references');
      for (const id of entry[2]) {
        if (!Number.isSafeInteger(id) || id < 1) throw new Error('Invalid request snapshot unit');
        ids.add(id);
      }
    } else if (entry[1] !== 'value') throw new Error('Invalid request snapshot kind');
  }
  return ids;
}

function patch(previous: string, next: string): Patch {
  let prefix = 0;
  while (prefix < previous.length && prefix < next.length && previous[prefix] === next[prefix])
    prefix++;
  let suffix = 0;
  while (
    suffix < previous.length - prefix &&
    suffix < next.length - prefix &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  )
    suffix++;
  return [prefix, previous.length - prefix - suffix, next.slice(prefix, next.length - suffix)];
}

/** A checkpoint every <=16 deltas bounds restoration independently of a session's length. */
export class SnapshotStore {
  private readonly db: DatabaseSync;
  private readonly content: ContentStore;
  private readonly byHash: StatementSync;
  private readonly recent: StatementSync;
  private readonly byId: StatementSync;
  private readonly insertSnapshot: StatementSync;
  private readonly insertRef: StatementSync;
  private readonly removeSnapshot: StatementSync;
  private readonly snapshotRefs: StatementSync;
  constructor(db: DatabaseSync, content: ContentStore) {
    this.db = db;
    this.content = content;
    this.byHash = db.prepare('SELECT id FROM request_snapshots WHERE scope=? AND hash=?');
    this.recent = db.prepare(
      'SELECT id,depth FROM request_snapshots WHERE scope=? ORDER BY id DESC LIMIT 2',
    );
    this.byId = db.prepare(
      'SELECT hash,raw_size,body,parent_id,depth,scope FROM request_snapshots WHERE id=?',
    );
    this.insertSnapshot = db.prepare(
      'INSERT INTO request_snapshots(scope,hash,raw_size,body,parent_id,depth) VALUES(?,?,?,?,?,?)',
    );
    this.insertRef = db.prepare('INSERT INTO refs(snapshot_id,unit_id) VALUES(?,?)');
    this.removeSnapshot = db.prepare(`DELETE FROM request_snapshots WHERE id=?
      AND NOT EXISTS(SELECT 1 FROM records WHERE request=request_snapshots.id)
      AND NOT EXISTS(SELECT 1 FROM records WHERE forwarded_request=request_snapshots.id)
      AND NOT EXISTS(SELECT 1 FROM request_snapshots AS child WHERE parent_id=request_snapshots.id)
      RETURNING parent_id, body`);
    this.snapshotRefs = db.prepare('SELECT unit_id FROM refs WHERE snapshot_id=?');
  }

  save(scope: string, text: string): number {
    const hash = jsonHash(text);
    const existing = this.byHash.get(scope, hash);
    if (existing) {
      if (this.read(Number(existing.id)) !== text)
        throw new Error('Request snapshot hash collision');
      return Number(existing.id);
    }
    const units = snapshotUnits(text);
    // Received and forwarded snapshots interleave. The last two candidates cover both streams.
    const candidates = this.recent.all(scope);
    const readCache = new Map<number, { text: string; depth: number; scope: string }>();
    let best: { id: number; depth: number; base: string; delta: string } | undefined;
    for (const candidate of candidates) {
      const base = this.readWithCache(Number(candidate.id), readCache);
      const delta = JSON.stringify(patch(base, text));
      if (!best || delta.length < best.delta.length)
        best = { id: Number(candidate.id), depth: Number(candidate.depth), base, delta };
    }
    let parent: number | null = null;
    let depth = 0;
    let payload = text;
    // Select before enforcing depth: repeatedly falling back to an old shallow base defeats checkpoints.
    if (best && best.depth < maxDepth && best.delta.length + 32 < text.length) {
      parent = best.id;
      depth = best.depth + 1;
      payload = best.delta;
      for (const id of snapshotUnits(best.base)) units.delete(id);
    }
    const body = this.content.put(payload);
    const id = Number(
      this.insertSnapshot.run(scope, hash, Buffer.byteLength(text), body, parent, depth)
        .lastInsertRowid,
    );
    for (const unit of units) this.insertRef.run(id, unit);
    return id;
  }

  read(id: number, cache?: Map<number, { text: string; depth: number; scope: string }>): string {
    return this.readWithCache(id, cache);
  }

  private readWithCache(
    id: number,
    cache?: Map<number, { text: string; depth: number; scope: string }>,
  ): string {
    const hit = cache?.get(id);
    if (hit) return hit.text;
    const chain: {
      id: number;
      hash: string;
      size: number;
      body: number;
      parent: number | null;
      depth: number;
    }[] = [];
    let next: number | null = id;
    let scope: string | undefined;
    let base: { text: string; depth: number; scope: string } | undefined;
    while (next !== null) {
      const cached = cache?.get(next);
      if (cached) {
        if (scope !== undefined && cached.scope !== scope)
          throw new Error(`Corrupt request snapshot scope ${next}`);
        scope = cached.scope;
        base = cached;
        break;
      }
      if (chain.length > maxDepth)
        throw new Error('Corrupt request snapshot: parent chain too deep');
      const row: Record<string, unknown> | undefined = this.byId.get(next);
      if (!row) throw new Error(`Missing request snapshot parent ${next}`);
      if (scope !== undefined && row.scope !== scope)
        throw new Error(`Corrupt request snapshot scope ${next}`);
      scope = String(row.scope);
      chain.push({
        id: next,
        hash: String(row.hash),
        size: Number(row.raw_size),
        body: Number(row.body),
        parent: row.parent_id === null ? null : Number(row.parent_id),
        depth: Number(row.depth),
      });
      next = row.parent_id === null ? null : Number(row.parent_id);
    }
    let text = base?.text ?? '';
    let depth = base?.depth ?? -1;
    for (const row of chain.reverse()) {
      if (row.depth !== depth + 1) throw new Error(`Corrupt request snapshot depth ${row.id}`);
      depth = row.depth;
      const payload = this.content.read(row.body);
      if (row.parent === null) text = payload;
      else {
        const delta = JSON.parse(payload) as Patch;
        if (
          !Array.isArray(delta) ||
          delta.length !== 3 ||
          !Number.isSafeInteger(delta[0]) ||
          !Number.isSafeInteger(delta[1]) ||
          delta[0] < 0 ||
          delta[1] < 0 ||
          delta[0] + delta[1] > text.length ||
          typeof delta[2] !== 'string'
        )
          throw new Error(`Corrupt request snapshot patch ${row.id}`);
        text = text.slice(0, delta[0]) + delta[2] + text.slice(delta[0] + delta[1]);
      }
      if (Buffer.byteLength(text) !== row.size || jsonHash(text) !== row.hash)
        throw new Error(`Corrupt request snapshot ${row.id}: size or hash differs`);
      if (cache && scope !== undefined) cache.set(row.id, { text, depth, scope });
    }
    return text;
  }

  release(ids: readonly number[]): { units: number[]; bodies: number[] } {
    const units = new Set<number>();
    const bodies: number[] = [];
    const pending = new Set(ids);
    // A parent's last child may disappear later in this walk, so it can be queued again.
    for (const id of pending) {
      pending.delete(id);
      const touched = this.snapshotRefs.all(id);
      const removed = this.removeSnapshot.get(id);
      if (!removed) continue;
      for (const row of touched) units.add(Number(row.unit_id));
      bodies.push(Number(removed.body));
      if (removed.parent_id !== null) pending.add(Number(removed.parent_id));
    }
    return { units: [...units], bodies };
  }

  collect(): number[] {
    // Only leaves can be deleted. A removed record's base remains while any child needs it.
    const leaves = `SELECT s.id FROM request_snapshots s
      WHERE NOT EXISTS(SELECT 1 FROM records WHERE request=s.id)
        AND NOT EXISTS(SELECT 1 FROM records WHERE forwarded_request=s.id)
        AND NOT EXISTS(SELECT 1 FROM request_snapshots WHERE parent_id=s.id)`;
    const touched = this.db.prepare(
      `SELECT DISTINCT unit_id FROM refs WHERE snapshot_id IN (${leaves})`,
    );
    const remove = this.db.prepare(`DELETE FROM request_snapshots WHERE id IN (${leaves})`);
    const units = new Set<number>();
    for (;;) {
      for (const row of touched.all()) units.add(Number(row.unit_id));
      if (Number(remove.run().changes) === 0) return [...units];
    }
  }
}
