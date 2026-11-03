import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Each test process and its child services use an empty, disposable pi directory.
const root = mkdtempSync(join(tmpdir(), 'loom-test-pi-'));
process.env.PI_CODING_AGENT_DIR = root;
process.env.LOOM_PI_SESSION_DIRS = join(root, 'sessions');
process.once('exit', () => rmSync(root, { recursive: true, force: true }));
