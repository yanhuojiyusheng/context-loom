import { encode } from 'gpt-tokenizer/encoding/o200k_base';
import { imageSize } from 'image-size';
import { object, requestContext } from './protocol.ts';

// 本地分词器只能近似上游：同一份内容在 group/sol 路由到的不同后端实测能差到 1.5 倍
// （同一份请求体：gpt-6.1-terra 9,736、deepseek-flash 6,890、glm-5.3-flash 6,534）。
// 2026-10-30 用极小请求逐项实测（1 条用户消息 "hi"、无工具，见 docs/context-model.md §7），
// 把差别拆成两个可标定的部分：
//   1. 基线估算值 hidden：只含一句 "hi" 的请求也要付这么多，和请求内容无关。
//      gpt-6.1-terra 4,094、deepseek-flash 30、deepseek-v4.1-flash 30、glm-5.3-flash 12。
//   2. 分词口径系数：同一份真实请求体，先只发 messages 再带 tools，
//      gpt-6.1-terra 消息 1.00 / 工具 0.85，deepseek-flash 1.038 / 1.18，glm 1.00 / 1.11。
// 用这三个数拟合一条请求，误差在 1–2 token；换上游或换版本要重新标定。
export interface BackendProfile {
  // 基线估算值；null 表示这个后端还没实测过。
  hidden: number | null;
  messages: number;
  tools: number;
}
const PROFILES: Record<string, BackendProfile> = {
  'gpt-6.1-terra': { hidden: 4094, messages: 1, tools: 0.85 },
  'deepseek-flash': { hidden: 30, messages: 1.038, tools: 1.18 },
  'deepseek/deepseek-v4.1-flash-1017-cm': { hidden: 30, messages: 1.038, tools: 1.18 },
  'z-ai/glm-5.3-flash': { hidden: 12, messages: 1, tools: 1.11 },
};
// 没标定过的后端只能按 1:1 计，页面会说明「基线估算值未实测」。
const UNMEASURED: BackendProfile = { hidden: null, messages: 1, tools: 1 };
// 部分通道只在外层模型名加了官方或协议前缀，底层仍是同一套标定模型；第三方独立代理前缀不盲目套用。
const OFFICIAL_BACKEND_PREFIXES = ['codex/', 'openai/', 'openai-codex/', 'deepseek/', 'z-ai/'];

function profileForBackend(backend: string | null): BackendProfile {
  if (!backend) return UNMEASURED;
  const exact = PROFILES[backend];
  if (exact) return exact;
  for (const prefix of OFFICIAL_BACKEND_PREFIXES) {
    if (!backend.startsWith(prefix)) continue;
    const matched = PROFILES[backend.slice(prefix.length)];
    if (matched) return matched;
  }
  return UNMEASURED;
}
const reasoningKeys = [
  'reasoning',
  'reasoning_content',
  'reasoning_text',
  'thinking',
  'reasoning_details',
];
// pi 把插件内容按显式标记塞进系统提示词；标记内外分别计数，才能看出编辑哪一段最贵。
// 边界规则必须与 web/app.ts 的分块一致，否则分块与合计对不上（tests/tokens.test.ts 钉住）。
const MARKER =
  /<(skills|available_skills|project_context|project_instructions|mcp|mcp_servers|mcp_instructions|plugin|plugins|plugin_message|plugin_reference)(?:\s+[^<>]*?)?>[\s\S]*?<\/\1>/g;

export function countTokens(text: string): number {
  return text ? encode(text).length : 0;
}

// 系统提示词里显式标记切出的段落，顺序与网页上的分块一致；仅含空白的标记间分隔不单独拆块。
export function sectionSpans(value: string): string[] {
  const spans: string[] = [];
  let offset = 0;
  for (const match of value.matchAll(MARKER)) {
    if (match.index > offset) {
      const between = value.slice(offset, match.index);
      if (between.trim().length > 0) spans.push(between);
    }
    spans.push(match[0]);
    offset = match.index + match[0].length;
  }
  if (offset < value.length) {
    const tail = value.slice(offset);
    if (tail.trim().length > 0) spans.push(tail);
  }
  if (spans.length === 0) spans.push(value);
  return spans;
}

const IMAGE_HEADER_BASE64_CHARS = 87_384; // ~64 KiB binary prefix (multiple of 4)

