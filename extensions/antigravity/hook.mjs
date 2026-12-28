#!/usr/bin/env node
/**
 * Context Loom fail-open lifecycle hook for Google Antigravity (CLI / App / IDE).
 *
 * - `PreInvocation` (`invocationNum === 0`): intercepts `/loom [subcommand]` locally BEFORE
 *   any model call, runs the loopback command helper (`./loom.mjs`), renders the result inline
 *   via `metadata.user_markdown`, and returns `terminationBehavior: "terminate"` so no LLM
 *   turn or tokens are consumed. Non-`/loom` prompts immediately return `{}`.
 * - `SessionStart`, `PostInvocation`, `Stop`: notifies the locally running Context Loom
 *   loopback server to sync the conversation transcript and record its workspace `cwd`, and
 *   always returns `{}` with exit code 0.
 */

import { parseLoopbackOrigin, runLoomCommand } from './loom.mjs';

export { parseLoopbackOrigin };

const HOOK_TIMEOUT_MS = 1200;
const SKILL_MARKER = '<!-- context-loom:slash-command -->';
const SLASH_LOOM_RE = /^\/(?:context-loom:)?loom(?:[ \t]+([^\r\n]*))?$/iu;
const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/iu;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

/**
 * Extract `/loom` subcommand arguments from `lastUserInput` when the user invoked `/loom`
 * directly or via the Antigravity `/loom` skill expansion. Returns `null` for ordinary prompts.
 */
export function extractLoomSlashArgs(rawLastUserInput) {
  if (typeof rawLastUserInput !== 'string') return null;
  let text = rawLastUserInput.trim();
  if (!text) return null;

  const unwrapped = USER_REQUEST_RE.exec(text);
  if (unwrapped && typeof unwrapped[1] === 'string') {
    text = unwrapped[1].trim();
  }

  const direct = SLASH_LOOM_RE.exec(text);
  if (direct) {
    const rest = (direct[1] ?? '').trim();
    return rest ? rest.split(/\s+/u).filter(Boolean) : [];
  }

  // Handle Antigravity skill expansion if the runtime expands `SKILL.md` into `lastUserInput`.
  // Only match when the skill marker appears near the start of the prompt (never arbitrary prose).
  const markerIndex = text.indexOf(SKILL_MARKER);
  if (markerIndex >= 0 && markerIndex <= 200) {
    const lines = text.split(/\r?\n/u).map((l) => l.trim());
    const lastNonEmpty = [...lines].reverse().find((l) => l.length > 0) ?? '';
    const trailingSlash = SLASH_LOOM_RE.exec(lastNonEmpty);
    if (trailingSlash) {
      const rest = (trailingSlash[1] ?? '').trim();
      return rest ? rest.split(/\s+/u).filter(Boolean) : [];
    }
    if (/^(?:status|open|sync|start|stop|restart|help)$/iu.test(lastNonEmpty)) {
      return [lastNonEmpty.toLowerCase()];
    }
    return [];
  }

  return null;
}

function isAntigravityCliSurface(input) {
  const paths = [input.transcriptPath, input.artifactDirectoryPath].filter(
    (value) => typeof value === 'string' && value.trim(),
  );
  return paths.some((p) => /(?:^|[\\/])antigravity-cli(?:[\\/]|$)/iu.test(p));
}

export async function runHook(rawInput, env = process.env) {
  if (!rawInput) return {};
  let input;
  try {
    input = JSON.parse(rawInput);
  } catch {
    return {};
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};

  const hookEventName = typeof input.hookEventName === 'string' ? input.hookEventName.trim() : '';
  const workspacePaths = Array.isArray(input.workspacePaths)
    ? input.workspacePaths.filter((p) => typeof p === 'string' && p.trim())
    : [];
  const cwd =
    typeof input.cwd === 'string' && input.cwd.trim()
      ? input.cwd.trim()
      : (workspacePaths[0] ?? undefined);
  const conversationId =
    typeof input.conversationId === 'string' ? input.conversationId.trim() : '';

  // 1. PreInvocation: intercept `/loom` zero-LLM locally before the model is called.
  if (hookEventName === 'PreInvocation') {
    const invocationNum = typeof input.invocationNum === 'number' ? input.invocationNum : 0;
    if (invocationNum !== 0) return {};

    const slashArgs = extractLoomSlashArgs(input.lastUserInput);
    if (slashArgs === null) return {};

    const argv = [...slashArgs];
    if (conversationId) argv.push('--conversation', conversationId);
    if (cwd) argv.push('--cwd', cwd);

    // Antigravity Desktop App 2.0 / IDE render `systemMessage.metadata.user_markdown` inline,
    // whereas `agy` CLI TUI hides `systemMessage` steps and only prints `errorMessage.userMessage`
    // when terminating a `PreInvocation` hook before the model runs.
    const cliSurface = isAntigravityCliSurface(input);
    const result = await runLoomCommand(argv, env, { plain: cliSurface });
    if (cliSurface) {
      return {
        injectSteps: [
          {
            errorMessage: {
              userMessage: result.output,
            },
          },
        ],
        terminationBehavior: 'terminate',
      };
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: '',
            metadata: {
              user_markdown: result.output,
            },
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  // 2. SessionStart / PostInvocation / Stop: notify local Context Loom for transcript sync.
  if (!conversationId) return {};

  const origin = parseLoopbackOrigin(env.LOOM_URL);
  if (!origin) return {};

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
    ...(hookEventName ? { hookEventName } : {}),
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

  return {};
}

async function main() {
  let response = {};
  try {
    const raw = await readStdin();
    const out = await runHook(raw);
    if (out && typeof out === 'object') response = out;
  } catch {
    // Strict fail-open.
    response = {};
  } finally {
    process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('hook.mjs')) {
  await main();
}
