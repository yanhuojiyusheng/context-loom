import { randomUUID } from 'node:crypto';
import { localFetch } from '../src/local-fetch.ts';
import type { PiNativeContext } from '../src/pi-current.ts';
import { piCurrentMaxBytes } from '../src/pi-current-limits.ts';
import type { PiExtensionApi, PiExtensionContext } from './pi.ts';

/** Current finalized branch, including compaction/context edits. It never replays request hooks. */
export function nativePiContext(pi: PiExtensionApi, ctx: PiExtensionContext): PiNativeContext {
  if (!ctx.sessionManager.buildSessionProjection || !ctx.getSystemPrompt)
    throw new Error(
      'This Pi version does not provide native context projection; update Pi and reload the extension.',
    );
  const projection = ctx.sessionManager.buildSessionProjection();
  const activeList = pi.getActiveTools?.();
  const active = activeList ? new Set(activeList) : undefined;
  const tools = (pi.getAllTools?.() ?? [])
    .filter((tool) => !active || active.has(tool.name))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.exposure === undefined ? {} : { exposure: tool.exposure }),
      ...(tool.namespace === undefined ? {} : { namespace: tool.namespace }),
    }));
  const name = ctx.sessionManager.getSessionName?.();
  return {
    capturedAt: new Date().toISOString(),
    branchId: ctx.sessionManager.getLeafId(),
    systemPrompt: ctx.getSystemPrompt(),
    messages: projection.messages,
    tools,
    // Pick display fields, never serialize provider configuration or credentials.
    model: ctx.model
      ? { provider: ctx.model.provider, id: ctx.model.id ?? null, api: ctx.model.api }
      : null,
    thinkingLevel: pi.getThinkingLevel?.() ?? projection.thinkingLevel,
    busy: !(ctx.isIdle?.() ?? true),
    ...(name ? { sessionName: name } : {}),
  };
}

export class PiCurrentReporter {
  private readonly instanceId = randomUUID();
  private readonly pi: PiExtensionApi;
  private readonly base: string;
  private readonly fetcher: typeof fetch;
  private readonly intervalMs: number;
  private ctx: PiExtensionContext | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private controller: AbortController | undefined;
  private inFlight: Promise<void> | undefined;
  private revision = 0;
  private signature = '';
  constructor(
    pi: PiExtensionApi,
    base: string,
    options: { fetcher?: typeof fetch; intervalMs?: number } = {},
  ) {
    this.pi = pi;
    this.base = base;
    this.fetcher = options.fetcher ?? localFetch;
    this.intervalMs = options.intervalMs ?? 2000;
  }
  start(ctx: PiExtensionContext): void {
    this.stop();
    this.ctx = ctx;
    this.controller = new AbortController();
    this.signature = '';
    this.revision++;
    this.timer = setInterval(() => {
      void this.poll();
    }, this.intervalMs);
    this.timer.unref();
    void this.poll();
  }
  update(ctx: PiExtensionContext): void {
    if (!this.ctx) return;
    this.ctx = ctx;
    this.revision++;
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    this.controller = undefined;
    this.ctx = undefined;
    this.inFlight = undefined;
  }
  poll(): Promise<void> {
    if (!this.ctx) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    const task = this.run().finally(() => {
      if (this.inFlight === task) this.inFlight = undefined;
    });
    this.inFlight = task;
    return task;
  }
  private async run(): Promise<void> {
    const ctx = this.ctx;
    const controller = this.controller;
    if (!ctx || !controller) return;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]);
    try {
      const signature = JSON.stringify([
        ctx.sessionManager.getSessionId(),
        ctx.sessionManager.getLeafId(),
        ctx.model?.provider,
        ctx.model?.id,
        this.pi.getThinkingLevel?.(),
        this.pi.getActiveTools?.(),
      ]);
      if (signature !== this.signature) {
        this.signature = signature;
        this.revision++;
      }
      const revision = this.revision;
      const hello = {
        instanceId: this.instanceId,
        sessionId: ctx.sessionManager.getSessionId(),
        branchId: ctx.sessionManager.getLeafId(),
        revision,
        supported: Boolean(ctx.sessionManager.buildSessionProjection && ctx.getSystemPrompt),
      };
      const response = await this.fetcher(`${this.base}/api/pi/current/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal,
        body: JSON.stringify(hello),
      });
      if (!response.ok) return;
      const demand = (await response.json()) as { wanted?: boolean; requestId?: string };
      if (
        !demand.wanted ||
        !demand.requestId ||
        this.ctx !== ctx ||
        this.controller !== controller ||
        this.revision !== revision
      )
        return;
      let body: string;
      try {
        const snapshot = nativePiContext(this.pi, ctx);
        body = JSON.stringify({ ...hello, requestId: demand.requestId, snapshot });
        if (Buffer.byteLength(body) > piCurrentMaxBytes)
          throw new Error('Pi current context exceeds the 512 MiB limit; not truncated.');
      } catch (error) {
        body = JSON.stringify({
          ...hello,
          requestId: demand.requestId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (this.ctx !== ctx || this.controller !== controller) return;
      await this.fetcher(`${this.base}/api/pi/current/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal,
        body,
      });
    } catch {
      // Local preview failures do not change prompting, routing or streaming. The viewer expires.
    }
  }
}
