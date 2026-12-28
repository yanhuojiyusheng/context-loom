#!/usr/bin/env node
/**
 * Context Loom `/loom` slash-command runner for Google Antigravity.
 *
 * Strictly loopback-only (`http://127.0.0.1:<port>` or `http://localhost:<port>`),
 * zero third-party dependencies, and fail-open when Context Loom is offline.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_LOOM_URL = 'http://127.0.0.1:18900';
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const REQUEST_TIMEOUT_MS = 3000;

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

export function buildSessionUrl(origin, conversationId) {
  if (!conversationId) return origin;
  return `${origin}/?session=${encodeURIComponent(conversationId)}`;
}

export function parseArgs(argv) {
  let subcommand = 'status';
  let conversationId = '';
  let cwd = '';
  let noBrowser = false;
  let explicitSubcommand = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--conversation' || arg === '-c') {
      conversationId = (argv[i + 1] ?? '').trim();
      i += 1;
    } else if (arg === '--cwd') {
      cwd = (argv[i + 1] ?? '').trim();
      i += 1;
    } else if (arg === '--no-browser') {
      noBrowser = true;
    } else if (arg === '--help' || arg === '-h') {
      subcommand = 'help';
      explicitSubcommand = true;
    } else if (!arg.startsWith('-') && !explicitSubcommand) {
      subcommand = arg.trim().toLowerCase() || 'status';
      explicitSubcommand = true;
    }
  }

  return { subcommand, conversationId, cwd, noBrowser };
}

function findTranscriptPath(conversationId, env = process.env) {
  if (!conversationId) return undefined;
  const home = env.HOME || env.USERPROFILE || homedir();
  const roots = [
    env.ANTIGRAVITY_BRAIN_DIR?.trim(),
    join(home, '.gemini', 'antigravity-cli', 'brain'),
    join(home, '.gemini', 'antigravity', 'brain'),
    join(home, '.gemini', 'antigravity-ide', 'brain'),
  ].filter(Boolean);

  for (const root of roots) {
    const full = join(root, conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
    if (existsSync(full)) return full;
    const compact = join(root, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(compact)) return compact;
  }
  return undefined;
}

function describeFetchError(error) {
  const code = error?.cause?.code ?? error?.code ?? '';
  if (code === 'EPERM' || code === 'EACCES') {
    return { kind: 'sandbox', code };
  }
  if (code === 'ECONNREFUSED') {
    return { kind: 'offline', code };
  }
  return {
    kind: 'error',
    code: String(code || (error instanceof Error ? error.message : error)),
  };
}

async function probeStatus(origin) {
  try {
    const res = await fetch(`${origin}/api/status`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
    });
    if (!res.ok) {
      return { ok: false, kind: 'http', status: res.status };
    }
    const body = await res.json().catch(() => ({}));
    return { ok: true, body };
  } catch (error) {
    return { ok: false, ...describeFetchError(error) };
  }
}

async function triggerAntigravitySync(origin, conversationId, cwd, env = process.env) {
  if (conversationId) {
    const transcriptPath = findTranscriptPath(conversationId, env);
    const payload = {
      conversationId,
      ...(cwd ? { cwd, workspacePaths: [cwd] } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
      hookEventName: 'SlashCommand',
    };
    await fetch(`${origin}/api/agents/antigravity/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
    }).catch(() => undefined);
  }
  const res = await fetch(`${origin}/api/sync`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'antigravity', force: true }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: 'error',
  }).catch(() => null);
  if (!res?.ok) return null;
  return res.json().catch(() => null);
}

function tryOpenBrowser(url, platform = process.platform) {
  let command;
  let args;
  if (platform === 'darwin') {
    command = 'open';
    args = [url];
  } else if (platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function runLoomCli(action) {
  const result = spawnSync('loom', [action], {
    encoding: 'utf8',
    timeout: 12_000,
  });
  if (result.error) {
    return {
      ok: false,
      output:
        `Could not invoke \`loom ${action}\` (${result.error.message}). ` +
        'Install globally with `npm i -g context-loom` or run `npx context-loom` in a terminal.',
    };
  }
  const combined = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  return {
    ok: result.status === 0,
    output:
      combined ||
      (result.status === 0
        ? `\`loom ${action}\` succeeded.`
        : `\`loom ${action}\` exited with code ${result.status}.`),
  };
}

function formatHelp(plain = false) {
  if (plain) {
    return [
      'Context Loom (/loom) for Google Antigravity:',
      '  /loom [status]  Show service status, sync current session & print dashboard URL',
      '  /loom open      Sync current session and open it in your browser',
      '  /loom sync      Trigger an immediate Antigravity transcript sync',
      '  /loom start     Start the local Context Loom background service',
      '  /loom stop      Stop the local Context Loom background service',
      '  /loom restart   Restart the local Context Loom background service',
      '  /loom help      Show this help message',
    ].join('\n');
  }
  return [
    '**Context Loom (`/loom`) for Google Antigravity**',
    '',
    '- `/loom` or `/loom status` — Show service status, sync current session & print dashboard URL',
    '- `/loom open` — Sync current session and open it in your browser',
    '- `/loom sync` — Trigger an immediate Antigravity transcript sync',
    '- `/loom start` — Start the local Context Loom background service',
    '- `/loom stop` — Stop the local Context Loom background service',
    '- `/loom restart` — Restart the local Context Loom background service',
    '- `/loom help` — Show this help message',
  ].join('\n');
}

export async function runLoomCommand(argv, env = process.env, options = {}) {
  const plain = Boolean(options.plain);
  const { subcommand, conversationId, cwd, noBrowser } = parseArgs(argv);

  if (subcommand === 'help') {
    return { exitCode: 0, output: formatHelp(plain) };
  }

  if (subcommand === 'start' || subcommand === 'stop' || subcommand === 'restart') {
    const outcome = runLoomCli(subcommand);
    return { exitCode: outcome.ok ? 0 : 1, output: outcome.output };
  }

  const origin = parseLoopbackOrigin(env.LOOM_URL);
  if (!origin) {
    return {
      exitCode: 1,
      output: plain
        ? 'Refused non-loopback LOOM_URL. Context Loom for Antigravity only connects to http://127.0.0.1:<port> or http://localhost:<port>.'
        : 'Refused non-loopback `LOOM_URL`. Context Loom for Antigravity only connects to `http://127.0.0.1:<port>` or `http://localhost:<port>`.',
    };
  }

  const sessionUrl = buildSessionUrl(origin, conversationId);

  if (subcommand !== 'status' && subcommand !== 'open' && subcommand !== 'sync') {
    return {
      exitCode: 1,
      output: plain
        ? `Unknown subcommand "${subcommand}".\n\n${formatHelp(true)}`
        : `Unknown subcommand \`${subcommand}\`.\n\n${formatHelp(false)}`,
    };
  }

  const status = await probeStatus(origin);
  if (!status.ok) {
    if (status.kind === 'sandbox') {
      return {
        exitCode: 0,
        output: [
          `Loopback probe to ${origin} was blocked by the sandbox (${status.code}).`,
          `Dashboard URL: ${sessionUrl}`,
          'Open the URL above directly in your browser.',
        ].join('\n'),
      };
    }
    return {
      exitCode: 0,
      output: [
        `Context Loom is not running at ${origin}.`,
        'Run /loom start (or "loom" / "npx context-loom" in a terminal) to start it.',
        `Expected dashboard URL: ${sessionUrl}`,
      ].join('\n'),
    };
  }

  await triggerAntigravitySync(origin, conversationId, cwd, env);
  const version =
    typeof status.body?.version === 'string' && status.body.version
      ? ` v${status.body.version}`
      : '';
  const dataDir =
    typeof status.body?.dataDir === 'string' && status.body.dataDir
      ? plain
        ? `\nData dir: ${status.body.dataDir}`
        : `\nData dir: \`${status.body.dataDir}\``
      : '';
  const link = plain ? sessionUrl : `[${sessionUrl}](${sessionUrl})`;
  const originLabel = plain ? origin : `\`${origin}\``;

  if (subcommand === 'sync') {
    return {
      exitCode: 0,
      output: [
        `Synced Antigravity transcripts to Context Loom${version} (${originLabel}).`,
        `Session URL: ${link}`,
      ].join('\n'),
    };
  }

  if (subcommand === 'open') {
    const opened = !noBrowser && !env.CI && !env.SSH_CONNECTION && tryOpenBrowser(sessionUrl);
    return {
      exitCode: 0,
      output: [
        `Context Loom${version} is running at ${originLabel}.`,
        opened ? `Opened session in browser: ${link}` : `Open in browser: ${link}`,
      ].join('\n'),
    };
  }

  return {
    exitCode: 0,
    output: [
      `Context Loom${version} is running at ${originLabel}.${dataDir}`,
      `Dashboard URL: ${link}`,
      'Mode: read-only transcript sync + lifecycle hooks (no proxy interception).',
    ].join('\n'),
  };
}

const isDirectRun =
  import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('loom.mjs');

if (isDirectRun) {
  const result = await runLoomCommand(process.argv.slice(2));
  const stream = result.exitCode === 0 ? process.stdout : process.stderr;
  stream.write(`${result.output}\n`);
  process.exitCode = result.exitCode;
}
