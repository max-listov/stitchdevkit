import { stat } from 'node:fs/promises';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { FRESH_BUILD_ENTRY_MS } from './build-directory-trim.ts';
import { applyDevStandNextCacheRetention } from './dev-stands/next-cache-apply.ts';
import {
  type DevStandNextCacheProbes,
  planDevStandNextCacheRetention,
} from './dev-stands/next-cache-retention.ts';
import { DEV_STAND_NEXT_CACHE_DEFAULT_MAX_AGE_MS } from './dev-stands/next-cache-schema.ts';
import {
  diskFreeBytes,
  enforceBuildDirectoryQuotas,
  type NodeDiskGuard,
  projectBuildDirectoriesOf,
  readNodeBuildDirectories,
  readNodeDiskGuard,
} from './disk-guard.ts';

const GIB = 1024 ** 3;
/**
 * Below this many thresholds of its disk guard a node is short of space, and the caches of stopped
 * stands go without waiting out their day. It follows from `free-disk`, so one number says both.
 */
const SHORT_OF_SPACE_THRESHOLDS = 3;
/** Build directories are trimmed only under the refusal itself, back to this many thresholds. */
const REFILLED_THRESHOLDS = 2;

const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GiB`;
const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export interface NodeDiskReclaim {
  /** Free bytes on the fullest of the named filesystems before anything was removed; `null` on a node without a disk guard. */
  freeBytesBefore: number | null;
  /** Bytes of stopped stands' caches that were removed. */
  removedCacheBytes: number;
  /** What could not be looked at or removed, by its reason. */
  problems: string[];
}

interface ReclaimInput {
  /** Where the settings of the node lie; `null` on a node that declares no run policy. */
  policyDirectory: string | null;
  /** The state root of the node's runs, which keeps the record of build directories. */
  stateRoot: string | null;
  /** Directories whose filesystems must have room; the fullest one is judged. */
  directories: readonly string[];
  /** Whether another run of a project holds a place now. */
  busy: (project: string) => Promise<boolean>;
  report: (line: string) => void;
}

interface ReclaimDeps {
  freeBytes?: (directory: string) => Promise<number>;
  /** How stands and their caches are observed; the real node by default. */
  stands?: DevStandNextCacheProbes;
}

/** The named directory with the least free space; one that is gone is passed over. */
async function fullestOf(
  directories: readonly string[],
  freeBytes: (directory: string) => Promise<number>,
): Promise<{ directory: string; freeBytes: number } | null> {
  let fullest: { directory: string; freeBytes: number } | null = null;
  for (const directory of new Set(directories)) {
    const free = await orNullWhenAbsent(() => freeBytes(directory));
    if (free !== null && (fullest === null || free < fullest.freeBytes))
      fullest = { directory, freeBytes: free };
  }
  return fullest;
}

/** Remove what stopped stands left in `.next/dev` and `.next/diagnostics` for longer than `maxAgeMs`. */
async function reclaimStoppedStandCaches(
  maxAgeMs: number,
  probes: DevStandNextCacheProbes,
  report: (line: string) => void,
): Promise<number> {
  const plan = await planDevStandNextCacheRetention({ ...probes, maxAgeMs });
  if (!plan.entries.some((entry) => entry.verdict === 'expired')) return 0;
  const receipt = await applyDevStandNextCacheRetention(plan, probes);
  for (const entry of receipt.entries)
    if (entry.outcome === 'removed')
      report(
        `→ disk: removed ${entry.relativePath} of the stopped stand ${entry.standId}, ${gib(entry.bytes)}`,
      );
  return receipt.removedBytes;
}

/** Take the oldest entries of declared build directories until the filesystem of `short` has room again. */
async function reclaimBuildDirectories(
  input: ReclaimInput & { policyDirectory: string; stateRoot: string },
  short: string,
  guard: NodeDiskGuard,
  freeBytes: (directory: string) => Promise<number>,
): Promise<void> {
  const { dev } = await stat(short);
  const shortfall = async (directory: string) =>
    (await stat(directory)).dev === dev
      ? guard.minFreeGb * REFILLED_THRESHOLDS * GIB - (await freeBytes(short))
      : 0;
  for (const record of await readNodeBuildDirectories(input.stateRoot)) {
    /* The declaration as it stands now, not the paths an earlier run recorded. */
    const found = await projectBuildDirectoriesOf(record.root);
    if (found === null || found.root !== record.root) continue;
    await enforceBuildDirectoryQuotas({
      stateRoot: input.stateRoot,
      policyDirectory: input.policyDirectory,
      project: record.project,
      root: record.root,
      declared: found.declared,
      shortfall,
      busy: () => input.busy(record.project),
      report: input.report,
    });
  }
}

/**
 * Give a node's disk back what builds write again, before a full disk stops its runs.
 *
 * Asked on every walk over the stands and by a run about to be refused. The caches a stopped stand
 * left go after a day; while the disk is short they go after half an hour, and under the refusal
 * itself the declared build directories lose their oldest entries as well. Nothing else is touched:
 * a running or pinned stand, a project with a run in progress, and any directory nobody declared
 * stay as they are. A step that fails is said and leaves the others to run, because a cleanup that
 * could not happen is no reason to stop a run the disk still admits.
 */
export async function reclaimNodeDisk(
  input: ReclaimInput,
  deps: ReclaimDeps = {},
): Promise<NodeDiskReclaim> {
  const freeBytes = deps.freeBytes ?? diskFreeBytes;
  const { policyDirectory, stateRoot } = input;
  const guard = policyDirectory === null ? null : readNodeDiskGuard(policyDirectory);
  const fullest = guard === null ? null : await fullestOf(input.directories, freeBytes);
  const below = (thresholds: number, bytes: number | undefined) =>
    guard !== null && bytes !== undefined && bytes < guard.minFreeGb * thresholds * GIB;
  const problems: string[] = [];
  const problem = (what: string, error: unknown) => {
    problems.push(`${what}: ${messageOf(error)}`);
    input.report(`→ disk: ${what}: ${messageOf(error)}`);
  };

  let removedCacheBytes = 0;
  try {
    removedCacheBytes = await reclaimStoppedStandCaches(
      below(SHORT_OF_SPACE_THRESHOLDS, fullest?.freeBytes)
        ? FRESH_BUILD_ENTRY_MS
        : DEV_STAND_NEXT_CACHE_DEFAULT_MAX_AGE_MS,
      deps.stands ?? {},
      input.report,
    );
  } catch (error) {
    problem('the caches of stopped stands were not cleaned', error);
  }
  if (
    guard !== null &&
    policyDirectory !== null &&
    stateRoot !== null &&
    fullest !== null &&
    below(1, await freeBytes(fullest.directory))
  )
    try {
      await reclaimBuildDirectories(
        { ...input, policyDirectory, stateRoot },
        fullest.directory,
        guard,
        freeBytes,
      );
    } catch (error) {
      problem('the build directories were not trimmed', error);
    }
  return { freeBytesBefore: fullest?.freeBytes ?? null, removedCacheBytes, problems };
}
