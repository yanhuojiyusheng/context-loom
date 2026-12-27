import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { unwrapProxyUrl } from './agent-registry.ts';

export const CODEX_API_DEFAULT_UPSTREAM = 'https://api.openai.com/v1';
export const CODEX_CHATGPT_DEFAULT_UPSTREAM = 'https://chatgpt.com/backend-api/codex';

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

function parseTableHeader(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']') || trimmed.startsWith('[[')) {
    return undefined;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return undefined;
  const segments: string[] = [];
  let current = '';
  let inQuote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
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

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const header = parseTableHeader(line);
    if (header) {
      section = header;
      continue;
    }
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
