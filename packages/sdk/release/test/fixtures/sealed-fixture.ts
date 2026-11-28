import { chmod, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

/** Restore removable directories inside an owned fixture without following links. */
export async function restoreSealedFixtureDirectories(root: string): Promise<void> {
  const metadata = await lstat(root);
  if (!metadata.isDirectory()) return;
  await chmod(root, metadata.mode | 0o700);
  for (const name of await readdir(root))
    await restoreSealedFixtureDirectories(path.join(root, name));
}
