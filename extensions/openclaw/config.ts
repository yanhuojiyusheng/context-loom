import { homedir } from 'node:os';
import { resolve } from 'node:path';

export interface OpenClawLoomConfig {
  enabled: boolean;
  baseUrl?: string;
  dataDir?: string;
  autoStart: boolean;
  rewriteTimeoutMs: number;
  ingestTimeoutMs: number;
}

export interface ParsedOpenClawLoomConfig {
  config: OpenClawLoomConfig;
  warnings: string[];
}

export const OPENCLAW_PLUGIN_CONFIG_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    enabled: { type: 'boolean', default: true },
    baseUrl: { type: 'string' },
    dataDir: { type: 'string' },
    autoStart: { type: 'boolean', default: true },
    rewriteTimeoutMs: { type: 'integer', minimum: 100, maximum: 5000, default: 1000 },
    ingestTimeoutMs: { type: 'integer', minimum: 200, maximum: 10000, default: 2000 },
  },
};

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

/**
 * Validate that a configured Loom URL points strictly at a local IPv4 loopback HTTP origin
 * (`127.0.0.1` or `localhost`, normalized to `127.0.0.1` to match `src/service.ts` and
 * `src/server-http.ts`) with no credentials, path, query, or hash.
 */
export function normalizeLoopbackBaseUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(host)) return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
    if (host === 'localhost') {
      parsed.hostname = '127.0.0.1';
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function clampTimeout(value: unknown, fallback: number, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.trunc(value);
  if (rounded < min || rounded > max) return Math.min(max, Math.max(min, rounded));
  return rounded === 0 ? fallback : rounded;
}

export function parseOpenClawLoomConfig(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env,
): ParsedOpenClawLoomConfig {
  const warnings: string[] = [];
  const config: OpenClawLoomConfig = {
    enabled: true,
    autoStart: true,
    rewriteTimeoutMs: 1000,
    ingestTimeoutMs: 2000,
  };

  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
    warnings.push('Ignoring invalid Context Loom pluginConfig (expected a JSON object).');
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.enabled === 'boolean') {
      config.enabled = obj.enabled;
    } else if (obj.enabled !== undefined) {
      warnings.push('Ignoring invalid "enabled" option (expected boolean).');
    }
    if (typeof obj.autoStart === 'boolean') {
      config.autoStart = obj.autoStart;
    } else if (obj.autoStart !== undefined) {
      warnings.push('Ignoring invalid "autoStart" option (expected boolean).');
    }
    if (typeof obj.baseUrl === 'string' && obj.baseUrl.trim()) {
      const normalized = normalizeLoopbackBaseUrl(obj.baseUrl);
      if (normalized) {
        config.baseUrl = normalized;
      } else {
        warnings.push(
          `Ignoring non-loopback or invalid "baseUrl" (${obj.baseUrl}); Context Loom only permits http://127.0.0.1 or http://localhost.`,
        );
      }
    } else if (obj.baseUrl !== undefined && obj.baseUrl !== '') {
      warnings.push('Ignoring invalid "baseUrl" option (expected string).');
    }
    if (typeof obj.dataDir === 'string' && obj.dataDir.trim()) {
      config.dataDir = expandHome(obj.dataDir);
    } else if (obj.dataDir !== undefined && obj.dataDir !== '') {
      warnings.push('Ignoring invalid "dataDir" option (expected string).');
    }
    if (obj.rewriteTimeoutMs !== undefined) {
      const clamped = clampTimeout(obj.rewriteTimeoutMs, 1000, 100, 5000);
      if (clamped !== null) {
        config.rewriteTimeoutMs = clamped;
      } else {
        warnings.push('Ignoring invalid "rewriteTimeoutMs" option (expected number in 100..5000).');
      }
    }
    if (obj.ingestTimeoutMs !== undefined) {
      const clamped = clampTimeout(obj.ingestTimeoutMs, 2000, 200, 10000);
      if (clamped !== null) {
        config.ingestTimeoutMs = clamped;
      } else {
        warnings.push('Ignoring invalid "ingestTimeoutMs" option (expected number in 200..10000).');
      }
    }
  }

  if (!config.baseUrl && typeof env.LOOM_URL === 'string' && env.LOOM_URL.trim()) {
    const normalized = normalizeLoopbackBaseUrl(env.LOOM_URL);
    if (normalized) {
      config.baseUrl = normalized;
    } else {
      warnings.push(
        `Ignoring non-loopback LOOM_URL (${env.LOOM_URL}); Context Loom only permits loopback HTTP URLs.`,
      );
    }
  }
  if (!config.dataDir && typeof env.LOOM_DATA_DIR === 'string' && env.LOOM_DATA_DIR.trim()) {
    config.dataDir = expandHome(env.LOOM_DATA_DIR);
  }

  return { config, warnings };
}
