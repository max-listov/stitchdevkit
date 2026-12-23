import { rmSync } from 'node:fs';
import { chown, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { observeProcessInstance } from 'stitchkit/process';
import { measureDirectoryBytes } from './directory-bytes.ts';
import { presenceOf } from './fs-presence.ts';
import { kernelFlock } from './kernel-flock.ts';
import {
  measureScratchCleanup,
  type ScratchCleanupObserver,
} from './run-scratch-cleanup-timing.ts';
import { holdRunScratchDirectory } from './run-scratch-lock.ts';
import { killRootedInSync, terminateRootedIn } from './run-scratch-processes.ts';
import { type RunScratchAccount, takeRunScratchRoot } from './run-scratch-root.ts';
import {
  RUN_SCRATCH_OWNER_FILE,
  RunScratchOwnerSchema,
  type SweptRunScratch,
  sweepRunScratch,
} from './run-scratch-sweep.ts';

export interface RunScratch {
  /** The directory this run owns. Nothing outside it is ever removed. */
  root: string;
  /** How many bytes this run has written into its own scratch so far. */
  measure(): Promise<number>;
  /**
   * Fail the run if it has passed its own ceiling.
   *
   * Measured, not denied: a hard limit on a directory needs a filesystem quota
   * or a sized tmpfs, and both need privileges an unprivileged run does not
   * have. So the run watches itself and stops itself — which is still the whole
   * point, because a run that dies of its own ceiling takes nothing with it,
   * and the alternative was a machine at zero bytes free for every process on
   * it.
   */
  assertWithinCeiling(): Promise<void>;
  /**
   * Watch the ceiling *while* the run is running, and say when it is passed.
   *
   * `assertWithinCeiling` answers after the fact, which is the wrong moment for
   * the failure it exists to prevent: a run that fills the disk learns about
   * its ceiling once there is nothing left to fill. Measuring on an interval is
   * a real bound without privileges — the run stops itself, and only itself.
   *
   * It is not a quota, and the difference is a window rather than a principle:
   * between two measurements a run can write whatever it can write. The window
   * is named in the verdict rather than hidden, because a bound whose gap
   * nobody states is read as a bound with no gap.
   *
   * Returns the function that stops watching. The timer never holds the process
   * open on its own.
   */
  watchCeiling(input: {
    intervalMs?: number;
    /**
     * What to do about it. Awaited, because stopping a run is not always a
     * signal to one process: a run inside a transient unit is stopped by
     * naming the unit, and that is a command with a result worth waiting for.
     */
    onExceeded: (reason: string) => void | Promise<void>;
  }): () => void;
  /** Remove it. Idempotent, and refuses to return while the directory is still there. */
  release(): Promise<void>;
  /**
   * Detach process exit/signal handlers and release the directory flock without removing files.
   * Used only when an abandoned operation exits under a hard deadline so shutdown neither blocks
   * in `lsofSync` nor kills an installer mid-switch; the next run sweeps the dead directory.
   */
  disarm(): void;
}

/**
 * How often a run looks at its own scratch while it works.
 *
 * Short enough that a run writing at disk speed is caught before it matters,
 * long enough that walking the tree is not itself a cost. The walk is the
 * measurement, so this is also the size of the window between "over the
 * ceiling" and "known to be over the ceiling".
 */
const RUN_SCRATCH_WATCH_INTERVAL_MS = 2_000;

/** Of the time a run lasts, the part the watchdog may spend walking: a tenth. */
const WALK_SHARE = 10;
/** Past this part of its ceiling a run is measured at every interval, whatever a walk costs. */
const NEAR_CEILING = 0.75;
/** And never less often than this, or a run that writes fast fills the disk unseen. */
const MAX_WATCH_WINDOW_MS = 10_000;

/**
 * How long to wait after a walk that took `walkMs` and found `written` bytes. A tree of hundreds of
 * thousands of entries takes half a second to walk, and a walk of it every two seconds is a
 * quarter of a core for the whole run; far from the ceiling such a tree is measured less often.
 */
export function nextWatchDelay(input: {
  intervalMs: number;
  walkMs: number;
  written: number;
  ceilingBytes: number;
}): number {
  if (input.written > input.ceilingBytes * NEAR_CEILING) return input.intervalMs;
  const paced = Math.min(input.walkMs * WALK_SHARE, MAX_WATCH_WINDOW_MS);
  return Math.max(input.intervalMs, Math.round(paced));
}

/**
 * The verdict, with both numbers and — when there is one — the window.
 *
 * A run caught by the watchdog was over its ceiling for at most the time since the walk before,
 * which is the window named here. Saying so is the difference between this and a filesystem
 * quota, and it is stated rather than left for a reader to discover.
 */
function ceilingExceeded(
  root: string,
  written: number,
  ceilingBytes: number,
  windowMs: number | null,
): string {
  const mib = (bytes: number) => Math.round(bytes / (1_024 * 1_024));
  return `run-scratch-ceiling-exceeded: ${mib(written)}MiB written into ${root} against a ${mib(ceilingBytes)}MiB ceiling; the run stops here so the machine does not${
    windowMs === null
      ? ''
      : `. Measured ${windowMs}ms after the walk before, so up to that much writing happened before this`
  }`;
}

function ceilingUnverifiable(root: string, cause: unknown): string {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return `run-scratch-ceiling-unverifiable: the size of ${root} could not be measured (${detail}); the run stops here because its ceiling can no longer be enforced`;
}

/**
 * What a refused `mkdtemp` says about the directory it was asked to create in.
 *
 * A shared temporary directory is expected to be world-writable with the sticky bit (mode
 * 1777). When it is not — measured: it was found at 755 on a shared node, and the unprivileged
 * gate user could not create its working directory — the platform's own error is `EACCES` at
 * `mkdtemp` and names no mode, so the reader goes looking for a disk or an ownership problem.
 * The refusal names the base, what it is (its mode and owner, or that it is not there) and
 * what a shared one should be, and keeps the original error as the cause.
 */
async function unwritableBase(base: string, cause: unknown): Promise<Error> {
  const code = cause instanceof Error && 'code' in cause ? String(cause.code) : '';
  if (!['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EROFS'].includes(code))
    return cause instanceof Error ? cause : new Error(String(cause));
  const found = await presenceOf(() => stat(base));
  const what =
    found.status === 'ok'
      ? `mode ${(found.value.mode & 0o7777).toString(8)}, owner uid ${found.value.uid}, this run uid ${process.getuid?.() ?? 'unknown'}`
      : found.status === 'absent'
        ? 'it does not exist'
        : 'it cannot be inspected';
  return new Error(
    `run-scratch-base-unwritable: ${code} creating a scratch directory in ${base} (${what}); a shared temporary directory is mode 1777`,
    { cause },
  );
}

/**
 * Take a scratch directory for one action, and give it back however that action
 * ends.
 *
 * `acquireRunScratch` leaves the giving back to its caller, and every caller
 * writes the same `finally` — with the same defect in it. A cleanup that throws
 * inside `finally` REPLACES the failure that brought the run there, so a red
 * gate would be reported as a directory that would not go away, and the reader
 * would go looking for a disk problem instead of reading their own test output.
 * The failure that matters is the first one; the cleanup failure is still worth
 * having, so both travel rather than one overwriting the other.
 */
export async function withRunScratch<T>(
  input: Parameters<typeof acquireRunScratch>[0],
  action: (scratch: RunScratch) => Promise<T>,
): Promise<T> {
  const scratch = await acquireRunScratch(input);
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await action(scratch) };
  } catch (error) {
    outcome = { ok: false, error };
  }
  try {
    await scratch.release();
  } catch (error) {
    if (outcome.ok) throw error;
    throw new AggregateError(
      [outcome.error, error],
      'The run failed and its scratch directory stayed behind',
    );
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

/** The name a stable run directory may carry: one path segment of plain characters. */
const RUN_SCRATCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Makes the directory of one run: a fresh random one, or the named one, which only this call may
 * have made — `mkdir` refuses a directory that is there, and after the sweep only a living run's is.
 */
async function createRunDirectory(
  base: string,
  prefix: string,
  name: string | undefined,
): Promise<string> {
  if (name === undefined)
    return mkdtemp(path.join(base, `${prefix}-`)).catch(async (cause: unknown) => {
      throw await unwritableBase(base, cause);
    });
  if (!RUN_SCRATCH_NAME.test(name))
    throw new Error(
      `run-scratch-name-invalid: ${JSON.stringify(name)} is not one path segment of letters, digits, dots, dashes and underscores`,
    );
  const directory = path.join(base, `${prefix}-${name}`);
  try {
    await mkdir(directory, { mode: 0o700 });
    return directory;
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'EEXIST')
      throw new Error(
        `run-scratch-busy: ${directory} is the scratch of a run of ${prefix}-${name} that is still alive or whose owner cannot be told from a stranger; wait for it to end`,
        { cause },
      );
    throw await unwritableBase(base, cause);
  }
}

