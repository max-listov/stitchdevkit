import { mkdtemp, rm, symlink } from 'node:fs/promises';
import path from 'node:path';

/**
 * The longest socket path DevKit binds or publishes: Darwin's `sun_path` less its NUL. Bun on
 * Linux binds and connects longer paths itself (measured: 116, 140 and 200 bytes), but a path a
 * node publishes may be dialled from either platform, so the portable bound applies to both; a
 * longer path is reached through a short link (`fittingSocketPath`).
 */
export const PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES = 103;

/**
 * What to do about a socket path that does not fit: the socket lives under the node's state root
 * (the profile's `stateRoot`, or the target root of a staged node) and adds a fixed tail of about
 * forty bytes, so the root is what is shortened.
 */
export const SHORTER_STATE_ROOT_HINT =
  'give the node a shorter state root (the profile stateRoot, or the target root of a staged node); the socket path is that root plus about 40 bytes';

/** The refusal for a path that does not fit, or `null` when it does. */
export function unixSocketPathRefusal(file: string, label: string): string | null {
  const bytes = Buffer.byteLength(file);
  return bytes > PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES
    ? `${label}-socket-path-too-long: ${file} is ${bytes} bytes and the portable Unix socket limit is ${PORTABLE_UNIX_SOCKET_PATH_MAX_BYTES} bytes. Give the node a shorter root.`
    : null;
}

/** A name for `bind` or `connect` that reaches `file`, held until `release`. */
type FittingSocketPath = { path: string; release: () => Promise<void> };

/**
 * A path to `file` that fits the platform's `sun_path`.
 *
 * A staged node can exceed `sun_path` on either platform. A short link in a private temporary
 * directory reaches the same socket. A client that checks the socket directory by `lstat` needs
 * that directory as the last component of the alias, so the link points to its parent.
 */
export async function fittingSocketPath(
  file: string,
  label: string,
  options: { temporaryRoot?: string; preserveSocketDirectory?: boolean } = {},
): Promise<FittingSocketPath> {
  if (unixSocketPathRefusal(file, label) === null)
    return { path: file, release: async () => {} };
  const holder = await mkdtemp(
    path.join(
      options.temporaryRoot ?? (process.platform === 'darwin' ? '/private/tmp' : '/tmp'),
      'gs-',
    ),
  );
  /* Never rejects: a holder that cannot be removed is named, and a caller that does not await it loses nothing. */
  const release = () =>
    rm(holder, { recursive: true, force: true }).catch((error: unknown) => {
      console.error(`socket link ${holder} could not be removed`, error);
    });
  try {
    const socketDirectory = path.dirname(file);
    const linkTarget = options.preserveSocketDirectory
      ? path.dirname(socketDirectory)
      : socketDirectory;
    const socketName = path.basename(file);
    const tail = options.preserveSocketDirectory
      ? `${path.basename(socketDirectory)}/${socketName}`
      : socketName;
    const link = path.join(holder, 'd');
    const short = `${link}/${tail}`;
    const refusal = unixSocketPathRefusal(short, label);
    if (refusal) throw new Error(refusal);
    await symlink(linkTarget, link);
    return { path: short, release };
  } catch (error) {
    await release();
    throw error;
  }
}
