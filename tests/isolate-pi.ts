import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Each test process and its child services use empty, disposable local agent directories.
const root = mkdtempSync(join(tmpdir(), 'loom-test-pi-'));
process.env.PI_CODING_AGENT_DIR = root;
process.env.LOOM_PI_SESSION_DIRS = join(root, 'sessions');
process.env.DSH_HOME = join(root, 'dsh');
process.env.LOOM_DSH_SESSION_DIRS = '';
process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
process.env.LOOM_CLAUDE_SESSION_DIRS = '';
process.env.CODEX_HOME = join(root, 'codex');
process.env.LOOM_CODEX_SESSION_DIRS = '';
process.env.HERMES_HOME = join(root, 'hermes');
process.env.LOOM_HERMES_SESSION_DIRS = '';
process.env.XDG_DATA_HOME = join(root, 'xdg-data');
process.env.XDG_CONFIG_HOME = join(root, 'xdg-config');
process.env.OPENCODE_CONFIG_DIR = join(root, 'opencode-config');
process.env.OPENCODE_DB = '';
process.env.LOOM_OPENCODE_SESSION_DIRS = '';
process.env.OPENCLAW_STATE_DIR = join(root, 'openclaw');
process.env.LOOM_OPENCLAW_SESSION_DIRS = '';
process.env.ANTIGRAVITY_BRAIN_DIR = join(root, 'antigravity-brain');
process.env.ANTIGRAVITY_CONFIG_DIR = join(root, 'antigravity-config');
process.env.LOOM_ANTIGRAVITY_SESSION_DIRS = '';
process.once('exit', () => rmSync(root, { recursive: true, force: true }));