function extractImageDimensionsFromBase64(
  raw: string,
): { width: number; height: number } | undefined {
  const cleaned = raw.replace(/\s+/gu, '');
  if (!cleaned || !/^[A-Za-z0-9+/]*={0,2}$/u.test(cleaned)) return undefined;
  const prefix =
    cleaned.length > IMAGE_HEADER_BASE64_CHARS
      ? cleaned.slice(0, IMAGE_HEADER_BASE64_CHARS)
      : cleaned;
  try {
    const dims = imageSize(Buffer.from(prefix, 'base64'));
    if (typeof dims.width === 'number' && typeof dims.height === 'number') {
      return { width: dims.width, height: dims.height };
    }
  } catch {
    if (prefix.length === cleaned.length) return undefined;
  }
  try {
    const dims = imageSize(Buffer.from(cleaned, 'base64'));
    if (typeof dims.width === 'number' && typeof dims.height === 'number') {
      return { width: dims.width, height: dims.height };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function imageTokenEstimate(
  width: number,
  height: number,
  detail: string = 'auto',
): number | undefined {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0)
    return undefined;
  if (!['auto', 'high', 'low', 'original'].includes(detail)) return undefined;
  // OpenAI Vision low-detail mode processes a single fixed low-resolution thumbnail (85 tokens).
  if (detail === 'low') return 85;
  const maxEdge = detail === 'original' ? 6000 : 2048;
  const budget = detail === 'original' ? 10000 : 2500;
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  width = Math.max(1, Math.round(width * scale));
  height = Math.max(1, Math.round(height * scale));
  if (Math.ceil(width / 32) * Math.ceil(height / 32) > budget) {
    const shrink = Math.sqrt((1024 * budget) / (width * height));
    const adjusted =
      shrink *
      Math.min(
        Math.floor((width * shrink) / 32) / ((width * shrink) / 32),
        Math.floor((height * shrink) / 32) / ((height * shrink) / 32),
      );
    if (adjusted <= 0) return undefined;
    width = Math.max(1, Math.floor(width * adjusted));
    height = Math.max(1, Math.floor(height * adjusted));
  }
  return Math.ceil(Math.ceil(width / 32) * Math.ceil(height / 32) * 1.2);
}

export interface TokenEstimate {
  // SSE 原始响应里暴露的真实后端模型；请求里的 model 只是路由名（group/sol）。
  backend: string | null;
  // 该后端的标定：基线估算值 + 消息/工具各自的本地口径系数。
  scale: BackendProfile;
  // JSON 路径 → 本地估算 token，例如 tools、tools[3]、messages[2].content[1]、
  // messages[0].content.sections[2]、messages[6].tool_calls[0]。系数未乘，由调用方按类别换算。
  units: Record<string, number>;
  imageUnits: Record<string, number>;
  unknownImages: string[];
  // 不透明推理状态随请求携带；密文长度不能换算成模型上下文 token。
  unknownReasoning?: string[];
  // 分块合计（本地口径，未乘系数、不含基线估算值）。
  estimated: number;
  // 补显示思考的本地估算 token，按消息下标给出（messages[i].reasoning，未乘系数）。
  // 这些思考没随请求发出、不在 units 里，页面要单独显示它们的成本和占比。
  backfilled?: Record<number, number>;
}

function estimate(path: string, value: unknown, units: Record<string, number>): number {
  const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  const tokens = countTokens(text);
  if (tokens) units[path] = tokens;
  return tokens;
}

function reasoningUnits(
  path: string,
  value: unknown,
  units: Record<string, number>,
  unknownReasoning: string[],
): number {
  let total = 0;
  let opaque = false;
  const visit = (part: unknown) => {
    if (typeof part === 'string') {
      total += countTokens(part);
      return;
    }
    if (Array.isArray(part)) {
      part.forEach(visit);
      return;
    }
    const item = object(part);
    if (
      item.type === 'reasoning.encrypted' ||
      item.type === 'redacted_thinking' ||
      item.redacted === true
    ) {
      opaque = true;
      return;
    }
    const signature =
      item.type === 'reasoning.signature'
        ? item.signature
        : (item.thinkingSignature ?? (item.type === 'thinking' ? item.signature : undefined));
    // Pi also stores plain-text field names in this slot; these are not opaque state.
    if (
      typeof signature === 'string' &&
      signature &&
      !['reasoning', 'reasoning_content', 'reasoning_text'].includes(signature)
    )
      opaque = true;
    if (typeof item.encrypted_content === 'string' && item.encrypted_content) opaque = true;
    // IDs、签名、密文和 JSON 包装不是可读思考。摘要也只估算其可见文本。
    for (const key of [
      'thinking',
      'text',
      'reasoning',
      'reasoning_content',
      'summary',
      'content',
    ]) {
      if (item[key] !== undefined) visit(item[key]);
    }
  };
  visit(value);
  if (opaque) unknownReasoning.push(path);
  if (total) units[path] = total;
  return total;
}

function contentUnits(
  path: string,
  value: unknown,
  split: boolean,
  units: Record<string, number>,
  imageUnits: Record<string, number>,
  unknownImages: string[],
  unknownReasoning: string[],
): number {
  if (typeof value === 'string') {
    if (!split) return estimate(path, value, units);
    return sectionSpans(value).reduce((total, span, index) => {
      const section = `${path}.sections[${index}]`;
      const count = estimate(section, span, units);
      if (/^<(?:skills|available_skills)(?:\s|>)/.test(span)) {
        Array.from(span.matchAll(/<skill>\s*<name>([^<]*)<\/name>[\s\S]*?<\/skill>/g)).forEach(
          (entry, position) => {
            estimate(`${section}.skills[${position}]`, entry[0], units);
          },
        );
      }
      return total + count;
    }, 0);
  }
  if (!Array.isArray(value)) return 0;
  let total = 0;
  value.forEach((part, index) => {
    const item = object(part);
    const partPath = `${path}[${index}]`;
    if (typeof part === 'string') {
      total += contentUnits(
        partPath,
        part,
        split,
        units,
        imageUnits,
        unknownImages,
        unknownReasoning,
      );
      return;
    }
    if (['image', 'image_url', 'input_image'].includes(String(item.type))) {
      // The compact current-context view keeps the part path and records the exact dimensions,
      // so image tokens stay identical without sending the base64 payload through the worker.
      const marker = object(item.loom);
      if (
        typeof marker.ref === 'string' &&
        typeof marker.width === 'number' &&
        marker.width > 0 &&
        typeof marker.height === 'number' &&
        marker.height > 0
      ) {
        const detail = object(item.image_url).detail ?? item.detail ?? 'auto';
        const estimateValue = imageTokenEstimate(marker.width, marker.height, String(detail));
        if (estimateValue === undefined) unknownImages.push(partPath);
        else imageUnits[partPath] = estimateValue;
        return;
      }
      const url = typeof item.image_url === 'string' ? item.image_url : object(item.image_url).url;
      const source =
        typeof url === 'string'
          ? url
          : typeof item.data === 'string'
            ? item.data
            : object(item.source).data;
      const data =
        typeof source === 'string'
          ? source.startsWith('data:')
            ? source.split(',')[1]
            : item.type === 'image'
              ? source
              : undefined
          : undefined;
      let estimateValue: number | undefined;
      if (data) {
        const dimensions = extractImageDimensionsFromBase64(data);
        if (dimensions) {
          const detail = object(item.image_url).detail ?? item.detail ?? 'auto';
          estimateValue = imageTokenEstimate(dimensions.width, dimensions.height, String(detail));
        }
      }
      if (estimateValue === undefined) unknownImages.push(partPath);
      else imageUnits[partPath] = estimateValue;
      return;
    }
    if (['thinking', 'reasoning', 'redacted_thinking'].includes(String(item.type))) {
      total += reasoningUnits(partPath, part, units, unknownReasoning);
      return;
    }
    // Non-image structured blocks are estimated as JSON.
    const text = item.type === 'text' && typeof item.text === 'string' ? item.text : undefined;
    total +=
      text === undefined
        ? estimate(partPath, part, units)
        : contentUnits(partPath, text, false, units, imageUnits, unknownImages, unknownReasoning);
  });
  return total;
}

function messageUnits(
  base: string,
  message: Record<string, unknown>,
  units: Record<string, number>,
  imageUnits: Record<string, number>,
  unknownImages: string[],
  unknownReasoning: string[],
) {
  const split = message.role === 'system' || message.role === 'developer';
  let total = contentUnits(
    `${base}.content`,
    message.content,
    split,
    units,
    imageUnits,
    unknownImages,
    unknownReasoning,
  );
  for (const key of reasoningKeys) {
    const value = message[key];
    if (Array.isArray(value)) {
      value.forEach((part, index) => {
        total += reasoningUnits(`${base}.${key}[${index}]`, part, units, unknownReasoning);
      });
    } else if (value !== undefined) {
      total += reasoningUnits(`${base}.${key}`, value, units, unknownReasoning);
    }
  }
  if (Array.isArray(message.tool_calls)) {
    message.tool_calls.forEach((call, index) => {
      total += estimate(`${base}.tool_calls[${index}]`, call, units);
    });
  } else if (message.tool_calls !== undefined) {
    total += estimate(`${base}.tool_calls`, message.tool_calls, units);
  }
  if (message.function_call !== undefined) {
    total += estimate(`${base}.function_call`, message.function_call, units);
  }
  return total;
}

export function requestTokens(
  request: unknown,
  backend: string | null,
  backfilled?: ReadonlyMap<number, string>,
): TokenEstimate {
  const payload = requestContext(object(request));
  const units: Record<string, number> = {};
  const imageUnits: Record<string, number> = {};
  const unknownImages: string[] = [];
  const unknownReasoning: string[] = [];
  let estimated = 0;
  if (Array.isArray(payload.tools)) {
    estimated += estimate('tools', payload.tools, units);
    payload.tools.forEach((tool, index) => {
      estimate(`tools[${index}]`, tool, units);
    });
  } else if (payload.tools !== undefined) {
    estimated += estimate('tools', payload.tools, units);
  }
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  messages.forEach((message, index) => {
    estimated += messageUnits(
      `messages[${index}]`,
      object(message),
      units,
      imageUnits,
      unknownImages,
      unknownReasoning,
    );
  });
  // 请求里没带的思考也按「请求消息上会占多少」计：补显示后块的 token 和占比才对得上。
  const backfilledUnits: Record<number, number> = {};
  for (const [index, text] of backfilled ?? []) {
    const count = countTokens(text);
    if (count) backfilledUnits[index] = count;
  }
  const scale = profileForBackend(backend);
  return {
    backend,
    scale,
    units,
    imageUnits,
    unknownImages,
    ...(unknownReasoning.length ? { unknownReasoning } : {}),
    ...(Object.keys(backfilledUnits).length ? { backfilled: backfilledUnits } : {}),
    estimated: estimated + Object.values(imageUnits).reduce((sum, n) => sum + n, 0),
  };
}

// 真实后端只出现在响应里：SSE 每个 chunk 的顶层/嵌套 model，或非流式响应体的 model。
export function responseModel(raw: string, streaming: boolean): string | null {
  const counts = new Map<string, number>();
  const note = (value: unknown) => {
    if (typeof value === 'string' && value) counts.set(value, (counts.get(value) ?? 0) + 1);
  };
  const notePayload = (parsed: unknown) => {
    const record = object(parsed);
    note(
      record.model ??
        object(record.response).model ??
        object(record.message).model ??
        object(record.interaction).model,
    );
  };
  if (!streaming) {
    try {
      notePayload(JSON.parse(raw));
    } catch {
      // 响应体不是 JSON：无法判断后端。
    }
  } else {
    for (const line of raw.replace(/\r\n?/g, '\n').split('\n')) {
      const text = line.trim();
      if (!text.startsWith('data:')) continue;
      const data = text.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        notePayload(JSON.parse(data));
      } catch {
        // 半截或被截断的 chunk 跳过，计数只看能解析的部分。
      }
    }
  }
  let backend: string | null = null;
  let most = 0;
  for (const [model, count] of counts) {
    if (count > most) {
      backend = model;
      most = count;
    }
  }
  return backend;
}

export function backendOf(record: unknown): string | null {
  const value = object(record);
  const response = object(value.response);
  if (typeof response.model === 'string' && response.model) return response.model;
  // 旧记录没有落盘的 model，只能从原始响应里补一次。
  return responseModel(String(response.raw ?? ''), object(value.request).stream === true);
}
