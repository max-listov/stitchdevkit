import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';

export const BuildResourceClassSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export const BuildClassSchema = z.strictObject({
  memoryMb: z.number().int().min(32),
  /**
   * Which CPUs the build may run on, when limiting how much work it does at
   * once is the point rather than how fast it goes.
   *
   * `cpuPercent` throttles and does not reduce memory: a build sizes its
   * worker pool from what the runtime reports about the machine, and no cgroup
   * CPU setting changes that report. Measured on a twelve-core host, both
   * `CPUQuota=200%` and `AllowedCPUs=0-3` left `os.cpus().length` at twelve
   * while moving `availableParallelism()` to two and four. A tool reading the
   * former forks a pool for the whole host inside a scope throttled to a
   * fraction of it, paying the full memory and being denied the CPU to finish.
   *
   * A cpuset moves the affinity-aware answer, which the compilers that carry
   * the peak do read: the same build held to eight CPUs peaked 800 MiB below
   * its twelve-core runs, with non-overlapping sample ranges. So this is the
   * knob for build memory, and `cpuPercent` is the knob for CPU share. Neither
   * substitutes for the other, and a tool that reads only the host's core
   * count is reached by neither.
   */
  allowedCpus: z
    .string()
    .regex(/^\d+(-\d+)?(,\d+(-\d+)?)*$/)
    .optional(),
  cpuPercent: z.number().positive(),
  tasksMax: z.number().int().min(8),
  slots: z.number().int().min(1).max(16),
});

/** Node build capacity is independent of application and test-run budgets. */
export const BuildResourcePolicySchema = z
  .strictObject({
    memoryMb: z.number().int().min(32),
    /**
     * What must be free before a build starts, when that is less than the
     * ceiling it may reach.
     *
     * Separate from `memoryMb` because a ceiling and an entry requirement are
     * different questions and welding them makes both unanswerable on a node
     * with little to spare. Held together, the margin above a build's observed
     * peak and the slack on the admission check come out of one pool: a
     * measured node had 706 MiB for both while the same build varied by 498 MiB
     * between identical runs, so whichever way it was split, one side sat
     * inside the noise. Declaring an entry requirement below the ceiling buys
     * both — and the difference is the overcommit, which is stated here rather
     * than discovered later.
     *
     * Omitted means the two are the same number, which is what every profile
     * written before this field meant.
     */
    admitMemoryMb: z.number().int().min(32).optional(),
    cpuPercent: z.number().positive(),
    tasksMax: z.number().int().min(8),
    servingMemoryMb: z.number().int().positive(),
    /**
     * Free disk the node keeps, whatever any project declares.
     *
     * The start floor is otherwise declared per project, against a disk that is
     * shared: on a measured host, ten projects each decide their own and each
     * measures free space as though it were the only writer, so the last one to
     * start is the one that discovers the truth. That machine ran out of disk
     * once, its database went into recovery and every application on it fell
     * over — a floor that ten parties declare separately is not a floor.
     *
     * Denominated in bytes because a count cannot bound bytes. A project
     * honouring `retainedReleases: 4` holds 2.44 GB here and would hold more
     * elsewhere, and nothing in the count says which.
     *
     * The node's floor does not replace a project's; the stricter of the two
     * decides, so declaring this can only make a node safer and never licenses
     * a project to reserve less than it asked for.
     */
    releaseFloorBytes: z.number().int().nonnegative().optional(),
    /**
     * How many of a stage's own commands may run at once on this node.
     *
     * A stage runs its gates and builds in parallel waves, and those share the
     * node's cores outside any slot or class: twenty-four commands and two
     * hundred and sixty-four seconds of work inside a hundred-and-fourteen
     * second stage on eight cores, with the same stage measuring 75.8 through
     * 343.7 seconds across releases while its sequential preamble stayed flat.
     *
     * The number belongs to the node and to nothing else. A project knows its
     * appetite for memory — 5122 MiB is a property of the work and travels with
     * it — but it cannot know how many cores it will be given: the same code
     * measured 6418 MiB on twelve cores and 5614 on eight. Asked to declare its
     * own concurrency, a project would name what its development machine
     * allows, carry it to an eight-core host and get the exact failure this
     * repository spent a day catching — a number that was true in a sample
     * where it could not have been contradicted.
     *
     * That is the same reason this policy lives beside the profile rather than
     * inside it: node policy does not belong in a file written for many nodes.
     *
     * Serialising a node's stages is this setting at 1, which makes it a
     * setting rather than an architecture chosen for everyone. Undeclared,
     * waves are unbounded exactly as they are today.
     *
     * **It narrows the spread by raising the floor, and that is the trade to
     * choose deliberately.** Measured across six releases of one project: 75.8
     * seconds on a free machine and 343.7 on a busy one. Bounding the waves
     * takes from the first exactly what it gives the second — the fast run
     * gets slower and the slow one faster. For a budget that is rarely
     * exceeded today, a low number can make every run approach the ceiling
     * instead of a few, which is worse rather than better. So the number to
     * pick is not how many fit but which worst case the node is willing to
     * have every time — and it is checkable: set it, run a few releases, and
     * compare the maximum and the spread rather than the mean.
     */
    stageConcurrency: z.number().int().min(1).max(64).optional(),
    waitSeconds: z.number().int().min(1).max(3600),
    runSeconds: z.number().int().min(1).max(86400),
    defaultClass: BuildResourceClassSchema,
    classes: z.record(BuildResourceClassSchema, BuildClassSchema),
  })
  .superRefine((policy, context) => {
    const classes = Object.values(policy.classes);
    if (policy.admitMemoryMb !== undefined && policy.admitMemoryMb > policy.memoryMb) {
      context.addIssue({
        code: 'custom',
        message:
          'Build admission requirement cannot exceed the ceiling it admits against',
      });
    }
    if (!policy.classes[policy.defaultClass] || classes.length > 16) {
      context.addIssue({
        code: 'custom',
        message: 'Build policy requires a declared default and at most 16 classes',
      });
    }
    for (const resource of ['memoryMb', 'cpuPercent', 'tasksMax']) {
      const total = classes.reduce((sum, entry) => {
        if (resource === 'memoryMb') return sum + entry.memoryMb * entry.slots;
        if (resource === 'cpuPercent') return sum + entry.cpuPercent * entry.slots;
        return sum + entry.tasksMax * entry.slots;
      }, 0);
      const capacity =
        resource === 'memoryMb'
          ? policy.memoryMb
          : resource === 'cpuPercent'
            ? policy.cpuPercent
            : policy.tasksMax;
      if (total > capacity)
        context.addIssue({
          code: 'custom',
          message: `Build class ${resource} reservations exceed node capacity`,
        });
    }
  });
