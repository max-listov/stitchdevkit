import type { Stats } from 'node:fs';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { ProcessInstanceSchema, probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import { DirectoryBytesUnavailable, measureDirectoryBytes } from './directory-bytes.ts';
import { type Presence, presenceOf } from './fs-presence.ts';
import { killRootedIn } from './run-scratch-processes.ts';
import { takeRunScratchRoot } from './run-scratch-root.ts';
import { UtcInstantSchema } from './wire-primitives.ts';

/**
 * A scratch directory that survives no outcome.
 *
 * Cleanup normally lives at the end of the happy path, and a run that dies does
 * not walk it: a red gate, a timeout, an OOM kill, an interrupted agent. The
 * debris never bothers the next run, so nobody sees it until the disk of the
 * whole machine is gone — 15 GiB of dead run directories once took a shared
 * host's root filesystem to zero bytes free, and the runs that produced them
 * had exited hours and days earlier.
 *
 * Two layers, because one is not enough. The owning process removes its own
 * directory on every exit it can observe, and the next run of the same prefix
 * sweeps what an unobservable death left behind. `SIGKILL` and the OOM killer
 * cannot be caught by anything, which is exactly why the second layer is not
 * optional.
 */
export const RunScratchOwnerSchema = z.strictObject({
  schema: z.literal('run-scratch-owner/v1'),
  pid: z.number().int().positive(),
  /**
   * Which process the pid was when the run began (boot, namespace and start tick).
   * A bare pid is reused, and after a reboot a different program holds the number: a
   * recorded instance is what tells a dead owner from a living stranger. Absent in a marker
   * written before the instance was recorded or where the platform could not observe it;
   * such an owner is judged by whether its pid answers, as it always was.
   */
  process: ProcessInstanceSchema.optional(),
  prefix: z.string().min(1),
  startedAt: UtcInstantSchema,
});

type RunScratchOwner = z.infer<typeof RunScratchOwnerSchema>;

export const RUN_SCRATCH_OWNER_FILE = '.run-scratch-owner.json';

/**
 * How long a directory with no living owner is left alone.
 *
 * Not a guess about how long runs take: liveness is what decides, and this only
 * covers the gap between creating a directory and recording who owns it. A
 * directory whose owner is gone is debris the moment the owner is gone.
 */
const RUN_SCRATCH_GRACE_MS = 60_000;

/**
 * What a sweep took away, with the number that makes it worth reading.
 *
 * A count of directories does not tell anyone whether their disk just came
 * back, and the case this mechanism exists for was measured in gigabytes:
 * 7.7 GB of dead gate workspaces on a shared host, discovered as three red
 * gates whose tests failed inside a database that had run out of space.
 *
 * `treeBytes` is the size of the tree, not the space the filesystem returns.
 * Those differ wherever a run's dependencies arrived as hard links — the whole
 * point of a package cache — and a directory measured at 172 MB once gave back
 * 19 MiB. Named for what it is, so nobody reports it as free space.
 */
export interface SweptRunScratch {
  directory: string;
  /** `null` when the tree could not be read; an unreadable tree is not an empty one. */
  treeBytes: number | null;
}

/**
 * Who owns a scratch directory, in the three states a sweep must not merge.
 *
 * `absent` means no owner is recorded: the directory is being created right now or predates
 * the mechanism, and the grace window decides. Bytes that do not parse are the same fact —
 * the owner file is written after the directory exists, so a half-written file is no owner
 * yet. `unavailable` is a file that is there and cannot be read: the owner is unknown, and
 * a directory whose owner is unknown is never removed.
 */
async function readOwner(directory: string): Promise<Presence<RunScratchOwner>> {
  const read = await presenceOf(() =>
    readFile(path.join(directory, RUN_SCRATCH_OWNER_FILE), 'utf8'),
  );
  if (read.status !== 'ok') return read;
  try {
    return { status: 'ok', value: RunScratchOwnerSchema.parse(JSON.parse(read.value)) };
  } catch {
    return { status: 'absent' };
  }
}

/** A shared tmp root never grants one OS user authority over another user's run. */
export function scratchDirectoryBelongsToCurrentUser(
  metadata: Pick<Stats, 'uid'>,
  getUid: (() => number) | null = process.getuid ?? null,
): boolean {
  const uid = getUid?.();
  return uid === undefined || metadata.uid === uid;
}

/**
 * What the recorded owner is, in the two answers a sweep acts on.
 *
 * `gone` is proof the owner no longer exists: its pid answers nothing, the machine booted
 * since, or the pid now belongs to a process that started later. `kept` is everything else,
 * and a `cause` says why the identity could not be settled; an owner that cannot be told
 * from a stranger keeps its directory, because removing a live run's tree is the damage and
 * leaving a dead run's tree one more day is not.
 */
async function ownerState(
  owner: RunScratchOwner,
  probe: ProcessOwnerProbe,
): Promise<{ gone: true } | { gone: false; cause: unknown }> {
  const evidence = await probe(owner.pid, owner.process);
  if (evidence.liveness === 'gone') return { gone: true };
  return {
    gone: false,
    cause: evidence.identity === 'unavailable' ? evidence.cause : null,
  };
}

/** The probe a sweep asks; a test supplies a whole one with the same shape. */
type ProcessOwnerProbe = typeof probeProcessOwner;

/**
 * Remove the dead directories of one prefix, and only those, together with what a dead
 * run left running inside them.
 *
 * A living owner keeps its directory however long it runs, so a slow gate is
 * never swept out from under itself. A directory with no owner file at all is
 * either being created right now or was left by something older than this
 * mechanism; the grace window separates the two without guessing. By default the
 * directory searched is the account's one scratch root (`run-scratch-root.ts`).
 */
export async function sweepRunScratch(input: {
  prefix: string;
  base?: string;
  /** The account whose runs this sweep collects; by default the current one. */
  ownerUid?: number;
  graceMs?: number;
  now?: () => Date;
  probe?: ProcessOwnerProbe;
  signal?: AbortSignal;
}): Promise<SweptRunScratch[]> {
  input.signal?.throwIfAborted();
  const base = input.base ?? (await takeRunScratchRoot({}));
  const graceMs = input.graceMs ?? RUN_SCRATCH_GRACE_MS;
  const now = (input.now ?? (() => new Date()))().getTime();
  const probe = input.probe ?? probeProcessOwner;
  const listing = await presenceOf(() => readdir(base, { withFileTypes: true }));
  /* A base that is not there has nothing to sweep; one that cannot be read has not been swept. */
  if (listing.status === 'absent') return [];
  if (listing.status === 'unavailable')
    throw new Error(`run-scratch-sweep-unavailable: ${base} cannot be listed`, {
      cause: listing.cause,
    });
  const swept: SweptRunScratch[] = [];
  for (const entry of listing.value) {
    input.signal?.throwIfAborted();
    if (!entry.isDirectory() || !entry.name.startsWith(`${input.prefix}-`)) continue;
    const directory = path.join(base, entry.name);
    const found = await presenceOf(() => stat(directory));
    if (found.status === 'absent') continue;
    if (found.status === 'unavailable') {
      console.error(
        `run-scratch sweep skipped ${directory}: it cannot be inspected`,
        found.cause,
      );
      continue;
    }
    const metadata = found.value;
    if (
      input.ownerUid === undefined
        ? !scratchDirectoryBelongsToCurrentUser(metadata)
        : metadata.uid !== input.ownerUid
    )
      continue;
    const owner = await readOwner(directory);
    if (owner.status === 'unavailable') {
      console.error(
        `run-scratch sweep skipped ${directory}: its owner cannot be read`,
        owner.cause,
      );
      continue;
    }
    if (owner.status === 'ok') {
      const state = await ownerState(owner.value, probe);
      if (!state.gone) {
        if (state.cause !== null)
          console.error(
            `run-scratch sweep kept ${directory}: its owner (pid ${owner.value.pid}) cannot be identified`,
            state.cause,
          );
        continue;
      }
    } else {
      if (now - metadata.mtimeMs < graceMs) continue;
    }
    /*
     * What the dead run left running inside goes first. A run killed by a signal no handler
     * can catch (`SIGKILL`, the OOM killer) removed nothing and stopped nothing, and the
     * directory is the only thing that still says which processes were its own: once it is
     * removed, a supervisor it started is alive with nothing left that could find it.
     */
    /* Gone while its owner was judged: whoever removes it owns what it left running. */
    if ((await presenceOf(() => stat(directory))).status === 'absent') continue;
    const left = await killRootedIn(directory, process.kill, input.signal);
    if (left.killed.length > 0)
      console.error(
        `run-scratch sweep stopped ${left.killed.length} process(es) a dead run left inside ${directory}`,
      );
    if (left.unknown)
      console.error(
        `run-scratch sweep removes ${directory} without checking for processes inside it: ${left.unknown}`,
      );
    /*
     * Measured before the removal, because afterwards there is nothing to ask. A name that
     * vanished while the owner is dead means another process is removing this tree right now —
     * another sweep, or the run's own late cleanup — so the tree is left to it: neither a failed
     * measurement nor a removal of ours. One that stops halfway leaves a tree with no vanishing
     * names, and the next sweep takes it. Permission and IO failures still say why.
     */
    let treeBytes: number | null;
    try {
      treeBytes = await measureDirectoryBytes(directory);
    } catch (cause) {
      if (cause instanceof DirectoryBytesUnavailable && cause.vanished) continue;
      console.error(`run-scratch sweep could not measure ${directory}`, cause);
      treeBytes = null;
    }
    await rm(directory, { recursive: true, force: true });
    swept.push({ directory, treeBytes });
  }
  return swept.sort((left, right) => left.directory.localeCompare(right.directory));
}

/**
 * How a swept directory reads in a line a person is meant to act on.
 *
 * The unit follows the number rather than being fixed: the case this exists for
 * is gigabytes, and a fixture of four kilobytes printed as `0.00 GiB` reads as
 * a measurement that failed rather than as a directory that was small.
 */
export function describeSweptRunScratch(swept: readonly SweptRunScratch[]): string {
  const total = swept.reduce((sum, entry) => sum + (entry.treeBytes ?? 0), 0);
  const unmeasured = swept.filter((entry) => entry.treeBytes === null).length;
  const size =
    total >= 1_073_741_824
      ? `${(total / 1_073_741_824).toFixed(2)} GiB`
      : `${(total / 1_048_576).toFixed(1)} MiB`;
  return (
    `swept ${swept.length} scratch director${swept.length === 1 ? 'y' : 'ies'} of dead ` +
    `runs, ${size} of tree${unmeasured > 0 ? ` (${unmeasured} unmeasured)` : ''}: ${swept.map((entry) => entry.directory).join(', ')}`
  );
}
