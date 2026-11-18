import { object } from './protocol.ts';
import { backendOf, requestTokens } from './tokens.ts';

export function inferPiUserTokenDeltas(
  entries: readonly { sourceEntry: { type: string }; messages: Record<string, unknown>[] }[],
): Record<number, number> {
  const result: Record<number, number> = {};
  let offset = 0;
  const prompt = (message: Record<string, unknown>) => {
    const usage = object(message.usage);
    const values = [usage.input, usage.cacheRead, usage.cacheWrite];
    if (!values.every((value) => Number.isSafeInteger(value) && Number(value) >= 0))
      return undefined;
    return values.reduce<number>((sum, value) => sum + Number(value), 0);
  };
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const prior = entries[i - 1],
      next = entries[i + 1];
    const user = entry?.messages[0],
      before = prior?.messages[0],
      after = next?.messages[0];
    if (
      entry?.sourceEntry.type === 'message' &&
      prior?.sourceEntry.type === 'message' &&
      next?.sourceEntry.type === 'message' &&
      entry.messages.length === 1 &&
      prior.messages.length === 1 &&
      next.messages.length === 1 &&
      user?.role === 'user' &&
      before?.role === 'assistant' &&
      after?.role === 'assistant' &&
      before.stopReason !== 'error' &&
      before.stopReason !== 'aborted' &&
      after.stopReason !== 'error' &&
      after.stopReason !== 'aborted'
    ) {
      const model = before.responseModel || before.model;
      const nextModel = after.responseModel || after.model;
      const previousInput = prompt(before),
        currentInput = prompt(after);
      if (
        typeof model === 'string' &&
        model &&
        model === nextModel &&
        previousInput !== undefined &&
        currentInput !== undefined &&
        previousInput > 0
      ) {
        const estimate = requestTokens(
          { messages: [{ role: 'assistant', content: before.content }] },
          model,
        );
        if (!estimate.unknownImages.length && !estimate.unknownReasoning?.length) {
          const images = Object.values(estimate.imageUnits).reduce((sum, n) => sum + n, 0);
          const delta =
            currentInput -
            previousInput -
            Math.round((estimate.estimated - images) * estimate.scale.messages) -
            images;
          if (Number.isSafeInteger(delta) && delta >= 0) result[offset] = delta;
        }
      }
    }
    offset += entry?.messages.length ?? 0;
  }
  return result;
}

/** Infer a single newly added user message only when captured requests align. */
export function inferUserTokenDelta(
  previous: unknown,
  current: unknown,
): { index: number; tokens: number } | undefined {
  const a = object(previous);
  const b = object(current);
  const ar = object(a.forwardedRequest ?? a.request);
  const br = object(b.forwardedRequest ?? b.request);
  const ap = object(a.response);
  const bp = object(b.response);
  const model = backendOf(a);
  if (!model || model !== backendOf(b) || ap.complete !== true || bp.complete !== true)
    return undefined;
  if (a.sessionId !== b.sessionId || typeof a.sessionId !== 'string') return undefined;
  if (!Array.isArray(ar.messages) || !Array.isArray(br.messages) || !Array.isArray(ap.messages))
    return undefined;
  const { messages: _am, ...aOptions } = ar;
  const { messages: _bm, ...bOptions } = br;
  if (JSON.stringify(aOptions) !== JSON.stringify(bOptions)) return undefined;
  const oldMessages = ar.messages,
    newMessages = br.messages,
    responseMessages = ap.messages;
  if (
    !oldMessages.every(
      (message, index) => JSON.stringify(message) === JSON.stringify(newMessages[index]),
    )
  )
    return undefined;
  const appended = newMessages.slice(oldMessages.length);
  const userIndexes = appended.flatMap((message, index) =>
    object(message).role === 'user' ? [index] : [],
  );
  if (userIndexes.length !== 1 || userIndexes[0] !== appended.length - 1) return undefined;
  const beforeUser = appended.slice(0, -1);
  if (
    beforeUser.length !== responseMessages.length ||
    !beforeUser.every(
      (message, index) => JSON.stringify(message) === JSON.stringify(responseMessages[index]),
    )
  )
    return undefined;
  const oldInput = object(ap.usage).prompt_tokens;
  const newInput = object(bp.usage).prompt_tokens;
  if (!Number.isSafeInteger(oldInput) || !Number.isSafeInteger(newInput) || Number(oldInput) <= 0)
    return undefined;
  const estimate = requestTokens({ messages: beforeUser }, model);
  if (estimate.unknownImages.length || estimate.unknownReasoning?.length) return undefined;
  const images = Object.values(estimate.imageUnits).reduce((sum, value) => sum + value, 0);
  const other = Math.round((estimate.estimated - images) * estimate.scale.messages) + images;
  const tokens = Number(newInput) - Number(oldInput) - other;
  if (!Number.isSafeInteger(tokens) || tokens < 0) return undefined;
  return { index: ar.messages.length + appended.length - 1, tokens };
}