export type BuildResourcePolicy = z.infer<typeof BuildResourcePolicySchema>;

/**
 * Where a node declares what a build may consume.
 *
 * Beside the profile rather than inside it, and this placement is the whole
 * point. The profile is parsed strictly by every engine that reads it, and a
 * consumer carries its own engine version — so a field added to that file is
 * not an optional feature to the versions that predate it, it is an
 * unrecognised key that rejects the entire profile. Declaring build admission
 * would have made the node unreadable to every consumer that had not upgraded,
 * which is the opposite of what a safety feature may cost.
 *
 * A separate file has no such edge: an engine that does not know about build
 * admission never opens it, so absence of knowledge is absence of reading, and
 * a node can turn enforcement on while older consumers keep working unchanged.
 */
export const BUILD_RESOURCE_POLICY_FILE = 'build-resources.json';

export function buildResourcePolicyFile(profileFile: string): string {
  return path.join(path.dirname(profileFile), BUILD_RESOURCE_POLICY_FILE);
}

/**
 * A node that declares nothing gets no policy; a node that declares something
 * unreadable gets an error rather than silence, because a malformed budget and
 * an absent one mean opposite things to whoever is about to build.
 */
export async function readBuildResourcePolicy(
  profileFile: string,
): Promise<BuildResourcePolicy | null> {
  const file = buildResourcePolicyFile(profileFile);
  const contents = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (contents === null) return null;
  return BuildResourcePolicySchema.parse(JSON.parse(contents));
}

/**
 * What must be free for a build of this class to start.
 *
 * The class is not decoration here: `MemoryMax` on the scope is the class
 * ceiling, so a command in a 256 MiB class cannot reach the node ceiling even
 * if the whole machine is idle. Asking it to wait for the node number was
 * asking for memory it is forbidden to use — one mechanism answering the same
 * question two different ways. Measured at a consumer over three production
 * releases: sixteen to eighteen of twenty-three commands queued behind a floor
 * none of them could spend, 127, 278 and 169 seconds of waiting, the longest
 * single wait 42 seconds.
 *
 * The safety property is unchanged, because it was never about the ceiling: a
 * build is admitted only when the node keeps its serving reserve. What moves is
 * the build half of the sum, from "the heaviest build this node allows" to
 * "the heaviest build THIS command allows" — and a declared entry requirement
 * below the ceiling still caps it, so an operator who deliberately overcommits
 * keeps that intent.
 */
export function buildAdmissionFloorMb(
  policy: BuildResourcePolicy,
  resource: { memoryMb: number },
): number {
  const nodeEntry = policy.admitMemoryMb ?? policy.memoryMb;
  return Math.min(resource.memoryMb, nodeEntry) + policy.servingMemoryMb;
}

/**
 * How far a running build may exceed what was reserved for it to start.
 *
 * Zero unless the node deliberately declared an entry requirement below its
 * ceiling. Reported rather than inferred, because an operator reading a
 * refusal needs to know whether the serving reserve is a floor or a target.
 */
export function buildOvercommitMb(policy: BuildResourcePolicy): number {
  return policy.memoryMb - (policy.admitMemoryMb ?? policy.memoryMb);
}
