import { cacheStats, formatBytes, formatTokens, object, textOf } from './format.js';
import { displayModel, t } from './i18n.js';
import type { Detail } from './types.js';

export type RequestExportFormat = 'markdown' | 'text';

function fencedBlock(content: string, lang = ''): string {
  let longest = 2;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  const fence = '`'.repeat(longest + 1);
  return `${fence}${lang}\n${content}\n${fence}`;
}

function formatJsonValue(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  return textOf(value);
}

function imagePlaceholder(block: Record<string, unknown>): string {
  const imageUrl = object(block.image_url);
  const url =
    typeof imageUrl?.url === 'string'
      ? imageUrl.url
      : typeof block.image_url === 'string'
        ? block.image_url
        : typeof block.url === 'string'
          ? block.url
          : undefined;
  const mediaType =
    typeof block.mimeType === 'string'
      ? block.mimeType
      : typeof object(block.source)?.media_type === 'string'
        ? String(object(block.source)?.media_type)
        : undefined;
  if (url?.startsWith('data:')) {
    const mime = /^data:([^;,]+)/.exec(url)?.[1] ?? mediaType ?? 'image';
    return `[image: ${mime}]`;
  }
  if (url) return `[image: ${url}]`;
  return mediaType ? `[image: ${mediaType}]` : '[image]';
}

interface ExportBlock {
  kind: 'text' | 'thinking' | 'tool_call' | 'tool_result' | 'image' | 'json';
  title?: string;
  body: string;
}

function extractMessageBlocks(
  message: Record<string, unknown>,
  backfilledThinking?: string,
): ExportBlock[] {
  const blocks: ExportBlock[] = [];
  const rawReasoning =
    typeof message.reasoning_content === 'string'
      ? message.reasoning_content
      : typeof message.reasoning === 'string'
        ? message.reasoning
        : undefined;
  let sawThinking = false;
  if (rawReasoning?.trim()) {
    sawThinking = true;
    blocks.push({ kind: 'thinking', body: rawReasoning });
  }

  const content = message.content;
  if (typeof content === 'string') {
    if (content) blocks.push({ kind: 'text', body: content });
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        if (part) blocks.push({ kind: 'text', body: part });
        continue;
      }
      const item = object(part);
      if (!item) continue;
      const type = typeof item.type === 'string' ? item.type : '';
      if (type === 'text' || type === 'input_text' || type === 'output_text') {
        const text = typeof item.text === 'string' ? item.text : '';
        if (text) blocks.push({ kind: 'text', body: text });
      } else if (type === 'thinking' || type === 'reasoning' || type === 'reasoning_text') {
        const text =
          typeof item.thinking === 'string'
            ? item.thinking
            : typeof item.text === 'string'
              ? item.text
              : typeof item.summary === 'string'
                ? item.summary
                : Array.isArray(item.summary)
                  ? item.summary
                      .map((entry) => {
                        const obj = object(entry);
                        return typeof obj?.text === 'string' ? obj.text : '';
                      })
                      .filter(Boolean)
                      .join('\n')
                  : '';
        if (text) {
          sawThinking = true;
          blocks.push({ kind: 'thinking', body: text });
        }
      } else if (type === 'tool_use' || type === 'toolCall' || type === 'function_call') {
        const name = typeof item.name === 'string' ? item.name : 'tool';
        const args = item.input ?? item.arguments ?? {};
        blocks.push({ kind: 'tool_call', title: name, body: formatJsonValue(args) });
      } else if (type === 'tool_result' || type === 'toolResult') {
        const name = typeof item.name === 'string' ? item.name : undefined;
        const inner = item.content ?? item.output ?? '';
        const text = typeof inner === 'string' ? inner : formatJsonValue(inner);
        blocks.push({
          kind: 'tool_result',
          ...(name ? { title: name } : {}),
          body: text,
        });
      } else if (type === 'image_url' || type === 'image' || type === 'input_image') {
        blocks.push({ kind: 'image', body: imagePlaceholder(item) });
      } else {
        blocks.push({
          kind: 'json',
          ...(type ? { title: type } : {}),
          body: formatJsonValue(item),
        });
      }
    }
  } else if (content != null) {
    blocks.push({ kind: 'json', body: formatJsonValue(content) });
  }

  if (!sawThinking && backfilledThinking?.trim()) {
    blocks.unshift({ kind: 'thinking', body: backfilledThinking });
  }

  if (Array.isArray(message.tool_calls)) {
    for (const rawCall of message.tool_calls) {
      const call = object(rawCall);
      if (!call) continue;
      const fn = object(call.function) ?? call;
      const name = typeof fn.name === 'string' ? fn.name : 'tool';
      const args = fn.arguments ?? fn.input ?? {};
      blocks.push({ kind: 'tool_call', title: name, body: formatJsonValue(args) });
    }
  }

  return blocks;
}

