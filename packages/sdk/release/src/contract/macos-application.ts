import path from 'node:path';

/** Only the absolute path of a macOS application executable is a candidate for its own job. */
export function applicationBundleOf(executable: string): string | null {
  if (
    !path.posix.isAbsolute(executable) ||
    executable !== path.posix.normalize(executable) ||
    /[\p{Cc}\\]/u.test(executable) ||
    executable.endsWith('/')
  )
    return null;
  const directory = path.posix.dirname(executable);
  if (!directory.endsWith('.app/Contents/MacOS')) return null;
  return path.posix.dirname(path.posix.dirname(directory));
}
