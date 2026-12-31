import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildTaggedProxyUrl, unwrapProxyUrl } from './agent-registry.ts';
import { resolveNodeExecutable } from './service.ts';

export const CODEX_API_DEFAULT_UPSTREAM = 'https://api.openai.com/v1';
export const CODEX_CHATGPT_DEFAULT_UPSTREAM = 'https://chatgpt.com/backend-api/codex';
export const CODEX_MANAGED_STATE_FILENAME = '.context-loom-codex.json';
export const CODEX_MANAGED_COMMENT = '# Managed by Context Loom';
export const CODEX_HOOK_STATUS_MESSAGE = 'Context Loom: ensuring local proxy';

export type CodexAuthMode = 'chatgpt' | 'api' | 'unknown';

export interface ParsedCodexConfigRouting {
  openaiBaseUrl?: string;
  modelProvider?: string;
  forcedLoginMethod?: 'chatgpt' | 'api';
  providerBaseUrls: Record<string, string>;
  features: {
    responsesWebsockets?: boolean;
    responsesWebsocketsV2?: boolean;
  };
}

export interface DetectedCodexUpstream {
  upstream: string;
  source: 'config-openai-base-url' | 'config-provider' | 'env' | 'auth-chatgpt' | 'default-api';
  authMode: CodexAuthMode;
  modelProvider?: string;
}

export interface ExternalLoopbackProxyInfo {
  url: string;
  host: string;
  source: 'openai-base-url' | 'model-provider';
  providerId?: string;
}

export function getCodexHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CODEX_HOME?.trim();
  if (configured) return configured;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  return join(home || homedir(), '.codex');
}

export function getCodexConfigPath(codexHome: string): string {
  return join(codexHome, 'config.toml');
}

export function getCodexHooksPath(codexHome: string): string {
  return join(codexHome, 'hooks.json');
}

export function isCodexExecutable(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const leaf = trimmed.split(/[\\/]/u).pop() ?? trimmed;
  const base = leaf.replace(/\.(?:exe|cmd|bat|ps1|sh)$/iu, '').toLowerCase();
  return base === 'codex';
}

function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlStringValue(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === 'string' ? parsed : undefined;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return undefined;
}

function parseTomlBoolValue(raw: string): boolean | undefined {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  return undefined;
}

function parseTableSegments(inner: string): string[] | undefined {
  const trimmedInner = inner.trim();
  if (!trimmedInner) return undefined;
  const segments: string[] = [];
  let current = '';
  let inQuote: '"' | "'" | null = null;
  for (let i = 0; i < trimmedInner.length; i++) {
    const ch = trimmedInner[i];
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '.') {
      const part = current.trim();
      if (!part) return undefined;
      segments.push(part);
      current = '';
      continue;
    }
    current += ch;
  }
  const last = current.trim();
  if (!last || inQuote) return undefined;
  segments.push(last);
  return segments;
}

function parseTableHeader(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']') || trimmed.startsWith('[[')) {
    return undefined;
  }
  return parseTableSegments(trimmed.slice(1, -1));
}

function isArrayTableHeader(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[[') || !trimmed.endsWith(']]') || trimmed.length < 5) {
    return false;
  }
  return parseTableSegments(trimmed.slice(2, -2)) !== undefined;
}

function isTomlTableBoundary(line: string): boolean {
  return parseTableHeader(line) !== undefined || isArrayTableHeader(line);
}

/**
 * Lightweight, dependency-free TOML reader for Codex routing keys in `config.toml`.
 * Ignores secrets/credentials and only inspects non-secret routing & feature fields.
 */
