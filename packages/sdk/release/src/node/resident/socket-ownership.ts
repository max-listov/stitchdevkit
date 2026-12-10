import { randomUUID } from 'node:crypto';
import { lchown, link, lstat, unlink } from 'node:fs/promises';
import type { Server } from 'node:net';
import path from 'node:path';
import { isMissing } from '../../../../src/fs-presence.ts';
import { lstatOrNull } from '../../../../src/index.ts';
import { fittingSocketPath } from '../../system/unix-socket-path.ts';

type SocketIdentity = { dev: number; ino: number };

/** The resident's sockets admit the node's socket group, and nobody else, from the moment they exist. */
const RESIDENT_SOCKET_MODE = 0o660;

/**
 * Listen on `socketPath` so the socket exists only with `mode`. `bind(2)` takes a socket's rights
 * from the umask and accepts no mode, so the umask is narrowed to exactly `mode` for the one
 * synchronous `listen` — Bun binds a `node:net` listener before `listen` returns — and restored at
 * once; the path must then be a socket with exactly that mode, or the listen is refused. StitchKit's
 * `bindUnixSocket` does the same since 0.123.4; DevKit builds against the oldest StitchKit its tool
 * graph qualifies (0.111), which has none, so the narrowing is here until that floor passes 0.123.4.
 */
async function listenWithMode(server: Server, socketPath: string, mode: number) {
  let listening: Promise<void>;
  const umask = process.umask(~mode & 0o777);
  try {
    listening = new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } finally {
    process.umask(umask);
  }
  await listening;
  const born = await lstat(socketPath);
  if (!born.isSocket() || (born.mode & 0o777) !== mode)
    throw new Error(
      `resident-socket-mode-unproven: ${socketPath} is ${born.isSocket() ? `a socket with mode ${(born.mode & 0o777).toString(8)}` : 'not a socket'}, not ${mode.toString(8)}`,
    );
}

/** A path may be rebound by another generation before this one finishes closing. */
export function createResidentSocketOwnership() {
  const owned = new Map<string, SocketIdentity>();
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    async bind(server: Server, file: string, options?: { gid?: number }) {
      // Server.close unlinks its bind path unconditionally. Bind a private name so
      // closing an old generation can never unlink a successor's public endpoint.
      const privatePath = path.join(path.dirname(file), `.r${randomUUID().slice(0, 8)}`);
      /*
       * The private name is bound through a short link where it is longer than `sun_path`; the
       * link lives as long as the server, whose close unlinks the name it bound.
       */
      const bound = await fittingSocketPath(privatePath, 'resident');
      if (bound.path !== privatePath)
        server.once('close', () => {
          void bound.release().then(() =>
            /* tolerates: a name the close already unlinked through the link. */
            unlink(privatePath).catch((error: unknown) => {
              if (!isMissing(error))
                console.error(
                  `resident socket ${privatePath} could not be removed`,
                  error,
                );
            }),
          );
        });
      /*
       * The socket is born with its mode, never with the umask's and narrowed after; the public
       * name is a link to it, so it exists only with that mode too.
       */
      try {
        await listenWithMode(server, bound.path, RESIDENT_SOCKET_MODE);
      } catch (error) {
        if (server.listening)
          await new Promise<void>((resolve) => server.close(() => resolve()));
        else await bound.release();
        throw error;
      }
      try {
        if (options?.gid !== undefined && process.getuid?.() === 0) {
          await lchown(privatePath, -1, options.gid);
        }
        await link(privatePath, file);
        const stat = await lstat(privatePath);
        owned.set(file, { dev: stat.dev, ino: stat.ino });
      } catch (error) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw error;
      }
    },
    async remember(file: string) {
      const stat = await lstat(file);
      if (!stat.isSocket()) throw new Error('resident-path-is-not-socket');
      owned.set(file, { dev: stat.dev, ino: stat.ino });
    },
    async remove(file: string) {
      const identity = owned.get(file);
      if (!identity) return;
      owned.delete(file);
      /* A socket that cannot be inspected is left in place and named, not read as already gone. */
      const stat = await lstatOrNull(file).catch((cause: unknown) => {
        console.error(
          `resident socket ${file} could not be inspected for removal`,
          cause,
        );
        return null;
      });
      if (stat?.isSocket() && stat.dev === identity.dev && stat.ino === identity.ino) {
        await unlink(file).catch((error: unknown) => {
          if (!isMissing(error)) throw error;
        });
      }
    },
    watch(intervalMs = 1_000): Promise<string> {
      return new Promise((resolve) => {
        let checking = false;
        timer = setInterval(async () => {
          if (checking) return;
          checking = true;
          try {
            for (const [file, identity] of owned) {
              // tolerates: a socket that cannot be inspected; it reads as lost, which ends the watch (the fail-closed answer).
              const stat = await lstat(file).catch(() => null);
              if (
                !stat?.isSocket() ||
                stat.dev !== identity.dev ||
                stat.ino !== identity.ino
              ) {
                if (timer) clearInterval(timer);
                resolve('resident-required-socket-lost');
                return;
              }
            }
          } finally {
            checking = false;
          }
        }, intervalMs);
        timer.unref();
      });
    },
    stop() {
      if (timer) clearInterval(timer);
    },
  };
}
