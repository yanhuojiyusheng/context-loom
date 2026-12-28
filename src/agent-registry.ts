export const KNOWN_AGENT_IDS = [
  'pi',
  'dsh',
  'hermes',
  'claude-code',
  'codex',
  'opencode',
  'openclaw',
  'antigravity',
  'gemini-cli',
] as const;

export type KnownAgentId = (typeof KNOWN_AGENT_IDS)[number];

export type AgentIntegrationMode = 'plugin' | 'config-and-wrap' | 'wrap-only';

export interface AgentWrapEnvSpec {
  /** Primary upstream base URL environment variable (e.g. ANTHROPIC_BASE_URL). */
  readonly envVar: string;
  /** Additional fallback env vars checked when detecting a user's existing custom upstream. */
  readonly aliasEnvVars?: readonly string[];
  /** Default upstream base URL used when the user has not set one. */
  readonly defaultUpstream: string;
}

export interface AgentDescriptor {
  readonly id: KnownAgentId;
  readonly displayName: string;
  readonly shortLabel: string;
  readonly integrationMode: AgentIntegrationMode;
  readonly cliNames: readonly string[];
  readonly historySyncSupported: boolean;
  readonly trashArchiveSupported: boolean;
  readonly configToggleSupported: boolean;
  readonly wrapSupported: boolean;
  readonly syncRootsEnvVar?: string;
  readonly wrapEnv?: readonly AgentWrapEnvSpec[];
}

export const AGENT_DESCRIPTORS: readonly AgentDescriptor[] = [
  {
    id: 'pi',
    displayName: 'Pi',
    shortLabel: 'Pi',
    integrationMode: 'plugin',
    cliNames: ['pi'],
    historySyncSupported: true,
    trashArchiveSupported: true,
    configToggleSupported: true,
    wrapSupported: false,
    syncRootsEnvVar: 'LOOM_PI_SESSION_DIRS',
  },
  {
    id: 'dsh',
    displayName: 'DeepSeek Harness (DSH)',
    shortLabel: 'DSH',
    integrationMode: 'plugin',
    cliNames: ['dsh'],
    historySyncSupported: true,
    trashArchiveSupported: true,
    configToggleSupported: true,
    wrapSupported: false,
    syncRootsEnvVar: 'LOOM_DSH_SESSION_DIRS',
  },
  {
    id: 'hermes',
    displayName: 'Hermes Agent',
    shortLabel: 'Hermes',
    integrationMode: 'plugin',
    cliNames: ['hermes'],
    historySyncSupported: true,
    trashArchiveSupported: true,
    configToggleSupported: true,
    wrapSupported: true,
    syncRootsEnvVar: 'LOOM_HERMES_SESSION_DIRS',
    wrapEnv: [
      {
        envVar: 'OPENAI_BASE_URL',
        defaultUpstream: 'https://api.openai.com/v1',
      },
      {
        envVar: 'ANTHROPIC_BASE_URL',
        defaultUpstream: 'https://api.anthropic.com',
      },
    ],
  },
  {
    id: 'claude-code',
    displayName: 'Claude Code',
    shortLabel: 'Claude',
    integrationMode: 'config-and-wrap',
    cliNames: ['claude', 'claude-code'],
    historySyncSupported: false,
    trashArchiveSupported: false,
    configToggleSupported: false,
    wrapSupported: true,
    syncRootsEnvVar: 'LOOM_CLAUDE_SESSION_DIRS',
    wrapEnv: [
      {
        envVar: 'ANTHROPIC_BASE_URL',
        defaultUpstream: 'https://api.anthropic.com',
      },
    ],
  },
  {
    id: 'codex',
    displayName: 'Codex CLI',
    shortLabel: 'Codex',
    integrationMode: 'config-and-wrap',
    cliNames: ['codex'],
    historySyncSupported: true,
    trashArchiveSupported: true,
    configToggleSupported: true,
    wrapSupported: true,
    syncRootsEnvVar: 'LOOM_CODEX_SESSION_DIRS',
    wrapEnv: [
      {
        envVar: 'OPENAI_BASE_URL',
        defaultUpstream: 'https://api.openai.com/v1',
      },
    ],
  },
  {
    id: 'opencode',
    displayName: 'OpenCode',
    shortLabel: 'OpenCode',
    integrationMode: 'plugin',
    cliNames: ['opencode'],
    historySyncSupported: true,
    trashArchiveSupported: true,
    configToggleSupported: true,
    wrapSupported: true,
    syncRootsEnvVar: 'LOOM_OPENCODE_SESSION_DIRS',
    wrapEnv: [
      {
        envVar: 'OPENAI_BASE_URL',
        defaultUpstream: 'https://api.openai.com/v1',
      },
      {
        envVar: 'ANTHROPIC_BASE_URL',
        defaultUpstream: 'https://api.anthropic.com',
      },
    ],
  },
  {
    id: 'openclaw',
    displayName: 'OpenClaw',
    shortLabel: 'OpenClaw',
    integrationMode: 'plugin',
    cliNames: ['openclaw'],
    historySyncSupported: true,
    trashArchiveSupported: true,
    configToggleSupported: true,
    wrapSupported: false,
    syncRootsEnvVar: 'LOOM_OPENCLAW_SESSION_DIRS',
  },
  {
    id: 'antigravity',
    displayName: 'Antigravity',
    shortLabel: 'Antigravity',
    integrationMode: 'plugin',
    cliNames: ['agy', 'antigravity'],
    historySyncSupported: true,
    trashArchiveSupported: false,
    configToggleSupported: true,
    wrapSupported: false,
    syncRootsEnvVar: 'LOOM_ANTIGRAVITY_SESSION_DIRS',
  },
  {
    id: 'gemini-cli',
    displayName: 'Gemini CLI',
    shortLabel: 'Gemini',
    integrationMode: 'wrap-only',
    cliNames: ['gemini', 'gemini-cli'],
    historySyncSupported: false,
    trashArchiveSupported: false,
    configToggleSupported: false,
    wrapSupported: true,
    wrapEnv: [
      {
        envVar: 'GOOGLE_GEMINI_BASE_URL',
        defaultUpstream: 'https://generativelanguage.googleapis.com',
      },
    ],
  },
] as const;

