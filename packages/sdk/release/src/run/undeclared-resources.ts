import type { UndeclaredResource } from '../../../src/run-times.ts';
import { resolveResourceLockPath } from './run-needs.ts';
import { type FileUseLook, systemFileUse } from './shared-file-use.ts';

/*
 * A run that uses a shared resource and did not declare it holds a place while it waits for the
 * resource, and from outside that wait looks like work. The programs take the lock themselves, so
 * the run is watched: once a second, whether its processes use the lock file of a resource it did
 * not name. What is said is only what was seen: a use shorter than a look can pass unnoticed.
 */
const LOOK_MS = 1_000;

interface WatchedResource {
  readonly resource: string;
  readonly file: string;
  used: boolean;
  waitedMs: number;
  /** When the run was last seen waiting; `null` when it was not at the last look. */
  waitingAt: number | null;
}

export interface UndeclaredResourceWatch {
  /** The resources the run used and did not declare, as seen so far. */
  read(): UndeclaredResource[];
  stop(): void;
}

/**
 * Watch the processes below this one for the lock files of the node setting `resource-locks` that
 * `needs` does not name. `null` when the node names none or the system cannot be asked.
 */
export async function watchUndeclaredResources(input: {
  resourceLocks: Readonly<Record<string, string>> | undefined;
  needs: readonly string[];
  report: (line: string) => void;
  /** What a test replaces: the system and the clock. */
  deps?: { look: FileUseLook; now: () => number; everyMs: number };
}): Promise<UndeclaredResourceWatch | null> {
  const locks = Object.entries(input.resourceLocks ?? {});
  if (locks.length === 0) return null;
  const look = input.deps?.look ?? (await systemFileUse(process.pid));
  if (look === null) return null;
  const now = input.deps?.now ?? (() => performance.now());
  const watched = locks
    .filter(([resource]) => !input.needs.includes(resource))
    .map(
      ([resource, file]): WatchedResource => ({
        resource,
        file: resolveResourceLockPath(file),
        used: false,
        waitedMs: 0,
        waitingAt: null,
      }),
    );
  const lookAtAll = async (): Promise<void> => {
    for (const one of watched) {
      const { used, waiting } = await look(one.file);
      one.used ||= used;
      const at = waiting ? now() : null;
      if (at !== null && one.waitingAt !== null) one.waitedMs += at - one.waitingAt;
      one.waitingAt = at;
    }
  };
  let stopped = watched.length === 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const again = async (): Promise<void> => {
    try {
      await lookAtAll();
    } catch (error) {
      if (!stopped)
        input.report(
          `→ the shared resources of the run are not watched further: ${error instanceof Error ? error.message : String(error)}`,
        );
      return;
    }
    if (stopped) return;
    timer = setTimeout(() => void again(), input.deps?.everyMs ?? LOOK_MS);
    timer.unref();
  };
  /* The first look is before the command starts, so it says who was there before the run. */
  if (!stopped) await again();
  return {
    read: () =>
      watched
        .filter(({ used }) => used)
        .map(({ resource, waitedMs }) => ({
          resource,
          waitedMs: waitedMs === 0 ? null : Math.round(waitedMs),
        })),
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
