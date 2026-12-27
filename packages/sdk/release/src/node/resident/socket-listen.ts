import { chmod, chown, lstat, stat, unlink } from 'node:fs/promises';
import { createConnection, type Server } from 'node:net';
import path from 'node:path';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { isMissing, orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { fittingSocketPath } from '../../system/unix-socket-path.ts';
import type { createResidentSocketOwnership } from './socket-ownership.ts';

/** Refuse a live generation; only a stale socket may be replaced. */
export async function listenResidentSocket(input: {
  server: Server;
  file: string;
  label: string;
  ownership: ReturnType<typeof createResidentSocketOwnership>;
  sealedParent?: boolean;
  socketGid?: number;
  parentGid?: number;
  parentMode?: number;
  enforceParentMode?: boolean;
}) {
  if (input.sealedParent) {
    const parent = await lstat(path.dirname(input.file));
    if (
      !parent.isDirectory() ||
      parent.isSymbolicLink() ||
      parent.uid !== 0 ||
      parent.mode & 0o222
    )
      throw new Error(`${input.label}-socket-parent-untrusted`);
  } else {
    const parentDir = path.dirname(input.file);
    const parentMode = input.parentMode ?? 0o750;
    await mkdirExactMode(parentDir, { mode: parentMode, recursive: true });
    if (input.enforceParentMode || input.parentGid !== undefined) {
      await chmod(parentDir, parentMode);
    }
    if (input.parentGid !== undefined && process.getuid?.() === 0) {
      await chown(parentDir, -1, input.parentGid);
    }
  }
  const stale = await orNullWhenAbsent(() => stat(input.file));
  if (stale) {
    if (!stale.isSocket()) throw new Error(`${input.label}-socket-path-not-socket`);
    /*
     * Asked through the same short link a bind uses: a path longer than Darwin's `sun_path` makes a
     * plain connect fail with EINVAL, which read as "stale" and replaced a live generation. Only an
     * answer that nobody listens (refused, gone, silent) lets the socket be replaced.
     */
    const reach = await fittingSocketPath(input.file, input.label);
    const serving = await new Promise<boolean | Error>((resolve) => {
      const probe = createConnection(reach.path);
      let settled = false;
      const finish = (value: boolean | Error) => {
        if (settled) return;
        settled = true;
        probe.destroy();
        resolve(value);
      };
      probe.setTimeout(100);
      probe.once('connect', () => finish(true));
      probe.once('timeout', () => finish(false));
      probe.on('error', (error: NodeJS.ErrnoException) =>
        finish(
          error.code === 'ECONNREFUSED' || isMissing(error)
            ? false
            : new Error(
                `${input.label}-socket-liveness-unknown: ${error.code ?? error.message}`,
              ),
        ),
      );
    }).finally(() => reach.release());
    if (serving instanceof Error) throw serving;
    if (serving) throw new Error(`${input.label}-service-already-running`);
    await unlink(input.file);
  }
  await input.ownership.bind(
    input.server,
    input.file,
    input.socketGid !== undefined ? { gid: input.socketGid } : undefined,
  );
}
