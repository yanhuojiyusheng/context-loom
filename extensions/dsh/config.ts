import type { StandardSchemaIssue, StandardSchemaV1 } from './types.ts';

export interface DshLoomConfig {
  readonly enabled: boolean;
  readonly autoStart: boolean;
  readonly includeAuxiliary: boolean;
  readonly baseUrl?: string;
  readonly dataDir?: string;
}

const KNOWN_KEYS = new Set(['enabled', 'autoStart', 'includeAuxiliary', 'baseUrl', 'dataDir']);

function validateLoopbackBaseUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  return url.origin;
}

export function validateDshLoomConfig(
  input: unknown,
): { value: DshLoomConfig } | { issues: StandardSchemaIssue[] } {
  if (input === undefined || input === null) {
    return {
      value: {
        enabled: true,
        autoStart: true,
        includeAuxiliary: true,
      },
    };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return {
      issues: [{ message: 'context-loom config must be a plain object' }],
    };
  }
  const raw = input as Record<string, unknown>;
  const issues: StandardSchemaIssue[] = [];

  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) {
      issues.push({ message: `Unknown configuration key "${key}"`, path: [key] });
    }
  }

  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      issues.push({ message: 'enabled must be a boolean', path: ['enabled'] });
    } else {
      enabled = raw.enabled;
    }
  }

  let autoStart = true;
  if (raw.autoStart !== undefined) {
    if (typeof raw.autoStart !== 'boolean') {
      issues.push({ message: 'autoStart must be a boolean', path: ['autoStart'] });
    } else {
      autoStart = raw.autoStart;
    }
  }

  let includeAuxiliary = true;
  if (raw.includeAuxiliary !== undefined) {
    if (typeof raw.includeAuxiliary !== 'boolean') {
      issues.push({
        message: 'includeAuxiliary must be a boolean',
        path: ['includeAuxiliary'],
      });
    } else {
      includeAuxiliary = raw.includeAuxiliary;
    }
  }

  let baseUrl: string | undefined;
  if (raw.baseUrl !== undefined) {
    if (typeof raw.baseUrl !== 'string' || !raw.baseUrl.trim()) {
      issues.push({ message: 'baseUrl must be a non-empty string', path: ['baseUrl'] });
    } else {
      const normalized = validateLoopbackBaseUrl(raw.baseUrl.trim());
      if (!normalized) {
        issues.push({
          message: 'baseUrl must be a local HTTP URL at 127.0.0.1 without credentials or path',
          path: ['baseUrl'],
        });
      } else {
        baseUrl = normalized;
      }
    }
  }

  let dataDir: string | undefined;
  if (raw.dataDir !== undefined) {
    if (typeof raw.dataDir !== 'string' || !raw.dataDir.trim()) {
      issues.push({ message: 'dataDir must be a non-empty string', path: ['dataDir'] });
    } else {
      dataDir = raw.dataDir.trim();
    }
  }

  if (issues.length > 0) return { issues };
  return {
    value: {
      enabled,
      autoStart,
      includeAuxiliary,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(dataDir !== undefined ? { dataDir } : {}),
    },
  };
}

export const Config: StandardSchemaV1<Partial<DshLoomConfig> | undefined, DshLoomConfig> = {
  '~standard': {
    version: 1,
    vendor: 'context-loom',
    validate: validateDshLoomConfig,
  },
};