function renderMessageMarkdown(
  indexLabel: string,
  message: Record<string, unknown>,
  backfilledThinking?: string,
): string {
  const role = String(message.role ?? 'unknown');
  const name = typeof message.name === 'string' && message.name ? ` (${message.name})` : '';
  const heading = `### ${indexLabel} ${role}${name}`;
  const blocks = extractMessageBlocks(message, backfilledThinking);
  if (!blocks.length) return `${heading}\n\n_${t('（空内容）', '(empty)')}_`;
  const sections: string[] = [heading];
  for (const block of blocks) {
    if (block.kind === 'text' || block.kind === 'image') {
      sections.push(block.body);
    } else if (block.kind === 'thinking') {
      sections.push(`#### ${t('思考', 'Thinking')}\n\n${block.body}`);
    } else if (block.kind === 'tool_call') {
      sections.push(
        `#### ${t('工具调用', 'Tool Call')}: \`${block.title ?? 'tool'}\`\n\n${fencedBlock(block.body, 'json')}`,
      );
    } else if (block.kind === 'tool_result') {
      const label = block.title
        ? `${t('工具结果', 'Tool Result')}: \`${block.title}\``
        : t('工具结果', 'Tool Result');
      sections.push(`#### ${label}\n\n${fencedBlock(block.body)}`);
    } else {
      const label = block.title ? `#### ${block.title}\n\n` : '';
      sections.push(`${label}${fencedBlock(block.body, 'json')}`);
    }
  }
  return sections.join('\n\n');
}

function renderMessageText(
  indexLabel: string,
  message: Record<string, unknown>,
  backfilledThinking?: string,
): string {
  const role = String(message.role ?? 'unknown');
  const name = typeof message.name === 'string' && message.name ? ` (${message.name})` : '';
  const header = `[${indexLabel} ${role}${name}]`;
  const blocks = extractMessageBlocks(message, backfilledThinking);
  if (!blocks.length) return `${header}\n${t('（空内容）', '(empty)')}`;
  const sections: string[] = [header];
  for (const block of blocks) {
    if (block.kind === 'text' || block.kind === 'image') {
      sections.push(block.body);
    } else if (block.kind === 'thinking') {
      sections.push(`--- ${t('思考', 'Thinking')} ---\n${block.body}`);
    } else if (block.kind === 'tool_call') {
      sections.push(
        `--- ${t('工具调用', 'Tool Call')}: ${block.title ?? 'tool'} ---\n${block.body}`,
      );
    } else if (block.kind === 'tool_result') {
      const label = block.title
        ? `${t('工具结果', 'Tool Result')}: ${block.title}`
        : t('工具结果', 'Tool Result');
      sections.push(`--- ${label} ---\n${block.body}`);
    } else {
      const label = block.title ? `--- ${block.title} ---\n` : '';
      sections.push(`${label}${block.body}`);
    }
  }
  return sections.join('\n\n');
}

function extractTopLevelSystem(request: Record<string, unknown>): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const key of ['system', 'instructions', 'system_instruction'] as const) {
    const value = request[key];
    if (value == null) continue;
    if (typeof value === 'string' && value.trim()) {
      out.push({ role: 'system', content: value });
    } else if (Array.isArray(value) && value.length > 0) {
      out.push({ role: 'system', content: value });
    } else if (typeof value === 'object') {
      const obj = object(value);
      if (Array.isArray(obj?.parts) && obj.parts.length > 0) {
        out.push({ role: 'system', content: obj.parts });
      } else if (typeof obj?.text === 'string' && obj.text.trim()) {
        out.push({ role: 'system', content: obj.text });
      }
    }
  }
  return out;
}