/**
 * Sweep the dead runs of one prefix where `acquireRunScratch` would, without taking a directory.
 *
 * For a run that has to know the space before it starts: the disk guard of the node refuses a
 * heavy run before its scratch is taken, so a run of the prefix killed by the OOM killer, whose
 * workspace nothing caught, would otherwise keep the next run of it from ever starting.
 */
export async function sweepDeadRunScratch(input: {
  prefix: string;
  base?: string;
  owner?: RunScratchAccount;
  graceMs?: number;
  signal?: AbortSignal;
}): Promise<{ base: string; swept: SweptRunScratch[] }> {
  input.signal?.throwIfAborted();
  const base =
    input.base ??
    (await takeRunScratchRoot(
      input.owner === undefined ? {} : { owner: input.owner },
    ).catch(async (cause: unknown) => {
      throw await unwritableBase(os.tmpdir(), cause);
    }));
  const swept = await sweepRunScratch({
    prefix: input.prefix,
    base,
    ...(input.owner === undefined ? {} : { ownerUid: input.owner.uid }),
    ...(input.graceMs === undefined ? {} : { graceMs: input.graceMs }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  return { base, swept };
}

/**
 * Take a scratch directory, having first swept the ones nobody is coming back
 * for.
 *
 * The order matters: sweeping before creating means the run that pays the cost
 * is the one that benefits from the space, and a machine that never runs again
 * leaves nothing that grows.
 */
export async function acquireRunScratch(input: {
  prefix: string;
  /**
   * The same directory on every run, `<prefix>-<name>`, instead of a fresh random one: for a
   * build whose output names the path it was made in (a generator that hashes the absolute path
   * of a source file into the page), so two builds of the same inputs are the same bytes. The
   * directory of a dead run of the name is swept first like any other; one a living run holds is
   * refused (`run-scratch-busy`), so two runs of one name never share it.
   */
  name?: string;
  /**
   * The directory that holds the run directories. By default the account's one scratch
   * root, `<tmp>/stitchdevkit-<uid>` (`run-scratch-root.ts`), taken `0700`.
   */
  base?: string;
  /**
   * Take the scratch for another account: its root is that account's and the run directory
   * is handed to it at once, so a run started as root for an unprivileged gate account
   * stays reachable, and sweepable, by that account. Needs a privileged process.
   */
  owner?: RunScratchAccount;
  graceMs?: number;
  /** How much this run may write into its own scratch before it fails itself. */
  ceilingBytes?: number;
  onSweep?: (swept: readonly SweptRunScratch[]) => void;
  /** Awaited cleanup measurements; observers must not throw or perform work. */
  onCleanupOperation?: ScratchCleanupObserver;
  /** Install SIGINT/SIGTERM/SIGHUP cleanup handlers; disable when the caller coordinates signals. */
  handleSignals?: boolean;
  /** Cooperative abort signal propagated into sweep and process-lookup cleanup. */
  signal?: AbortSignal;
}): Promise<RunScratch> {
  input.signal?.throwIfAborted();
  const flock = await kernelFlock();
  const { base, swept } = await sweepDeadRunScratch({
    prefix: input.prefix,
    ...(input.base === undefined ? {} : { base: input.base }),
    ...(input.owner === undefined ? {} : { owner: input.owner }),
    ...(input.graceMs === undefined ? {} : { graceMs: input.graceMs }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  if (swept.length > 0) input.onSweep?.(swept);
  input.signal?.throwIfAborted();
  /*
   * By its real path: everything a run creates lives under this root through `TMPDIR`, and on a
   * Mac the default one sits behind `/var` → `/private/var`, which a node root may not.
   */
  const root = await createRunDirectory(base, input.prefix, input.name).then((created) =>
    realpath(created),
  );
  const releaseDirectoryLock = holdRunScratchDirectory(root, flock);
  if (input.owner !== undefined) {
    try {
      await chown(root, input.owner.uid, input.owner.gid);
    } catch (cause) {
      releaseDirectoryLock();
      await rm(root, { recursive: true, force: true });
      throw cause;
    }
  }
  /*
   * Registered before the owner file is written, not after. Between the two
   * there is an await, and a signal delivered inside it used to find no handler
   * at all — the directory existed and nothing was answerable for it. The
   * window is microseconds and it is exactly the failure this mechanism is for,
   * so it is closed rather than reasoned about; it was found by an acceptance
   * that killed a run as fast as it could and watched the workspace survive.
   */
  /*
   * Retried, because the removal races the processes it is cleaning up after.
   * A run killed mid-clone still has `git` alive for the moment it takes to
   * die, and a directory that gains an entry between the read and the unlink
   * fails with `ENOTEMPTY`. `rmSync` retries that class itself, synchronously,
   * which is what a signal handler is allowed to do.
   *
   * It does not make the race disappear, and the residue is worth naming
   * exactly: measured over eight runs killed as early as they could be, one
   * left the root directory behind — EMPTY, because `git` recreated its target
   * after the removal and then unwound its own failed clone. Zero bytes, no
   * owner file, and therefore debris the next run of this prefix sweeps. The
   * bytes, which are the whole point, are gone in every case.
   */
  const removeSynchronously = () => {
    const { killed, unknown } = killRootedInSync(root);
    if (killed.length > 0)
      console.error(
        `→ stopped ${killed.length} process(es) this run left inside ${path.basename(root)}`,
      );
    if (unknown)
      console.error(
        `! ${path.basename(root)} is removed without checking for processes inside it: ${unknown}`,
      );
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 16, retryDelay: 25 });
    } finally {
      releaseDirectoryLock();
    }
  };
  /*
   * `exit` is the one handler that fires for a normal return, an explicit
   * `process.exit`, and an uncaught error alike — and it may only do
   * synchronous work, which is why the removal here is the sync one. The signal
   * handlers exist because a signal does not reach `exit` on its own: they
   * remove the directory and then re-raise the signal with the handler gone, so
   * the process still dies of what killed it rather than of our bookkeeping.
   *
   * Both stop what the run started inside the directory before removing it
   * (`killRootedInSync`): the directory alone going away left the process
   * supervisor of a killed gate alive, and nothing was left that could find it.
   */
  const detachHandlers = () => {
    process.removeListener('exit', removeSynchronously);
    for (const signal of signals) process.removeListener(signal, onSignal);
  };
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const onSignal = (signal: NodeJS.Signals) => {
    detachHandlers();
    removeSynchronously();
    process.kill(process.pid, signal);
  };
  process.on('exit', removeSynchronously);
  if (input.handleSignals !== false) {
    for (const signal of signals) process.on(signal, onSignal);
  }
  try {
    /* Unobservable here means the marker carries none, and a sweep then judges the pid alone. */
    const instance = await observeProcessInstance(process.pid);
    input.signal?.throwIfAborted();
    await writeFile(
      path.join(root, RUN_SCRATCH_OWNER_FILE),
      `${JSON.stringify(
        RunScratchOwnerSchema.parse({
          schema: 'run-scratch-owner/v1',
          pid: process.pid,
          ...(instance.state === 'observed' ? { process: instance.instance } : {}),
          prefix: input.prefix,
          startedAt: new Date().toISOString(),
        }),
        null,
        2,
      )}\n`,
    );
    input.signal?.throwIfAborted();
  } catch (cause) {
    detachHandlers();
    releaseDirectoryLock();
    // tolerates: best-effort cleanup of a newly created scratch directory after acquire failure or abort.
    await rm(root, { recursive: true, force: true }).catch(() => {});
    throw cause;
  }
  const ceilingBytes = input.ceilingBytes;
  return {
    root,
    async measure() {
      return measureDirectoryBytes(root, { mode: 'live' });
    },
    async assertWithinCeiling() {
      if (ceilingBytes === undefined) return;
      const written = await measureDirectoryBytes(root, { mode: 'live' });
      if (written <= ceilingBytes) return;
      throw new Error(ceilingExceeded(root, written, ceilingBytes, null));
    },
    watchCeiling(watch) {
      if (ceilingBytes === undefined) return () => {};
      const intervalMs = watch.intervalMs ?? RUN_SCRATCH_WATCH_INTERVAL_MS;
      let stopped = false;
      let measuredAt = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const breach = (reason: string) => {
        stopped = true;
        return watch.onExceeded(reason);
      };
      /* One walk at a time: the next is scheduled when this one has answered. */
      const walk = () => {
        const startedAt = performance.now();
        const windowMs = Math.round(startedAt - measuredAt);
        measuredAt = startedAt;
        /* A tree that cannot be measured is a ceiling that cannot be enforced, so it stops the run too. */
        measureDirectoryBytes(root, { mode: 'live' })
          .then(
            (written) => {
              if (stopped) return;
              if (written > ceilingBytes)
                return breach(ceilingExceeded(root, written, ceilingBytes, windowMs));
              const walkMs = performance.now() - startedAt;
              schedule(nextWatchDelay({ intervalMs, walkMs, written, ceilingBytes }));
            },
            (cause: unknown) =>
              stopped ? undefined : breach(ceilingUnverifiable(root, cause)),
          )
          .catch((error: unknown) => {
            console.error('run-scratch watchdog could not stop its run', error);
          });
      };
      const schedule = (delayMs: number) => {
        timer = setTimeout(walk, delayMs);
        /* A watchdog that keeps the process alive is a watchdog that hangs the run. */
        timer.unref?.();
      };
      schedule(intervalMs);
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    },
    disarm() {
      detachHandlers();
      releaseDirectoryLock();
    },
    async release() {
      /*
       * The directory and what the run started in it leave together. Cleanup runs after an aborted
       * action too, so `input.signal` is not passed here: aborting release would leave the scratch
       * behind and turn a completed or cancelled run into a cleanup failure.
       */
      const { stopped, unknown } = await terminateRootedIn(
        root,
        process.kill,
        input.onCleanupOperation,
      );
      /*
       * Both lines go to stderr: stdout belongs to the program that took the scratch, and a
       * command whose answer is JSON on stdout (an update receipt, a packed suite) would otherwise
       * carry a line that does not parse in front of it.
       */
      if (stopped > 0) {
        console.error(
          `→ stopped ${stopped} process(es) this run left inside ${path.basename(root)}`,
        );
      }
      /*
       * The directory still goes — a run that cannot clean up after itself is a
       * failure, and leaving it would trade a leaked process for a leaked disk.
       * What changes is that the leak is attributable: whoever finds a daemon
       * alive with its scratch gone has the line that said nobody could check.
       */
      if (unknown) {
        console.error(
          `! ${path.basename(root)} is removed without checking for processes inside it: ${unknown}`,
        );
      }
      await measureScratchCleanup(
        'filesystem-removal',
        input.onCleanupOperation,
        async () => {
          await rm(root, { recursive: true, force: true });
          releaseDirectoryLock();
          detachHandlers();
          const left = await presenceOf(() => stat(root));
          if (left.status !== 'absent') {
            throw new Error(
              `run-scratch-not-released: ${root} ${left.status === 'ok' ? 'still exists' : 'cannot be inspected'} after this run finished; a run that cannot clean up after itself is a failure, not a green run with a tail`,
              left.status === 'unavailable' ? { cause: left.cause } : undefined,
            );
          }
        },
        () => ({ status: 'succeeded', detail: null }),
      );
    },
  };
}
