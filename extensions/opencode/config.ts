export interface OpenCodeLoomConfig {
  readonly enabled: boolean;
  readonly autoStart: boolean;
  readonly includeAuxiliary: boolean;
  readonly baseUrl?: string;
  readonly dataDir?: string;
}

function normalizeLoopbackBaseUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (
    url.protocol !== 'http:' ||
    (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  if (url.hostname === 'localhost') {
    url.hostname = '127.0.0.1';
  }
  return url.origin;
}

/**
 * Parse OpenCode plugin options (`ctx.options`) with strict loopback URL checks and fail-safe
 * defaults so an invalid option never prevents OpenCode from starting.
 */
export function parseOpenCodeLoomConfig(input: unknown): {
  config: OpenCodeLoomConfig;
  warnings: string[];
} {
  const warnings: string[] = [];
  if (input === undefined || input === null) {
    return {
      config: { enabled: true, autoStart: true, includeAuxiliary: true },
      warnings,
    };
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    warnings.push('context-loom options must be a plain object; using defaults');
    return {
      config: { enabled: true, autoStart: true, includeAuxiliary: true },
      warnings,
    };
  }
  const raw = input as Record<string, unknown>;

  let enabled = true;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === 'boolean') enabled = raw.enabled;
    else warnings.push('enabled must be a boolean; defaulting to true');
  }

  let autoStart = true;
  if (raw.autoStart !== undefined) {
    if (typeof raw.autoStart === 'boolean') autoStart = raw.autoStart;
    else warnings.push('autoStart must be a boolean; defaulting to true');
  }

  let includeAuxiliary = true;
  if (raw.includeAuxiliary !== undefined) {
    if (typeof raw.includeAuxiliary === 'boolean') includeAuxiliary = raw.includeAuxiliary;
    else warnings.push('includeAuxiliary must be a boolean; defaulting to true');
  }

  let baseUrl: string | undefined;
  if (raw.baseUrl !== undefined) {
    if (typeof raw.baseUrl === 'string' && raw.baseUrl.trim()) {
      const normalized = normalizeLoopbackBaseUrl(raw.baseUrl.trim());
      if (normalized) baseUrl = normalized;
      else
        warnings.push(
          'baseUrl must be a local HTTP URL at 127.0.0.1 or localhost without credentials or path; ignoring override',
        );
    } else {
      warnings.push('baseUrl must be a non-empty string; ignoring override');
    }
  }

  let dataDir: string | undefined;
  if (raw.dataDir !== undefined) {
    if (typeof raw.dataDir === 'string' && raw.dataDir.trim()) dataDir = raw.dataDir.trim();
    else warnings.push('dataDir must be a non-empty string; ignoring override');
  }

  return {
    config: {
      enabled,
      autoStart,
      includeAuxiliary,
      ...(baseUrl !== undefined ? { baseUrl } : {}),
      ...(dataDir !== undefined ? { dataDir } : {}),
    },
    warnings,
  };
}
