import type { PiNativeContext } from './pi-current.ts';
import { canonicalPiMessage, canonicalPiTool, piMessageOrigins } from './pi-reconstructed.ts';
import { object } from './protocol.ts';
import type { RequestBody } from './storage.ts';

/** Also adapts previously imported Pi requests, without rewriting the saved evidence. */
export function piContextRequest(request: RequestBody): RequestBody {
  return Array.isArray(request.messages)
    ? {
        ...request,
        messages: request.messages.map((message) => canonicalPiMessage(object(message))),
      }
    : request;
}

/** Keep native custom-message attribution after the request adapter removes envelopes. */
export function piCurrentMessageOrigins(snapshot: PiNativeContext) {
  return piMessageOrigins(
    snapshot.contextFormat === 'request'
      ? snapshot.messages
      : [
          ...(snapshot.systemPrompt ? [{ role: 'system' }] : []),
          ...snapshot.messages.map(object).filter((message) => message.role !== 'system'),
        ],
  );
}

/** Pi is an input adapter; the page and tokenizer consume the ordinary request format. */
export function piCurrentRequest(
  snapshot: PiNativeContext,
): RequestBody & { messages: unknown[]; tools: unknown[] } {
  const messages =
    snapshot.contextFormat === 'request'
      ? snapshot.messages.map((message) => canonicalPiMessage(object(message)))
      : [
          ...(snapshot.systemPrompt ? [{ role: 'system', content: snapshot.systemPrompt }] : []),
          ...snapshot.messages
            .map(object)
            .filter((message) => message.role !== 'system')
            .map(canonicalPiMessage),
        ];
  const tools =
    snapshot.contextFormat === 'request'
      ? snapshot.tools
      : snapshot.tools.map((tool) => canonicalPiTool(object(tool)));
  return { ...(snapshot.model?.id ? { model: snapshot.model.id } : {}), messages, tools };
}
