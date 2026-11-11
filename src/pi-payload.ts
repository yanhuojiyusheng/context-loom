import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const KEY = /^[a-f0-9]{16}$/;
// 原始请求只用于对照，不需要长期保留；留下最近的若干个，磁盘占用有上限。
const KEEP = 200;
const PRUNE_EVERY = 20;

/**
 * pi 在 `before_provider_request` 里送来的原始请求体。
 *
 * bili（ACP）在 pi 进程内拦截 fetch 后重建请求，代理只能收到改写后的 body；这份原始
 * 请求由扩展先一步送到这里，用来对照「pi 原本要发什么」和「实际转发了什么」。
 * 请求体按内容哈希去重，只在本机保存，不含解码后的密钥。
 */
export class PiPayloadStore {
  private readonly dir: string;
  private readonly pending = new Map<string, string[]>();
  private writes = 0;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** 保存一份原始请求体，返回内容哈希；同一会话里按到达顺序排队等待代理记录认领。 */
  async put(sessionId: string, body: string): Promise<string> {
    const key = createHash('sha256')
      .update(sessionId)
      .update('\n')
      .update(body)
      .digest('hex')
      .slice(0, 16);
    await mkdir(this.dir, { recursive: true });
    // 同一 key 的内容完全相同，重复覆盖只付出一次写的代价。
    await writeFile(join(this.dir, `${key}.json`), body);
    const queued = this.pending.get(sessionId) ?? [];
    if (!queued.includes(key)) queued.push(key);
    // 只留最近的几个：请求失败或没走到代理时，旧条目不该无限堆积。
    this.pending.set(sessionId, queued.slice(-8));
    this.writes += 1;
    if (this.writes % PRUNE_EVERY === 0) void this.prune().catch(() => {});
    return key;
  }

  /**
   * 认领本会话最早一份还没被认领的原始请求。同一会话的模型请求是串行的，
   * 所以到达代理的那次请求对应的就是队首。
   */
  take(sessionId: string): string | undefined {
    const queued = this.pending.get(sessionId);
    const key = queued?.shift();
    if (!queued?.length) this.pending.delete(sessionId);
    return key;
  }

  async read(key: string): Promise<string | undefined> {
    if (!KEY.test(key)) return undefined;
    try {
      return await readFile(join(this.dir, `${key}.json`), 'utf8');
    } catch {
      return undefined;
    }
  }

  private async prune(): Promise<void> {
    let names: string[];
    try {
      names = (await readdir(this.dir)).filter((name) => name.endsWith('.json'));
    } catch {
      return;
    }
    if (names.length <= KEEP) return;
    const stamped = await Promise.all(
      names.map(async (name) => {
        try {
          return { name, at: (await stat(join(this.dir, name))).mtimeMs };
        } catch {
          return undefined;
        }
      }),
    );
    const ordered = stamped
      .filter((item): item is { name: string; at: number } => item !== undefined)
      .sort((a, b) => b.at - a.at);
    for (const item of ordered.slice(KEEP))
      await unlink(join(this.dir, item.name)).catch(() => {});
  }
}
