import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Each test process and its child services use empty, disposable pi and dsh directories.
const root = mkdtempSync(join(tmpdir(), 'loom-test-pi-'));
process.env.PI_CODING_AGENT_DIR = root;
process.env.LOOM_PI_SESSION_DIRS = join(root, 'sessions');
process.env.DSH_HOME = join(root, 'dsh');
process.env.LOOM_DSH_SESSION_DIRS = '';
process.once('exit', () => rmSync(root, { recursive: true, force: true }));