export function parseCodexConfigRouting(content: string): ParsedCodexConfigRouting {
  const result: ParsedCodexConfigRouting = {
    providerBaseUrls: {},
    features: {},
  };
  let section: string[] = [];
  let inArrayTable = false;

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (isArrayTableHeader(line)) {
      section = [];
      inArrayTable = true;
      continue;
    }
    const header = parseTableHeader(line);
    if (header) {
      section = header;
      inArrayTable = false;
      continue;
    }
    if (inArrayTable) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line
      .slice(0, eq)
      .trim()
      .replace(/^["']|["']$/gu, '');
    const rawValue = line.slice(eq + 1).trim();

    if (section.length === 0) {
      if (key === 'openai_base_url') {
        const value = parseTomlStringValue(rawValue)?.trim();
        if (value) result.openaiBaseUrl = value;
      } else if (key === 'model_provider') {
        const value = parseTomlStringValue(rawValue)?.trim();
        if (value) result.modelProvider = value;
      } else if (key === 'forced_login_method') {
        const value = parseTomlStringValue(rawValue)?.trim().toLowerCase();
        if (value === 'chatgpt' || value === 'api') result.forcedLoginMethod = value;
      }
      continue;
    }

    if (section.length === 1 && section[0] === 'features') {
      if (key === 'responses_websockets') {
        const value = parseTomlBoolValue(rawValue);
        if (value !== undefined) result.features.responsesWebsockets = value;
      } else if (key === 'responses_websockets_v2') {
        const value = parseTomlBoolValue(rawValue);
        if (value !== undefined) result.features.responsesWebsocketsV2 = value;
      }
      continue;
    }

    if (section.length === 2 && section[0] === 'model_providers' && key === 'base_url') {
      const providerId = section[1];
      const value = parseTomlStringValue(rawValue)?.trim();
      if (providerId && value) {
        result.providerBaseUrls[providerId] = value;
      }
    }
  }

  return result;
}

/**
 * Detect whether Codex is configured for ChatGPT OAuth or OpenAI API key auth.
 * Only inspects non-secret structural keys (never stores, logs, or returns token values).
 */
export function detectCodexAuthMode(
  codexHome: string,
  env: NodeJS.ProcessEnv = process.env,
  parsedConfig?: ParsedCodexConfigRouting,
): CodexAuthMode {
  if (parsedConfig?.forcedLoginMethod) {
    return parsedConfig.forcedLoginMethod;
  }

  const authPath = join(codexHome, 'auth.json');
  if (existsSync(authPath)) {
    try {
      const parsed = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, unknown>;
      const mode =
        typeof parsed.auth_mode === 'string' ? parsed.auth_mode.trim().toLowerCase() : '';
      if (
        mode === 'chatgpt' ||
        mode === 'chatgpt_auth_tokens' ||
        mode === 'chatgptauthtokens' ||
        mode === 'oauth'
      ) {
        return 'chatgpt';
      }
      if (mode === 'apikey' || mode === 'api_key' || mode === 'api') {
        return 'api';
      }
      const hasTokensObj =
        parsed.tokens !== null &&
        typeof parsed.tokens === 'object' &&
        !Array.isArray(parsed.tokens) &&
        Object.keys(parsed.tokens as Record<string, unknown>).length > 0;
      const hasApiKeyField =
        typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim().length > 0;
      if (hasTokensObj && !hasApiKeyField) return 'chatgpt';
      if (hasApiKeyField) return 'api';
    } catch {
      // Ignore unreadable or non-JSON auth files.
    }
  }

  if (env.OPENAI_API_KEY?.trim()) return 'api';
  return 'unknown';
}

export function detectCodexDefaultUpstream(options?: {
  codexHome?: string;
  env?: NodeJS.ProcessEnv;
}): DetectedCodexUpstream {
  const env = options?.env ?? process.env;
  const codexHome = options?.codexHome ?? getCodexHomeDir(env);
  const configPath = getCodexConfigPath(codexHome);
  let parsedConfig: ParsedCodexConfigRouting | undefined;
  if (existsSync(configPath)) {
    try {
      parsedConfig = parseCodexConfigRouting(readFileSync(configPath, 'utf8'));
    } catch {
      // Ignore unreadable config.toml.
    }
  }

  const authMode = detectCodexAuthMode(codexHome, env, parsedConfig);
  const modelProvider = parsedConfig?.modelProvider;

  if (modelProvider && modelProvider !== 'openai') {
    const providerUrl = parsedConfig?.providerBaseUrls[modelProvider];
    if (providerUrl) {
      return {
        upstream: unwrapProxyUrl(providerUrl)?.upstream ?? providerUrl,
        source: 'config-provider',
        authMode,
        modelProvider,
      };
    }
  }

  if (parsedConfig?.openaiBaseUrl) {
    return {
      upstream: unwrapProxyUrl(parsedConfig.openaiBaseUrl)?.upstream ?? parsedConfig.openaiBaseUrl,
      source: 'config-openai-base-url',
      authMode,
      ...(modelProvider ? { modelProvider } : {}),
    };
  }

  const envBase = env.OPENAI_BASE_URL?.trim();
  if (envBase) {
    return {
      upstream: unwrapProxyUrl(envBase)?.upstream ?? envBase,
      source: 'env',
      authMode,
      ...(modelProvider ? { modelProvider } : {}),
    };
  }

  if (authMode === 'chatgpt') {
    return {
      upstream: CODEX_CHATGPT_DEFAULT_UPSTREAM,
      source: 'auth-chatgpt',
      authMode,
      ...(modelProvider ? { modelProvider } : {}),
    };
  }

  return {
    upstream: CODEX_API_DEFAULT_UPSTREAM,
    source: 'default-api',
    authMode,
    ...(modelProvider ? { modelProvider } : {}),
  };
}

export interface CodexManagedState {
  version: 1;
  mode: 'openai-base-url' | 'model-provider';
  providerId?: string;
  proxyUrl: string;
  upstream: string;
  previousBaseUrl: string | null;
  previousResponsesWebsockets: boolean | null;
  previousResponsesWebsocketsV2: boolean | null;
  previousProviderSupportsWebsockets: boolean | null;
}

export function getCodexManagedStatePath(codexHome: string): string {
  return join(codexHome, CODEX_MANAGED_STATE_FILENAME);
}

export function readManagedCodexState(codexHome: string): CodexManagedState | null {
  const path = getCodexManagedStatePath(codexHome);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<CodexManagedState>;
    if (
      parsed.version !== 1 ||
      (parsed.mode !== 'openai-base-url' && parsed.mode !== 'model-provider') ||
      typeof parsed.proxyUrl !== 'string' ||
      typeof parsed.upstream !== 'string'
    ) {
      return null;
    }
    return {
      version: 1,
      mode: parsed.mode,
      ...(typeof parsed.providerId === 'string' ? { providerId: parsed.providerId } : {}),
      proxyUrl: parsed.proxyUrl,
      upstream: parsed.upstream,
      previousBaseUrl: typeof parsed.previousBaseUrl === 'string' ? parsed.previousBaseUrl : null,
      previousResponsesWebsockets:
        typeof parsed.previousResponsesWebsockets === 'boolean'
          ? parsed.previousResponsesWebsockets
          : null,
      previousResponsesWebsocketsV2:
        typeof parsed.previousResponsesWebsocketsV2 === 'boolean'
          ? parsed.previousResponsesWebsocketsV2
          : null,
      previousProviderSupportsWebsockets:
        typeof parsed.previousProviderSupportsWebsockets === 'boolean'
          ? parsed.previousProviderSupportsWebsockets
          : null,
    };
  } catch {
    return null;
  }
}

