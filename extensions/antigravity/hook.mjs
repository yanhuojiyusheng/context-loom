#!/usr/bin/env node
/**
 * Context Loom fail-open lifecycle hook for Google Antigravity (CLI / App / IDE).
 *
 * Receives Antigravity hook metadata JSON on stdin (`SessionStart`, `PostInvocation`, `Stop`),
 * notifies the locally running Context Loom loopback server to sync the conversation transcript
 * and record its workspace `cwd`, and always returns `{}` with exit code 0.
 */

const DEFAULT_LOOM_URL = 'http://127.0.0.1:18900';
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const HOOK_TIMEOUT_MS = 1200;

export function parseLoopbackOrigin(rawUrl) {
  const candidate = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : DEFAULT_LOOM_URL;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return parsed.origin;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

export async function runHook(rawInput, env = process.env) {
  if (!rawInput) return;
  let input;
  try {
    input = JSON.parse(rawInput);
  } catch {
    return;
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const conversationId =
    typeof input.conversationId === 'string' ? input.conversationId.trim() : '';
  if (!conversationId) return;

  const origin = parseLoopbackOrigin(env.LOOM_URL);
  if (!origin) return;

  const workspacePaths = Array.isArray(input.workspacePaths)
    ? input.workspacePaths.filter((p) => typeof p === 'string' && p.trim())
    : [];
  const cwd =
    typeof input.cwd === 'string' && input.cwd.trim()
      ? input.cwd.trim()
      : (workspacePaths[0] ?? undefined);

  const payload = {
    conversationId,
    ...(cwd ? { cwd } : {}),
    ...(workspacePaths.length > 0 ? { workspacePaths } : {}),
    ...(typeof input.transcriptPath === 'string' && input.transcriptPath.trim()
      ? { transcriptPath: input.transcriptPath.trim() }
      : {}),
    ...(typeof input.modelName === 'string' && input.modelName.trim()
      ? { modelName: input.modelName.trim() }
      : {}),
    ...(typeof input.hookEventName === 'string' && input.hookEventName.trim()
      ? { hookEventName: input.hookEventName.trim() }
      : {}),
  };

  try {
    await fetch(`${origin}/api/agents/antigravity/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch {
    // Strict fail-open: never disrupt Antigravity when Context Loom is offline.
  }
}

async function main() {
  try {
    const raw = await readStdin();
    await runHook(raw);
  } catch {
    // Strict fail-open.
  } finally {
    process.stdout.write('{}\n');
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('hook.mjs')) {
  await main();
}
