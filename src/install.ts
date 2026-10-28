import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MARKER = '// Managed by Context Loom';

// Mirrors pi's getAgentDir(): PI_CODING_AGENT_DIR (tilde-expanded) or ~/.pi/agent.
function getPiAgentDir(): string {
  const fromEnv = process.env.PI_CODING_AGENT_DIR;
  if (fromEnv) return resolve(fromEnv.replace(/^~(?=$|[\\/])/, homedir()));
  return join(homedir(), '.pi', 'agent');
}

export async function installPi(extensionFile: string, agentDir?: string): Promise<string> {
  const extensionPath = resolve(extensionFile);
  if (!existsSync(extensionPath) || !statSync(extensionPath).isFile())
    throw new Error(`Extension file not found: ${extensionPath}`);

  const target = join(
    agentDir ? resolve(agentDir) : getPiAgentDir(),
    'extensions',
    'context-loom.ts',
  );
  const content = `${MARKER}\nexport { default } from ${JSON.stringify(pathToFileURL(extensionPath).href)};\n`;

  mkdirSync(dirname(target), { recursive: true });
  try {
    // Exclusive create: never clobbers a file another process wrote.
    writeFileSync(target, content, { flag: 'wx' });
    return target;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }

  const existing = readFileSync(target, 'utf8');
  if (existing === content) return target;
  if (!existing.startsWith(MARKER))
    throw new Error(`Refusing to overwrite unmanaged file: ${target}`);

  writeFileSync(target, content);
  return target;
}
