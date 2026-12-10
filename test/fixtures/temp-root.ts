import { afterAll, afterEach } from 'bun:test';
import { lstatSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Creates a scratch directory under the run's temporary directory, named by `prefix`.
 *
 * The same function owns the other ways a test needs a directory: one under a base the
 * test names (`under`), one made some other way (`adopt`), and the removal itself
 * (`removeAll`), which a caller outside the test runner invokes by hand.
 */
export type TemporaryRoot = ((prefix: string) => Promise<string>) & {
  /**
   * Creates a directory under `base` instead of the run's temporary directory.
   *
   * For the few directories whose place is part of what is proven: the release launcher
   * runs only from `/tmp/release-*` and `/tmp/stitchdevkit-release-*`, so a test of it cannot take
   * the run's scratch root.
   */
  under(base: string, prefix: string): Promise<string>;
  /**
   * A directory whose children are Unix sockets named by a program that cannot be given a
   * shorter path, such as a `PM2_HOME`. On Darwin a socket path holds 103 bytes and the run's
   * scratch root alone takes about seventy, so there the directory is handed out through a short
   * link under `/private/tmp` whose name keeps `prefix`; the kernel resolves the link and limits
   * only the string. Elsewhere it is the ordinary directory.
   */
  forSockets(prefix: string): Promise<string>;
  /**
   * A directory with a short real path, for a proof whose socket paths a program outside this
   * process binds (a Wire agent), so no link can shorten them. On Darwin the run's scratch root
   * alone takes about seventy of the 103 bytes, so there it is under `/private/tmp` — the real
   * path of `/tmp`, which a node root must be. Elsewhere it is the ordinary directory.
   */
  shortRoot(prefix: string): Promise<string>;
  /** Hands a directory created some other way to the same cleanup. */
  adopt(...directories: string[]): void;
  /** Removes everything registered so far; the hook calls it, and so can a caller outside a runner. */
  removeAll(): Promise<void>;
};

export type TemporaryRootsOptions = {
  /**
   * When what a call created is removed: after every test (default), or once after the last
   * test of the file. A file whose tests share one heavy fixture needs the second.
   */
  lifetime?: 'test' | 'file';
  /**
   * What happens when there is no test runner to hook into. By default it is an error,
   * because a hook that silently does not exist is a leak. `caller-owns` is for a module
   * that also runs under a plain `bun` process: nothing is registered there and the caller
   * removes the directories with `removeAll`.
   */
  outsideRunner?: 'caller-owns';
  /**
   * Work a directory needs done before it can be removed, such as stopping the systemd
   * slice that a test started inside it. It runs once per directory, one at a time, and the
   * directory is removed whether or not it threw.
   */
  beforeRemoval?: (root: string) => Promise<void>;
  /**
   * Directory holding per-root owner PID records for `under`/`shortRoot`. Defaults to the
   * per-account directory under `/tmp`; tests of dead-run sweeping pass a private scratch
   * directory so concurrent parallel test workers cannot sweep their fixture root early.
   */
  ownerRecordsDir?: string;
};

/**
 * Temporary directories for the calling test file, removed by the runner.
 *
 * Call it at the top level of a test file, a `describe`, or a fixture module, once: it
 * registers the hook that removes what the file created, so a test neither pushes onto its
 * own list nor forgets the cleanup. A fixture module that calls it owns the lifetime of the
 * directories it hands out, and its callers register nothing. The directories live where the
 * run owns the lifetime: `os.tmpdir()` is the run's scratch root (`test/scratch-preload.ts`).
 *
 * Every test package imports this one module by relative path. Tests are not shipped, so
 * the package boundary that keeps the packages from importing each other's production code
 * does not apply; a second copy would be a second place to fix the same hook.
 */
/** Where a short root lives on Darwin: the real path of `/tmp`, a dozen bytes long. */
const DARWIN_SHORT_BASE = '/private/tmp';

/*
 * A root under a base the caller names (`under`, `shortRoot`) lies outside the run's scratch, so
 * nothing sweeps it when the run is killed before its hook: a gate stopped by hand left a quarter
 * of a gigabyte under `/tmp` each time. Each such root is recorded with the process that made it,
 * in a directory of the account's own, and the first such root a later process asks for removes
 * the roots whose process is gone. The record lives beside the roots, not inside them, so a root
 * holds exactly what its test put there, and its name keeps the length the test chose.
 */
const OWNER_RECORDS = path.join(
  process.platform === 'linux' ? '/tmp' : DARWIN_SHORT_BASE,
  `.devkit-test-roots-${process.getuid?.() ?? 'user'}`,
);

const recordOf = (root: string, recordsDir = OWNER_RECORDS) =>
  path.join(recordsDir, encodeURIComponent(root));

function isAbsent(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function forget(root: string, recordsDir = OWNER_RECORDS): Promise<void> {
  try {
    await unlink(recordOf(root, recordsDir));
  } catch (error) {
    if (!isAbsent(error)) throw error;
  }
}

async function recordOwner(root: string, recordsDir = OWNER_RECORDS): Promise<void> {
  await mkdir(recordsDir, { recursive: true, mode: 0o700 });
  await writeFile(recordOf(root, recordsDir), `${process.pid}\n`);
}

/*
 * Whether the process is there. EPERM is a process of another account: present. Written here and
 * not imported, because the installed lane copies this module into a consumer where no package
 * source sits beside it.
 */
export function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/**
 * Remove the recorded roots of processes that are gone. A root whose process is alive, or whose
 * id now names another process, stays: that is the direction that loses nothing. Only a
 * directory this account owns is removed; a record naming anything else is dropped alone.
 */
export async function sweepRootsOfDeadRuns(
  alive: (pid: number) => boolean = processExists,
  recordsDir = OWNER_RECORDS,
): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(recordsDir);
  } catch (error) {
    if (isAbsent(error)) return [];
    throw error;
  }
  const removed: string[] = [];
  for (const name of names) {
    const root = decodeURIComponent(name);
    let owner: number;
    try {
      owner = Number((await readFile(path.join(recordsDir, name), 'utf8')).trim());
    } catch (error) {
      if (isAbsent(error)) continue;
      throw error;
    }
    if (
      owner === process.pid ||
      (Number.isSafeInteger(owner) && owner > 0 && alive(owner))
    )
      continue;
    try {
      const entry = await lstat(root);
      if (entry.isDirectory() && entry.uid === process.getuid?.()) {
        await rm(root, { recursive: true, force: true });
        removed.push(root);
      }
    } catch (error) {
      if (!isAbsent(error)) throw error;
    }
    await forget(root, recordsDir);
  }
  return removed;
}

