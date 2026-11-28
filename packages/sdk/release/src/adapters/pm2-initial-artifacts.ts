import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

export function covered(root: string, artifacts: readonly string[], file: string) {
  return artifacts.some((entry) => {
    const base = path.resolve(root, entry);
    return file === base || file.startsWith(`${base}${path.sep}`);
  });
}

/** A link is recoverable only when its referent is also inside the captured inventory. */
export async function assertInitialArtifacts(root: string, artifacts: readonly string[]) {
  async function inspect(file: string): Promise<void> {
    const resolved = await realpath(file);
    if (!covered(root, artifacts, resolved))
      throw new Error('Predecessor artifact has an uncaptured symlink target');
    const entry = await lstat(file);
    if (entry.isDirectory()) {
      for (const name of await readdir(file)) await inspect(path.join(file, name));
    } else if (!entry.isFile() && !entry.isSymbolicLink()) {
      throw new Error('Predecessor artifact is not a regular file or directory');
    }
  }
  for (const artifact of artifacts) {
    const file = path.resolve(root, artifact);
    if (file === root || !file.startsWith(`${root}${path.sep}`))
      throw new Error('Predecessor artifacts must be bounded paths below their root');
    if ((await lstat(file)).isSymbolicLink())
      throw new Error('Predecessor artifact root must not be a symlink');
    await inspect(file);
  }
}