export function formatRequestExport(
  detail: Detail,
  format: RequestExportFormat,
  sessionTitle?: string,
): string {
  const request =
    object(detail.forwardedRequest == null ? detail.request : detail.forwardedRequest) ?? {};
  const allMessages = Array.isArray(request.messages)
    ? request.messages
        .map((item) => object(item))
        .filter((item): item is Record<string, unknown> => Boolean(item))
    : [];
  // Separate leading system/developer instructions into a dedicated top-level section so they
  // appear right at the top instead of being buried behind long tool-definition schemas.
  const isInstruction = (msg: Record<string, unknown>) =>
    msg.role === 'system' || msg.role === 'developer';
  let split = 0;
  while (split < allMessages.length && isInstruction(allMessages[split] as Record<string, unknown>))
    split++;
  const systemMessages = split > 0 ? allMessages.slice(0, split) : extractTopLevelSystem(request);
  const conversationMessages = allMessages.slice(split);
  const tools = Array.isArray(request.tools) ? request.tools : [];
  const responseMessages = Array.isArray(detail.response?.messages)
    ? detail.response.messages
        .map((item) => object(item))
        .filter((item): item is Record<string, unknown> => Boolean(item))
    : [];
  const model = displayModel(
    String(request.model ?? detail.model ?? t('未知模型', 'Unknown Model')),
  );
  const cache = cacheStats(detail.response?.usage);
  const title =
    sessionTitle?.trim() || detail.sessionName?.trim() || detail.firstUser?.trim() || detail.id;

  const metaRows: Array<[string, string]> = [
    [t('请求 ID', 'Request ID'), detail.id],
    [t('会话 ID', 'Session ID'), detail.sessionId],
    [t('时间', 'Time'), detail.createdAt],
    [t('模型', 'Model'), model],
  ];
  if (detail.client) metaRows.push(['Agent', detail.client]);
  if (detail.purpose) metaRows.push([t('用途', 'Purpose'), detail.purpose]);
  if (detail.branchId) metaRows.push([t('分支', 'Branch'), detail.branchId]);
  if (typeof detail.status === 'number' && detail.status > 0) {
    metaRows.push([t('状态', 'Status'), `HTTP ${detail.status}`]);
  }
  if (cache.input !== undefined)
    metaRows.push([t('输入 token', 'Input Tokens'), formatTokens(cache.input)]);
  if (cache.output !== undefined)
    metaRows.push([t('输出 token', 'Output Tokens'), formatTokens(cache.output)]);
  if (cache.cached !== undefined)
    metaRows.push([t('缓存命中 token', 'Cached Tokens'), formatTokens(cache.cached)]);
  if (cache.rate !== undefined)
    metaRows.push([t('缓存命中率', 'Cache Hit Rate'), `${cache.rate.toFixed(1)}%`]);
  if (detail.requestBodyBytes !== undefined) {
    metaRows.push([t('请求体大小', 'Request Size'), formatBytes(detail.requestBodyBytes)]);
  }

  const out: string[] = [];
  if (format === 'markdown') {
    out.push(`# ${title}`);
    out.push(metaRows.map(([k, v]) => `- **${k}**: \`${v}\``).join('\n'));
    if (systemMessages.length > 0) {
      const sysBlocks = [
        `## ${t(`系统提示词 (${systemMessages.length})`, `System Prompt (${systemMessages.length})`)}`,
        ...systemMessages.map((msg, idx) =>
          renderMessageMarkdown(String(idx + 1).padStart(2, '0'), msg),
        ),
      ];
      out.push(sysBlocks.join('\n\n'));
    }
    if (tools.length > 0) {
      const toolBlocks: string[] = [
        `## ${t(`工具定义 (${tools.length})`, `Tool Definitions (${tools.length})`)}`,
      ];
      tools.forEach((rawTool, index) => {
        const call = object(rawTool);
        const fn = object(call?.function) ?? call;
        const name = String(fn?.name ?? call?.name ?? `tool_${index + 1}`);
        const description = typeof fn?.description === 'string' ? fn.description.trim() : '';
        const parameters = fn?.parameters ?? call?.input_schema;
        const lines = [`### ${name}`];
        if (description) lines.push(description);
        if (parameters !== undefined) lines.push(fencedBlock(formatJsonValue(parameters), 'json'));
        toolBlocks.push(lines.join('\n\n'));
      });
      out.push(toolBlocks.join('\n\n'));
    }
    if (conversationMessages.length > 0) {
      const msgBlocks = [
        `## ${t(`对话上下文 (${conversationMessages.length} 条消息)`, `Conversation Context (${conversationMessages.length} messages)`)}`,
        ...conversationMessages.map((msg, idx) =>
          renderMessageMarkdown(
            String(split + idx + 1).padStart(2, '0'),
            msg,
            detail.piThinking?.[String(split + idx)],
          ),
        ),
      ];
      out.push(msgBlocks.join('\n\n'));
    }
    out.push(`## ${t('模型响应', 'Model Response')}`);
    if (responseMessages.length > 0) {
      out.push(
        responseMessages
          .map((msg, idx) =>
            renderMessageMarkdown(
              responseMessages.length > 1 ? `R${idx + 1}` : t('回复', 'Reply'),
              msg,
            ),
          )
          .join('\n\n'),
      );
    } else if (detail.response?.raw) {
      out.push(fencedBlock(detail.response.raw));
    } else {
      out.push(`_${t('无响应内容', 'No response content')}_`);
    }
    return `${out.join('\n\n')}\n`;
  }

  // Plain text (.txt)
  out.push(`${title}\n${'='.repeat(Math.min(72, Math.max(12, title.length)))}`);
  out.push(metaRows.map(([k, v]) => `${k}: ${v}`).join('\n'));
  if (systemMessages.length > 0) {
    const sysLines = [
      `=== ${t(`系统提示词 (${systemMessages.length})`, `System Prompt (${systemMessages.length})`)} ===`,
      ...systemMessages.map((msg, idx) => renderMessageText(String(idx + 1).padStart(2, '0'), msg)),
    ];
    out.push(sysLines.join('\n\n'));
  }
  if (tools.length > 0) {
    const toolLines: string[] = [
      `=== ${t(`工具定义 (${tools.length})`, `Tool Definitions (${tools.length})`)} ===`,
    ];
    tools.forEach((rawTool, index) => {
      const call = object(rawTool);
      const fn = object(call?.function) ?? call;
      const name = String(fn?.name ?? call?.name ?? `tool_${index + 1}`);
      const description = typeof fn?.description === 'string' ? fn.description.trim() : '';
      const parameters = fn?.parameters ?? call?.input_schema;
      const parts = [`[tool] ${name}`];
      if (description) parts.push(description);
      if (parameters !== undefined) parts.push(formatJsonValue(parameters));
      toolLines.push(parts.join('\n'));
    });
    out.push(toolLines.join('\n\n'));
  }
  if (conversationMessages.length > 0) {
    const msgLines = [
      `=== ${t(`对话上下文 (${conversationMessages.length} 条消息)`, `Conversation Context (${conversationMessages.length} messages)`)} ===`,
      ...conversationMessages.map((msg, idx) =>
        renderMessageText(
          String(split + idx + 1).padStart(2, '0'),
          msg,
          detail.piThinking?.[String(split + idx)],
        ),
      ),
    ];
    out.push(msgLines.join('\n\n'));
  }
  const respHeader = `=== ${t('模型响应', 'Model Response')} ===`;
  if (responseMessages.length > 0) {
    out.push(
      [
        respHeader,
        ...responseMessages.map((msg, idx) =>
          renderMessageText(responseMessages.length > 1 ? `R${idx + 1}` : t('回复', 'Reply'), msg),
        ),
      ].join('\n\n'),
    );
  } else if (detail.response?.raw) {
    out.push(`${respHeader}\n\n${detail.response.raw}`);
  } else {
    out.push(`${respHeader}\n\n${t('无响应内容', 'No response content')}`);
  }
  return `${out.join('\n\n')}\n`;
}

export function exportFilename(detail: Detail, format: RequestExportFormat): string {
  const safeId = detail.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'request';
  const ext = format === 'markdown' ? 'md' : 'txt';
  return `loom-request-${safeId}.${ext}`;
}

export function downloadTextFile(filename: string, content: string, mimeType: string): boolean {
  if (
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof document === 'undefined'
  ) {
    return false;
  }
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a') as HTMLAnchorElement;
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body?.append?.(link);
  link.click();
  link.remove?.();
  if (typeof URL.revokeObjectURL === 'function') {
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } else {
      URL.revokeObjectURL(url);
    }
  }
  return true;
}