let sweptOnce: Promise<string[]> | null = null;

export function temporaryRoots(options: TemporaryRootsOptions = {}): TemporaryRoot {
  const recordsDir = options.ownerRecordsDir ?? OWNER_RECORDS;
  const roots: string[] = [];
  const recorded = new Set<string>();
  const remove = async (root: string): Promise<void> => {
    await rm(root, { recursive: true, force: true });
    if (recorded.delete(root)) await forget(root, recordsDir);
  };
  const removeAll = async (): Promise<void> => {
    const failures: unknown[] = [];
    // An adopted child and its containing root must not be removed concurrently.
    for (const root of roots.splice(0).reverse()) {
      try {
        await options.beforeRemoval?.(root);
      } catch (error) {
        failures.push(error);
      }
      try {
        await remove(root);
      } catch (error) {
        failures.push(error);
        roots.push(root);
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, 'temporary root cleanup failed');
  };
  const hook = options.lifetime === 'file' ? afterAll : afterEach;
  try {
    hook(removeAll);
  } catch (error) {
    if (options.outsideRunner !== 'caller-owns') throw error;
  }
  /* Under the run's scratch: swept with it when the run is killed. */
  const inScratch = async (prefix: string): Promise<string> => {
    const root = await mkdtemp(path.join(os.tmpdir(), prefix));
    roots.push(root);
    return root;
  };
  /* Under a base the caller names: recorded, so a later process removes it if this one is killed. */
  const under = async (base: string, prefix: string): Promise<string> => {
    if (recordsDir === OWNER_RECORDS) {
      sweptOnce ??= sweepRootsOfDeadRuns();
      await sweptOnce;
    } else {
      await sweepRootsOfDeadRuns(processExists, recordsDir);
    }
    const root = await mkdtemp(path.join(base, prefix));
    roots.push(root);
    recorded.add(root);
    await recordOwner(root, recordsDir);
    return root;
  };
  /* A socket path must fit 103 bytes; the run's temporary directory is nested too deep to promise that. */
  const shortRoot = (prefix: string): Promise<string> =>
    under(process.platform === 'linux' ? '/tmp' : DARWIN_SHORT_BASE, prefix);
  const forSockets = async (prefix: string): Promise<string> => {
    const root = await inScratch(prefix);
    if (process.platform === 'linux') return root;
    const holder = await shortRoot('s-');
    const link = path.join(holder, `${prefix}l`);
    await symlink(root, link);
    return link;
  };
  /*
   * The run's own directory by its real path: on a Mac the temporary directory sits behind
   * `/var` → `/private/var`, and a node root reached through a link is refused as
   * `runtime-root-not-canonical`. A base the caller names is kept as named: the release
   * launcher recognises `/tmp/stitchdevkit-release-*` by that spelling.
   */
  return Object.assign(async (prefix: string) => realpath(await inScratch(prefix)), {
    under,
    forSockets,
    shortRoot,
    adopt(...directories: string[]): void {
      roots.push(...directories);
    },
    removeAll,
  });
}

/**
 * A path under `root` that does not exist, for a test that needs "the file is not there".
 *
 * A literal such as a top-level directory a machine happens to lack is a fact about the
 * machine: where that directory exists but is not readable, the same open answers
 * `EACCES` instead of `ENOENT`. A path under the test's own temporary root is absent
 * because the test owns the root, and this proves it at the moment it hands the path out:
 * `lstat` must answer `ENOENT`, and anything else, a present entry included, is an error.
 */
export function absentPath(root: string, ...names: string[]): string {
  const target = path.join(root, ...names);
  try {
    lstatSync(target);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return target;
    throw error;
  }
  throw new Error(`absentPath: ${target} exists`);
}