function findTableRange(
  lines: readonly string[],
  targetTable: readonly string[],
): { headerIndex: number; endIndex: number } | null {
  let headerIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const stripped = stripTomlComment(lines[i] ?? '').trim();
    if (isArrayTableHeader(stripped)) {
      if (headerIndex >= 0) {
        return { headerIndex, endIndex: i };
      }
      continue;
    }
    const header = parseTableHeader(stripped);
    if (!header) continue;
    if (headerIndex >= 0) {
      return { headerIndex, endIndex: i };
    }
    if (
      header.length === targetTable.length &&
      header.every((seg, idx) => seg === targetTable[idx])
    ) {
      headerIndex = i;
    }
  }
  if (headerIndex >= 0) {
    return { headerIndex, endIndex: lines.length };
  }
  return null;
}

function findTopLevelEnd(lines: readonly string[]): number {
  for (let i = 0; i < lines.length; i++) {
    const stripped = stripTomlComment(lines[i] ?? '').trim();
    if (isTomlTableBoundary(stripped)) return i;
  }
  return lines.length;
}

function extractKeyNameFromLine(rawLine: string): string | undefined {
  const line = stripTomlComment(rawLine).trim();
  if (!line || isTomlTableBoundary(line)) return undefined;
  const eq = line.indexOf('=');
  if (eq <= 0) return undefined;
  return line
    .slice(0, eq)
    .trim()
    .replace(/^["']|["']$/gu, '');
}

function formatTableHeaderPath(segments: readonly string[]): string {
  const bare = /^[A-Za-z0-9_-]+$/u;
  return segments.map((seg) => (bare.test(seg) ? seg : JSON.stringify(seg))).join('.');
}

function upsertTomlKey(
  lines: string[],
  table: readonly string[] | null,
  key: string,
  formattedValue: string,
  managedComment = true,
): string[] {
  const out = [...lines];
  const rendered = managedComment
    ? `${key} = ${formattedValue} ${CODEX_MANAGED_COMMENT}`
    : `${key} = ${formattedValue}`;

  if (!table || table.length === 0) {
    const end = findTopLevelEnd(out);
    for (let i = 0; i < end; i++) {
      if (extractKeyNameFromLine(out[i] ?? '') === key) {
        out[i] = rendered;
        return out;
      }
    }
    let insertAt = end;
    while (insertAt > 0 && !(out[insertAt - 1] ?? '').trim()) insertAt--;
    out.splice(insertAt, 0, rendered);
    return out;
  }

  const range = findTableRange(out, table);
  if (range) {
    for (let i = range.headerIndex + 1; i < range.endIndex; i++) {
      if (extractKeyNameFromLine(out[i] ?? '') === key) {
        out[i] = rendered;
        return out;
      }
    }
    let insertAt = range.endIndex;
    while (insertAt > range.headerIndex + 1 && !(out[insertAt - 1] ?? '').trim()) insertAt--;
    out.splice(insertAt, 0, rendered);
    return out;
  }

  if (out.length > 0 && (out[out.length - 1] ?? '').trim().length > 0) {
    out.push('');
  }
  out.push(`[${formatTableHeaderPath(table)}]`, rendered);
  return out;
}

function removeTomlKey(
  lines: string[],
  table: readonly string[] | null,
  key: string,
  pruneEmptyTable = false,
): string[] {
  const out = [...lines];
  if (!table || table.length === 0) {
    const end = findTopLevelEnd(out);
    for (let i = end - 1; i >= 0; i--) {
      if (extractKeyNameFromLine(out[i] ?? '') === key) {
        out.splice(i, 1);
      }
    }
    return out;
  }

  const range = findTableRange(out, table);
  if (!range) return out;
  for (let i = range.endIndex - 1; i > range.headerIndex; i--) {
    if (extractKeyNameFromLine(out[i] ?? '') === key) {
      out.splice(i, 1);
    }
  }
  if (pruneEmptyTable) {
    const updated = findTableRange(out, table);
    if (updated) {
      const hasBody = out
        .slice(updated.headerIndex + 1, updated.endIndex)
        .some((line) => stripTomlComment(line).trim().length > 0);
      if (!hasBody) {
        let start = updated.headerIndex;
        while (start > 0 && !(out[start - 1] ?? '').trim()) start--;
        out.splice(start, updated.endIndex - start);
      }
    }
  }
  return out;
}

function parseProviderSupportsWebsockets(content: string, providerId: string): boolean | null {
  const lines = content.split(/\r?\n/u);
  const range = findTableRange(lines, ['model_providers', providerId]);
  if (!range) return null;
  for (let i = range.headerIndex + 1; i < range.endIndex; i++) {
    const line = stripTomlComment(lines[i] ?? '').trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line
      .slice(0, eq)
      .trim()
      .replace(/^["']|["']$/gu, '');
    if (key === 'supports_websockets') {
      const parsed = parseTomlBoolValue(line.slice(eq + 1));
      if (parsed !== undefined) return parsed;
    }
  }
  return null;
}

function quotePosixArg(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`;
}

function quoteWinArg(value: string): string {
  return `"${value.replace(/"/gu, '""')}"`;
}

function buildManagedHookCommands(projectRootDir: string): {
  command: string;
  commandWindows: string;
} {
  const nodeBin = resolveNodeExecutable();
  const loomCli = resolve(projectRootDir, 'bin', 'loom.js');
  return {
    command: `${quotePosixArg(nodeBin)} ${quotePosixArg(loomCli)} start >/dev/null 2>&1 || true`,
    commandWindows: `${quoteWinArg(nodeBin)} ${quoteWinArg(loomCli)} start >nul 2>&1 || exit /b 0`,
  };
}

interface CodexHooksFileShape {
  description?: string;
  hooks?: Record<string, unknown>;
}

function isManagedSessionStartHandler(handler: unknown): boolean {
  if (!handler || typeof handler !== 'object' || Array.isArray(handler)) return false;
  const rec = handler as Record<string, unknown>;
  return rec.statusMessage === CODEX_HOOK_STATUS_MESSAGE;
}

export function hasManagedCodexSessionStartHook(codexHome: string): boolean {
  const hooksPath = getCodexHooksPath(codexHome);
  if (!existsSync(hooksPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(hooksPath, 'utf8')) as CodexHooksFileShape;
    const groups = parsed.hooks?.SessionStart;
    if (!Array.isArray(groups)) return false;
    return groups.some((group) => {
      if (!group || typeof group !== 'object' || Array.isArray(group)) return false;
      const handlers = (group as { hooks?: unknown }).hooks;
      return Array.isArray(handlers) && handlers.some(isManagedSessionStartHandler);
    });
  } catch {
    return false;
  }
}

function filterOutManagedSessionStart(groups: unknown): unknown[] {
  if (!Array.isArray(groups)) return [];
  const kept: unknown[] = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object' || Array.isArray(group)) {
      kept.push(group);
      continue;
    }
    const rec = group as Record<string, unknown>;
    if (!Array.isArray(rec.hooks)) {
      kept.push(group);
      continue;
    }
    const remainingHandlers = rec.hooks.filter((h) => !isManagedSessionStartHandler(h));
    if (remainingHandlers.length > 0) {
      kept.push({ ...rec, hooks: remainingHandlers });
    }
  }
  return kept;
}

