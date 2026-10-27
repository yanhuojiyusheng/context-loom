export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function decodeResponse(raw: string, streaming: boolean) {
  const messages: Record<string, unknown>[] = [];
  let complete = false;
  let parseError = false;
  let usage: unknown = null;
  const choices = new Map<number, Record<string, unknown>>();
  const tools = new Map<number, Map<number, Record<string, unknown>>>();
  const consume = (value: unknown) => {
    const chunk = object(value);
    if (chunk.usage) usage = chunk.usage;
    if (!Array.isArray(chunk.choices)) return;
    for (const item of chunk.choices) {
      const choice = object(item);
      const index = typeof choice.index === 'number' ? choice.index : 0;
      if (!streaming) {
        if (choice.message) messages.push(object(choice.message));
        complete = true;
        continue;
      }
      const delta = object(choice.delta);
      const message = choices.get(index) ?? { role: 'assistant', content: '' };
      choices.set(index, message);
      for (const key of ['content', 'reasoning_content', 'refusal']) {
        if (typeof delta[key] === 'string') message[key] = String(message[key] ?? '') + delta[key];
      }
      if (Array.isArray(delta.tool_calls)) {
        const calls = tools.get(index) ?? new Map<number, Record<string, unknown>>();
        tools.set(index, calls);
        for (const item of delta.tool_calls) {
          const fragment = object(item);
          const toolIndex = typeof fragment.index === 'number' ? fragment.index : 0;
          const tool = calls.get(toolIndex) ?? {
            type: 'function',
            function: { name: '', arguments: '' },
          };
          calls.set(toolIndex, tool);
          if (fragment.id) tool.id = fragment.id;
          const fn = object(tool.function);
          const update = object(fragment.function);
          for (const key of ['name', 'arguments']) {
            if (typeof update[key] === 'string') fn[key] = String(fn[key] ?? '') + update[key];
          }
        }
      }
    }
  };
  if (streaming) {
    for (const event of raw.replaceAll('\r\n', '\n').split('\n\n')) {
      const data = event
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (!data) continue;
      if (data === '[DONE]') {
        complete = true;
        continue;
      }
      try {
        consume(JSON.parse(data));
      } catch {
        parseError = true;
      }
    }
    for (const [index, message] of [...choices].sort(([a], [b]) => a - b)) {
      const calls = tools.get(index);
      if (calls)
        message.tool_calls = [...calls].sort(([a], [b]) => a - b).map(([, value]) => value);
      messages.push(message);
    }
  } else {
    try {
      consume(JSON.parse(raw));
    } catch {
      parseError = true;
    }
  }
  return { messages, complete: complete && !parseError, parseError, usage };
}
