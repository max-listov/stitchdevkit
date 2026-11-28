import { chmod, lstat } from 'node:fs/promises';

export async function ensureGateWorkspaceAncestors(
  directories: string[],
  expectedUid = 0,
): Promise<void> {
  for (const directory of directories) {
    const metadata = await lstat(directory);
    if (
      !metadata.isDirectory() ||
      metadata.isSymbolicLink() ||
      metadata.uid !== expectedUid
    ) {
      throw new Error(`Release state directory ownership contract failed: ${directory}`);
    }
    // Bun resolves package scripts by opening every cwd ancestor. Execute-only
    // traversal is insufficient even though POSIX getcwd succeeds. State and log
    // files remain root-owned 0640 and cannot be read by the gate user.
    await chmod(directory, 0o755);
  }
}
