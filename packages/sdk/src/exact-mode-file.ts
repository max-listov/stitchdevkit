import { open } from 'node:fs/promises';

/**
 * Write a file that exists only with the mode that was asked for, or narrower, and holds its data
 * only with exactly that mode.
 *
 * A mode given at creation is a *request*: the kernel subtracts the process umask from it, so a
 * file declared `0o644` is created `0o600` wherever the umask is `077`, and that difference only
 * shows to a reader running as another user — the case these files exist for. Found by the release
 * gate, which runs as another user with another umask. `chmod` is not masked.
 *
 * Writing first and narrowing with `chmod` after is worse: between the two the file holds its data
 * with the umask's rights (`0o644` under `022`), and a process that opens it then keeps reading
 * after the `chmod`. So the file is created with the mode — never wider than it — its descriptor
 * is given the exact mode, which restores only what the umask took, and the data is written last.
 */
export async function writeFileExactMode(
  file: string,
  data: string | Uint8Array,
  options: { mode: number; flag?: string },
): Promise<void> {
  const handle = await open(file, options.flag ?? 'w', options.mode);
  try {
    await handle.chmod(options.mode);
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
}
