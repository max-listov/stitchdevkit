import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { presenceOf, readdirOrEmpty } from '../../../src/fs-presence.ts';
import { parseProperties, scalarProperty } from '../foreign-text/systemctl.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import type { BuildResourcePolicy } from './build-resource-contract.ts';
import { BUILD_ENFORCEMENT_PLATFORM } from './build-resource-enforcement.ts';

/** Bounded control commands never inherit consumer PATH or environment. */
export async function buildSystemctl(
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const result = await runFiniteCommand({
    argv: ['/usr/bin/systemctl', '--system', ...args],
    environment: { declared: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' } },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 1_048_576 } },
    timeoutMs: 15_000,
  });
  if (result.exitCode === null)
    throw new Error(`build-resource-systemctl-terminated: ${args[0]}: ${result.signal}`);
  return {
    exitCode: result.exitCode,
    stdout: commandText(result, 'stdout', { trim: true }),
    stderr: commandText(result, 'stderr', { trim: true }),
  };
}

async function checkedSystemctl(args: string[]): Promise<string> {
  const outcome = await buildSystemctl(args);
  if (outcome.exitCode !== 0)
    throw new Error(`build-resource-enforcement-unavailable: ${outcome.stderr}`);
  return outcome.stdout;
}

export function buildSliceName(stateRoot: string): string {
  return `devkitbuild${sha256Hex(stateRoot).slice(0, 16)}.slice`;
}

/** Where each started build slice records the state root it belongs to. */
const BUILD_SLICE_REGISTRY = '/run/stitchdevkit/build-slices';

/**
 * How long a build slice nobody recorded must sit empty before the sweep stops it.
 *
 * A slice is recorded right after `systemctl start` makes it, so for a moment a
 * live build's slice has no record; a parallel sweep must not stop it there. An
 * hour is far beyond that moment and beyond any build entering its slice, and
 * stopping an empty slice loses nothing: the next build of that root starts it
 * again. Records live in `/run`, so a lost record, or a slice from before the
 * registry, otherwise kept its slice forever — twelve on one host, five days old.
 */
export const UNRECORDED_BUILD_SLICE_MIN_AGE_MS = 60 * 60 * 1000;

const BUILD_SLICE_NAME = /^devkitbuild[0-9a-f]{16}\.slice$/;

/**
 * Stop the build slices whose state root is gone, and forget them.
 *
 * `systemctl start` makes a slice that stays until someone stops it, and a
 * slice is per state root. A node's state root is permanent, so it keeps one.
 * A run whose root was temporary — a test killed before its teardown, a check
 * under a scratch root — left its slice behind: eighteen empty ones on one
 * development host. A root that no longer exists has nobody building in it, so
 * its slice can be stopped without racing a build; one that exists is left
 * alone even when empty, because a build may be about to enter it.
 */
export async function sweepAbandonedBuildSlices(
  input: {
    registry?: string;
    rootExists?: (root: string) => Promise<boolean>;
    stop?: (slice: string) => Promise<void>;
    /** Where the kernel shows the slices; the unrecorded ones are found here. */
    cgroupRoot?: string;
    now?: number;
  } = {},
): Promise<string[]> {
  const registry = input.registry ?? BUILD_SLICE_REGISTRY;
  const rootExists =
    input.rootExists ??
    (async (root: string) => {
      /* A root that cannot be inspected is not a root that is gone: only a missing one releases its slice. */
      return (await presenceOf(() => stat(root))).status !== 'absent';
    });
  const stop =
    input.stop ??
    (async (slice: string) => {
      await buildSystemctl(['stop', slice]);
    });
  const swept: string[] = [];
  const recorded = new Set<string>();
  for (const slice of await readdirOrEmpty(registry)) {
    if (!BUILD_SLICE_NAME.test(slice)) continue;
    recorded.add(slice);
    const file = path.join(registry, slice);
    const read = await presenceOf(() => readFile(file, 'utf8'));
    /* An entry that vanished or cannot be read names no root to judge, so it is left alone. */
    if (read.status !== 'ok') continue;
    const root = read.value.trim();
    if (root === '' || (await rootExists(root))) continue;
    await stop(slice);
    await rm(file, { force: true });
    swept.push(slice);
  }
  const cgroupRoot = input.cgroupRoot ?? '/sys/fs/cgroup';
  const now = input.now ?? Date.now();
  for (const slice of await readdirOrEmpty(cgroupRoot)) {
    if (!BUILD_SLICE_NAME.test(slice) || recorded.has(slice)) continue;
    if (await unrecordedSliceIsAbandoned(path.join(cgroupRoot, slice), now)) {
      await stop(slice);
      swept.push(slice);
    }
  }
  return swept;
}

/**
 * Empty in its whole subtree (`populated 0`, which a slice's own `cgroup.procs` cannot
 * say: its processes live in child scopes) and unchanged for the minimum age. The age is the
 * directory's modification time, which the kernel moves whenever a child scope is created or
 * removed (measured: a slice made at 02:27:00 read 02:27:03 after one scope came and went), so
 * a slice between two scopes of one build reads as just changed. Anything unreadable is not
 * judged abandoned.
 */
async function unrecordedSliceIsAbandoned(group: string, now: number): Promise<boolean> {
  const events = await presenceOf(() =>
    readFile(path.join(group, 'cgroup.events'), 'utf8'),
  );
  if (events.status !== 'ok' || !/^populated 0$/m.test(events.value)) return false;
  const changed = await presenceOf(() => stat(group));
  return (
    changed.status === 'ok' &&
    now - changed.value.mtimeMs >= UNRECORDED_BUILD_SLICE_MIN_AGE_MS
  );
}

export async function prepareBuildHost(
  stateRoot: string,
  policy: BuildResourcePolicy,
): Promise<{ slice: string; locks: string }> {
  if (process.platform !== BUILD_ENFORCEMENT_PLATFORM)
    throw new Error('build-resource-enforcement-unsupported-platform');
  await sweepAbandonedBuildSlices();
  if (
    (policy.memoryMb + policy.servingMemoryMb) * 1024 * 1024 > totalmem() ||
    policy.cpuPercent >= cpus().length * 100
  ) {
    throw new Error('build-resource-policy-leaves-no-serving-headroom');
  }
  const slice = buildSliceName(stateRoot);
  const locks = path.join(stateRoot, 'build-resources', 'slots');
  await mkdirExactMode(locks, { mode: 0o750, recursive: true });
  await withKernelFileLock(
    path.join(stateRoot, 'build-resources', 'policy.lock'),
    async () => {
      await checkedSystemctl(['start', slice]);
      /* Bookkeeping for the sweep; a build never fails over it. */
      await mkdir(BUILD_SLICE_REGISTRY, { recursive: true })
        .then(() => writeFile(path.join(BUILD_SLICE_REGISTRY, slice), `${stateRoot}\n`))
        .catch((error: unknown) => {
          console.error(
            `build slice ${slice} could not be recorded for its sweep: ${error}`,
          );
        });
      await checkedSystemctl([
        'set-property',
        '--runtime',
        slice,
        `MemoryMax=${policy.memoryMb * 1024 * 1024}`,
        'MemorySwapMax=0',
        `CPUQuota=${policy.cpuPercent}%`,
        `TasksMax=${policy.tasksMax}`,
      ]);
      const observed = await checkedSystemctl([
        'show',
        slice,
        '--property=MemoryMax,MemorySwapMax,CPUQuotaPerSecUSec,TasksMax,ControlGroup',
      ]);
      if (
        !observed.includes(`MemoryMax=${policy.memoryMb * 1024 * 1024}`) ||
        !observed.includes('MemorySwapMax=0')
      ) {
        throw new Error('build-resource-effective-policy-mismatch');
      }
      const group = observed
        .split('\n')
        .find((line) => line.startsWith('ControlGroup='))
        ?.slice('ControlGroup='.length);
      if (!group?.startsWith('/')) throw new Error('build-resource-cgroup-unavailable');
      const root = path.join('/sys/fs/cgroup', group);
      const [memory, swap, cpu, tasks] = await Promise.all(
        ['memory.max', 'memory.swap.max', 'cpu.max', 'pids.max'].map((file) =>
          readFile(path.join(root, file), 'utf8'),
        ),
      );
      const [quota, period] = cpu?.trim().split(' ').map(Number) ?? [];
      if (
        Number(memory) !== policy.memoryMb * 1024 * 1024 ||
        Number(swap) !== 0 ||
        Number(tasks) !== policy.tasksMax ||
        !quota ||
        !period ||
        Math.abs((quota / period) * 100 - policy.cpuPercent) > 0.1
      ) {
        throw new Error('build-resource-kernel-policy-mismatch');
      }
    },
  );
  return { slice, locks };
}

/** Unit names are unique per command, never a reused slot or consumer service. */
export async function stopBuildScope(unit: string): Promise<void> {
  const stop = await buildSystemctl(['stop', unit]);
  const observed = await buildSystemctl([
    'show',
    unit,
    '--property=LoadState,ActiveState,ControlGroup',
  ]);
  const properties = parseProperties(observed.stdout);
  if (scalarProperty(properties, 'LoadState') === 'not-found') return;
  const activeState = scalarProperty(properties, 'ActiveState');
  if (stop.exitCode !== 0 || (activeState !== 'inactive' && activeState !== 'failed')) {
    throw new Error(`build-resource-scope-still-active: ${unit}`);
  }
}