export function installManagedCodexSessionStartHook(
  codexHome: string,
  projectRootDir: string,
): void {
  const hooksPath = getCodexHooksPath(codexHome);
  let doc: CodexHooksFileShape = {};
  if (existsSync(hooksPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(hooksPath, 'utf8'));
    } catch {
      throw new Error(
        `Existing ${hooksPath} is not valid JSON; fix it before connecting Codex automatically.`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Existing ${hooksPath} must be a JSON object.`);
    }
    doc = { ...(parsed as CodexHooksFileShape) };
  }

  const hooksObj: Record<string, unknown> =
    doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks) ? { ...doc.hooks } : {};
  const existingSessionStart = filterOutManagedSessionStart(hooksObj.SessionStart);
  const { command, commandWindows } = buildManagedHookCommands(projectRootDir);
  existingSessionStart.push({
    hooks: [
      {
        type: 'command',
        command,
        commandWindows,
        timeout: 8,
        statusMessage: CODEX_HOOK_STATUS_MESSAGE,
      },
    ],
  });
  hooksObj.SessionStart = existingSessionStart;

  const nextDoc: CodexHooksFileShape = {
    ...(typeof doc.description === 'string' ? { description: doc.description } : {}),
    hooks: hooksObj,
  };
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(hooksPath, `${JSON.stringify(nextDoc, null, 2)}\n`, 'utf8');
}

export function removeManagedCodexSessionStartHook(codexHome: string): void {
  const hooksPath = getCodexHooksPath(codexHome);
  if (!existsSync(hooksPath)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(hooksPath, 'utf8'));
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const doc = parsed as CodexHooksFileShape;
  if (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks)) return;

  const hooksObj: Record<string, unknown> = { ...doc.hooks };
  const remaining = filterOutManagedSessionStart(hooksObj.SessionStart);
  if (remaining.length > 0) {
    hooksObj.SessionStart = remaining;
  } else {
    delete hooksObj.SessionStart;
  }

  if (Object.keys(hooksObj).length === 0 && doc.description === undefined) {
    unlinkSync(hooksPath);
    return;
  }
  const nextDoc: CodexHooksFileShape = {
    ...(typeof doc.description === 'string' ? { description: doc.description } : {}),
    hooks: hooksObj,
  };
  writeFileSync(hooksPath, `${JSON.stringify(nextDoc, null, 2)}\n`, 'utf8');
}

function restoreCodexFile(path: string, previousContent: string | null): void {
  if (previousContent === null) {
    if (existsSync(path)) unlinkSync(path);
    return;
  }
  writeFileSync(path, previousContent, 'utf8');
}

function getActiveCodexRoutingUrl(parsed: ParsedCodexConfigRouting): string | undefined {
  if (parsed.modelProvider && parsed.modelProvider !== 'openai') {
    return parsed.providerBaseUrls[parsed.modelProvider];
  }
  return parsed.openaiBaseUrl;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '');
  return (
    lower === 'localhost' || lower === '::1' || lower === '127.0.0.1' || lower.startsWith('127.')
  );
}

/**
 * Detect whether Codex's active routing URL already points at another local loopback proxy
 * (not Context Loom). Used to avoid fighting over `config.toml` or wrapping an unreachable
 * peer-side loopback address across WSL/Windows.
 */
export function detectCodexExternalLoopbackProxy(
  parsedConfig: ParsedCodexConfigRouting | undefined,
): ExternalLoopbackProxyInfo | null {
  if (!parsedConfig) return null;
  const usesProvider =
    Boolean(parsedConfig.modelProvider) &&
    parsedConfig.modelProvider !== 'openai' &&
    Boolean(parsedConfig.providerBaseUrls[parsedConfig.modelProvider ?? '']);
  const activeUrl = usesProvider
    ? parsedConfig.providerBaseUrls[parsedConfig.modelProvider ?? '']
    : parsedConfig.openaiBaseUrl;
  if (!activeUrl) return null;
  if (unwrapProxyUrl(activeUrl) !== null) return null;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(activeUrl.trim());
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;
  if (!isLoopbackHostname(parsedUrl.hostname)) return null;
  return {
    url: activeUrl.trim(),
    host: parsedUrl.host,
    source: usesProvider ? 'model-provider' : 'openai-base-url',
    ...(usesProvider && parsedConfig.modelProvider
      ? { providerId: parsedConfig.modelProvider }
      : {}),
  };
}

function getManagedTargetUrl(
  parsed: ParsedCodexConfigRouting,
  state: CodexManagedState,
): string | undefined {
  if (state.mode === 'model-provider' && state.providerId) {
    return parsed.providerBaseUrls[state.providerId];
  }
  return parsed.openaiBaseUrl;
}

export function installManagedCodexIntegration(options: {
  codexHome: string;
  loomBaseUrl: string;
  projectRootDir: string;
  env?: NodeJS.ProcessEnv;
  skipSessionStartHook?: boolean;
}): CodexManagedState {
  const { codexHome, loomBaseUrl, projectRootDir } = options;
  const env = options.env ?? process.env;
  mkdirSync(codexHome, { recursive: true });

  const configPath = getCodexConfigPath(codexHome);
  const existingContent = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const parsed = parseCodexConfigRouting(existingContent);
  const priorManaged = readManagedCodexState(codexHome);
  const activeUrl = getActiveCodexRoutingUrl(parsed);
  const activePointsToLoom = activeUrl ? unwrapProxyUrl(activeUrl) !== null : false;
  // Only reuse prior managed state when config.toml still points to Loom; if modified
  // externally to a new upstream, treat the stale state as superseded and snapshot fresh.
  const effectivePrior = priorManaged && activePointsToLoom ? priorManaged : null;
  const detected = detectCodexDefaultUpstream({ codexHome, env });

  const useCustomProvider =
    Boolean(parsed.modelProvider) &&
    parsed.modelProvider !== 'openai' &&
    Boolean(parsed.providerBaseUrls[parsed.modelProvider ?? '']);
  const providerId = useCustomProvider ? parsed.modelProvider : undefined;
  const upstream = effectivePrior?.upstream ?? detected.upstream;
  const proxyUrl = buildTaggedProxyUrl(loomBaseUrl, 'codex', upstream);

  const state: CodexManagedState = effectivePrior
    ? {
        ...effectivePrior,
        mode: useCustomProvider ? 'model-provider' : 'openai-base-url',
        ...(providerId ? { providerId } : {}),
        proxyUrl,
        upstream,
      }
    : {
        version: 1,
        mode: useCustomProvider ? 'model-provider' : 'openai-base-url',
        ...(providerId ? { providerId } : {}),
        proxyUrl,
        upstream,
        previousBaseUrl: useCustomProvider
          ? (parsed.providerBaseUrls[providerId ?? ''] ?? null)
          : (parsed.openaiBaseUrl ?? null),
        previousResponsesWebsockets: parsed.features.responsesWebsockets ?? null,
        previousResponsesWebsocketsV2: parsed.features.responsesWebsocketsV2 ?? null,
        previousProviderSupportsWebsockets: providerId
          ? parseProviderSupportsWebsockets(existingContent, providerId)
          : null,
      };

  let lines = existingContent ? existingContent.replace(/\r?\n$/u, '').split(/\r?\n/u) : [];
  if (state.mode === 'model-provider' && state.providerId) {
    lines = upsertTomlKey(
      lines,
      ['model_providers', state.providerId],
      'base_url',
      JSON.stringify(proxyUrl),
    );
    lines = upsertTomlKey(
      lines,
      ['model_providers', state.providerId],
      'supports_websockets',
      'false',
    );
  } else {
    lines = upsertTomlKey(lines, null, 'openai_base_url', JSON.stringify(proxyUrl));
  }
  lines = upsertTomlKey(lines, ['features'], 'responses_websockets', 'false');
  lines = upsertTomlKey(lines, ['features'], 'responses_websockets_v2', 'false');

  const nextToml = `${lines.join('\n').replace(/\n+$/u, '')}\n`;
  const statePath = getCodexManagedStatePath(codexHome);
  const hooksPath = getCodexHooksPath(codexHome);
  const previousConfig = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
  const previousState = existsSync(statePath) ? readFileSync(statePath, 'utf8') : null;
  const previousHooks = existsSync(hooksPath) ? readFileSync(hooksPath, 'utf8') : null;
  try {
    writeFileSync(configPath, nextToml, 'utf8');
    writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    if (!options.skipSessionStartHook) {
      installManagedCodexSessionStartHook(codexHome, projectRootDir);
    }
  } catch (error) {
    restoreCodexFile(configPath, previousConfig);
    restoreCodexFile(statePath, previousState);
    restoreCodexFile(hooksPath, previousHooks);
    throw error;
  }
  return state;
}

export interface UninstallManagedCodexIntegrationResult {
  restoredConfig: boolean;
  warning?: string;
}

export function uninstallManagedCodexIntegration(
  codexHome: string,
): UninstallManagedCodexIntegrationResult {
  const statePath = getCodexManagedStatePath(codexHome);
  const state = readManagedCodexState(codexHome);
  const stateFileExists = existsSync(statePath);
  const configPath = getCodexConfigPath(codexHome);
  let restoredConfig = false;
  let warning: string | undefined;

  if (state && existsSync(configPath)) {
    const existingContent = readFileSync(configPath, 'utf8');
    const parsedCurrent = parseCodexConfigRouting(existingContent);
    const currentTargetUrl = getManagedTargetUrl(parsedCurrent, state);
    const targetStillPointsToLoom = currentTargetUrl
      ? unwrapProxyUrl(currentTargetUrl) !== null
      : false;
    if (!targetStillPointsToLoom) {
      warning = `codex config.toml no longer points to Context Loom (modified externally); left ${configPath} untouched and cleaned up managed state.`;
    } else {
      restoredConfig = true;
      let lines = existingContent.replace(/\r?\n$/u, '').split(/\r?\n/u);
      if (state.mode === 'model-provider' && state.providerId) {
        if (state.previousBaseUrl !== null) {
          lines = upsertTomlKey(
            lines,
            ['model_providers', state.providerId],
            'base_url',
            JSON.stringify(state.previousBaseUrl),
            false,
          );
        } else {
          lines = removeTomlKey(lines, ['model_providers', state.providerId], 'base_url', false);
        }
        if (state.previousProviderSupportsWebsockets !== null) {
          lines = upsertTomlKey(
            lines,
            ['model_providers', state.providerId],
            'supports_websockets',
            String(state.previousProviderSupportsWebsockets),
            false,
          );
        } else {
          lines = removeTomlKey(
            lines,
            ['model_providers', state.providerId],
            'supports_websockets',
            false,
          );
        }
      } else if (state.previousBaseUrl !== null) {
        lines = upsertTomlKey(
          lines,
          null,
          'openai_base_url',
          JSON.stringify(state.previousBaseUrl),
          false,
        );
      } else {
        lines = removeTomlKey(lines, null, 'openai_base_url');
      }

      if (state.previousResponsesWebsockets !== null) {
        lines = upsertTomlKey(
          lines,
          ['features'],
          'responses_websockets',
          String(state.previousResponsesWebsockets),
          false,
        );
      } else {
        lines = removeTomlKey(lines, ['features'], 'responses_websockets', true);
      }

      if (state.previousResponsesWebsocketsV2 !== null) {
        lines = upsertTomlKey(
          lines,
          ['features'],
          'responses_websockets_v2',
          String(state.previousResponsesWebsocketsV2),
          false,
        );
      } else {
        lines = removeTomlKey(lines, ['features'], 'responses_websockets_v2', true);
      }

      const trimmed = lines.join('\n').trim();
      writeFileSync(configPath, trimmed ? `${trimmed}\n` : '', 'utf8');
    }
  } else if (state) {
    warning = `codex config.toml was not found at ${configPath}; skipped restoring previous config.`;
  } else if (stateFileExists) {
    warning = `managed state file ${statePath} is unreadable; skipped restoring previous config.toml. Review ${configPath} manually.`;
  } else if (existsSync(configPath)) {
    warning = `managed state file ${statePath} was missing; skipped restoring previous config.toml. Review ${configPath} manually.`;
  }

  if (existsSync(statePath)) {
    unlinkSync(statePath);
  }
  removeManagedCodexSessionStartHook(codexHome);
  return {
    restoredConfig,
    ...(warning ? { warning } : {}),
  };
}
