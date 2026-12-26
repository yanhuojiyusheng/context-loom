import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MARKER = '// Managed by Context Loom';
const safeOpenFlags = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function isManaged(content: string): boolean {
  return content.split(/\r?\n/, 1)[0] === MARKER;
}

function sameFile(before: BigIntStats, after: BigIntStats | undefined): boolean {
  return (
    after?.isFile() === true &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

// Mirrors pi's getAgentDir(): PI_CODING_AGENT_DIR (tilde-expanded) or ~/.pi/agent.
export function getPiAgentDir(): string {
  const fromEnv = process.env.PI_CODING_AGENT_DIR;
  if (fromEnv) return resolve(fromEnv.replace(/^~(?=$|[\\/])/, homedir()));
  return join(homedir(), '.pi', 'agent');
}

export async function uninstallPi(agentDir?: string): Promise<boolean> {
  const target = join(
    agentDir ? resolve(agentDir) : getPiAgentDir(),
    'extensions',
    'context-loom.ts',
  );
  const original = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!original) return false;
  const refuse = () => new Error(`Refusing to remove unmanaged file: ${target}`);
  if (!original.isFile()) throw refuse();
  let reader: number;
  try {
    reader = openSync(target, constants.O_RDONLY | safeOpenFlags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    if (!sameFile(original, fstatSync(reader, { bigint: true }))) throw refuse();
    const content = readFileSync(reader, 'utf8');
    if (
      !isManaged(content) ||
      !sameFile(original, lstatSync(target, { bigint: true, throwIfNoEntry: false }))
    )
      throw refuse();
    unlinkSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  } finally {
    closeSync(reader);
  }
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

  const refuse = () => new Error(`Refusing to overwrite unmanaged or replaced file: ${target}`);
  const original = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!original?.isFile()) throw refuse();

  const reader = openSync(target, constants.O_RDONLY | safeOpenFlags);
  try {
    if (!sameFile(original, fstatSync(reader, { bigint: true }))) throw refuse();
    const existing = readFileSync(reader, 'utf8');
    if (
      !isManaged(existing) ||
      !sameFile(original, lstatSync(target, { bigint: true, throwIfNoEntry: false }))
    )
      throw refuse();
    if (existing === content) return target;

    // Open without truncation so a replacement can be rejected before its bytes are touched.
    const writer = openSync(target, constants.O_WRONLY | safeOpenFlags);
    try {
      if (
        !sameFile(original, fstatSync(writer, { bigint: true })) ||
        !sameFile(original, lstatSync(target, { bigint: true, throwIfNoEntry: false }))
      )
        throw refuse();
      writeFileSync(writer, content);
      ftruncateSync(writer, Buffer.byteLength(content));
    } finally {
      closeSync(writer);
    }
    return target;
  } finally {
    closeSync(reader);
  }
}