const DESCRIPTOR_BY_ID = new Map<KnownAgentId, AgentDescriptor>(
  AGENT_DESCRIPTORS.map((descriptor) => [descriptor.id, descriptor]),
);

const ALIAS_TO_ID = new Map<string, KnownAgentId>();
for (const descriptor of AGENT_DESCRIPTORS) {
  ALIAS_TO_ID.set(descriptor.id, descriptor.id);
  for (const alias of descriptor.cliNames) {
    ALIAS_TO_ID.set(alias.toLowerCase(), descriptor.id);
  }
}

export function isKnownAgentId(value: unknown): value is KnownAgentId {
  return typeof value === 'string' && DESCRIPTOR_BY_ID.has(value as KnownAgentId);
}

export function parseAgentId(
  value: unknown,
  options?: { allowAliases?: boolean },
): KnownAgentId | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (DESCRIPTOR_BY_ID.has(normalized as KnownAgentId)) return normalized as KnownAgentId;
  if (options?.allowAliases) return ALIAS_TO_ID.get(normalized);
  return undefined;
}

export function getAgentDescriptor(id: KnownAgentId): AgentDescriptor {
  const descriptor = DESCRIPTOR_BY_ID.get(id);
  if (!descriptor) throw new Error(`Unknown agent descriptor: ${id}`);
  return descriptor;
}

export function resolveWrapAgentForCommand(command: string): AgentDescriptor | undefined {
  const trimmed = command.trim();
  if (!trimmed) return undefined;
  const leaf = trimmed.split(/[\\/]/u).pop() ?? trimmed;
  const base = leaf.replace(/\.(?:exe|cmd|bat|ps1|sh)$/iu, '').toLowerCase();
  const id = ALIAS_TO_ID.get(base);
  if (!id) return undefined;
  const descriptor = DESCRIPTOR_BY_ID.get(id);
  return descriptor?.wrapSupported ? descriptor : undefined;
}

function validateUpstreamBaseUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl.trim());
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`Invalid upstream base URL: ${rawUrl}`);
  }
  return parsed;
}

/**
 * If `rawUrl` already points at a Context Loom `/proxy/...` route, extract the inner decoded
 * upstream base URL so repeated wrapping or config toggles stay idempotent and never create loops.
 */
export function unwrapProxyUrl(
  rawUrl: string,
): { agentId?: KnownAgentId; upstream: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (!parsed.pathname.startsWith('/proxy/')) return null;
  let rest = parsed.pathname.slice('/proxy/'.length);
  let agentId: KnownAgentId | undefined;
  if (rest.startsWith('@')) {
    const slash = rest.indexOf('/');
    if (slash < 0) return null;
    agentId = parseAgentId(rest.slice(1, slash));
    if (!agentId) return null;
    rest = rest.slice(slash + 1);
  }
  if (!rest) return null;
  const slash = rest.indexOf('/');
  const encodedBase = slash >= 0 ? rest.slice(0, slash) : rest;
  const subpath = slash >= 0 ? rest.slice(slash) : '';
  let decodedBase: string;
  try {
    decodedBase = decodeURIComponent(encodedBase);
    const inner = validateUpstreamBaseUrl(decodedBase);
    const joined = `${inner.origin}${inner.pathname.replace(/\/$/, '')}${subpath}`;
    const validated = validateUpstreamBaseUrl(joined);
    return {
      ...(agentId ? { agentId } : {}),
      upstream: `${validated.origin}${validated.pathname}`.replace(/\/$/, ''),
    };
  } catch {
    return null;
  }
}

/**
 * Build a Context Loom tagged proxy base URL:
 *   `<loomOrigin>/proxy/@<agentId>/<encodeURIComponent(upstreamBaseUrl)>`
 */
export function buildTaggedProxyUrl(
  loomOrigin: string,
  agentId: KnownAgentId,
  upstreamBaseUrl: string,
): string {
  const originUrl = new URL(loomOrigin.trim());
  if (!['http:', 'https:'].includes(originUrl.protocol)) {
    throw new Error(`Invalid Loom origin URL: ${loomOrigin}`);
  }
  const unwrapped = unwrapProxyUrl(upstreamBaseUrl)?.upstream ?? upstreamBaseUrl;
  const validatedUpstream = validateUpstreamBaseUrl(unwrapped);
  const cleanPath = validatedUpstream.pathname.replace(/\/$/, '');
  // Preserve Codex's `/backend-api/codex` suffix as an unencoded trailing subpath so Codex's
  // `supports_codex_backend_routes()` continues to recognize ChatGPT OAuth backend routing.
  if (agentId === 'codex' && cleanPath.endsWith('/backend-api/codex')) {
    const prefixPath = cleanPath.slice(0, -'/backend-api/codex'.length);
    const encodedBase = encodeURIComponent(`${validatedUpstream.origin}${prefixPath}`);
    return `${originUrl.origin}/proxy/@${agentId}/${encodedBase}/backend-api/codex`;
  }
  const cleanUpstream = `${validatedUpstream.origin}${cleanPath}`;
  return `${originUrl.origin}/proxy/@${agentId}/${encodeURIComponent(cleanUpstream)}`;
}
