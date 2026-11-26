import { tmpdir } from 'node:os';
import { posix, win32 } from 'node:path';

const unixTemporaryRoots = ['/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp'];

function withinRoot(path: string, root: string, paths: typeof posix): boolean {
  const relative = paths.relative(root, path);
  return relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative);
}

export function isTemporaryWorkspace(
  cwd: unknown,
  platform = process.platform,
  systemRoot = tmpdir(),
  configuredRoot = process.env.LOOM_PI_TEMP_DIR,
): boolean {
  if (typeof cwd !== 'string' || cwd.includes('\0')) return false;
  if (posix.isAbsolute(cwd) && unixTemporaryRoots.some((root) => withinRoot(cwd, root, posix)))
    return true;

  const paths = platform === 'win32' ? win32 : posix;
  // A Windows path rooted on the current drive has no portable drive identity.
  const absolute = (path: string) =>
    paths.isAbsolute(path) &&
    (platform !== 'win32' || /^[a-z]:[\\/]|^[\\/]{2}[^\\/]+[\\/][^\\/]+/i.test(path));
  return (
    absolute(cwd) &&
    [systemRoot, configuredRoot].some(
      (root) => root && !root.includes('\0') && absolute(root) && withinRoot(cwd, root, paths),
    )
  );
}
