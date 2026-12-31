import { readFileSync } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing, statOrNull } from '../../../src/fs-presence.ts';
import { createPathWatch } from '../../../src/path-watch.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { RunCacheAccessSchema, RunDiskReservationSchema } from './admission-disk.ts';
import { RunBudgetSchema } from './envelope-contract.ts';
import { RunWorkloadError } from './workload/errors.ts';
import { RunWorkloadScopeSchema } from './workload/scope.ts';

/**
 * The count that was declared and never enforced.
 *
 * `resolveRunEnvelope` checks that `budget × concurrentRuns` fits inside the
 * share of the machine a node says runs may take. That is a check on a policy
 * for self-consistency, and it was the only thing standing behind the number:
 * every run that asked got its own correct budget, nothing counted them, and
 * the third, fourth and tenth simultaneous run started exactly as happily as
 * the first. Together they took whatever they took.
 *
 * Which is the state the whole envelope exists to prevent, now with a file on
 * disk asserting otherwise — worse than no policy, because a policy nobody
 * enforces is read as one that is enforced.
 *
 * So a run asks the node for a place and is told no when there is none. The
 * registry is the node's, under the node's lock, beside the reservations: the
 * same authority that says which port a deployment holds says how many runs the
 * machine is holding.
 */
export const RunAdmissionSchema = z
  .strictObject({
    admissionId: z.uuid(),
    /** The process holding this place, so a dead one can be reclaimed. */
    pid: z.number().int().positive(),
    /** What the run is, in the operator's words rather than the scheduler's. */
    label: z.string().min(1),
    admittedAt: UtcInstantSchema,
    process: ProcessInstanceSchema,
    workload: RunWorkloadScopeSchema.optional(),
    disk: RunDiskReservationSchema.optional(),
    cache: RunCacheAccessSchema.optional(),
    budget: RunBudgetSchema.optional(),
  })
  .refine(
    (entry) => (!entry.disk && !entry.cache) || entry.workload !== undefined,
    'resource leases require a verifiable workload scope',
  )
  .refine(
    (entry) => !entry.cache || entry.cache.filesystem === entry.disk?.filesystem,
    'cache access requires a reservation on the same filesystem',
  );
export type RunAdmission = z.infer<typeof RunAdmissionSchema>;

const RunAdmissionRegistrySchema = z
  .strictObject({
    schema: z.literal('run-admissions/v2'),
    admissions: z.array(RunAdmissionSchema),
  })
  .refine(
    (value) =>
      new Set(value.admissions.map((entry) => entry.admissionId)).size ===
      value.admissions.length,
    'run admission tokens must be unique',
  );
export type RunAdmissionRegistry = z.infer<typeof RunAdmissionRegistrySchema>;

/** The line of waiting runs (`admission-queue.ts`): a run that leaves it may leave its turn to the next one. */
export const runQueueFile = (stateRoot: string): string =>
  path.join(stateRoot, 'run-queue.json');

/** The places and the line as they are written now, for `untilPlacesChange`. */
export async function placesAsWritten(stateRoot: string): Promise<string> {
  const files = [runAdmissionsFile(stateRoot), runQueueFile(stateRoot)];
  const facts = await Promise.all(files.map(statOrNull));
  return facts.map((one) => (one ? `${one.ino} ${one.mtimeMs}` : '')).join();
}

/**
 * Wait so long, or until somebody took a place, gave one back or left the line since `since`. Whoever writes the
 * places wakes the run, and nothing is looked at by the clock.
 */
export async function untilPlacesChange(
  stateRoot: string,
  ms: number,
  signal?: AbortSignal,
  since?: string,
): Promise<void> {
  const over = new AbortController();
  const changed = Promise.withResolvers<void>();
  let before = since;
  const look = async (): Promise<void> => {
    const now = await placesAsWritten(stateRoot);
    before ??= now;
    if (now !== before) changed.resolve();
  };
  const watch = createPathWatch(() => void look().catch(changed.reject));
  try {
    await watch
      .update([{ path: runAdmissionsFile(stateRoot) }, { path: runQueueFile(stateRoot) }])
      // tolerates: a machine that has no watch left to give; the pause then lasts its whole time.
      .catch(() => undefined);
    await look();
    const until = signal ? AbortSignal.any([signal, over.signal]) : over.signal;
    await Promise.race([changed.promise, sleepAbortable(ms, until)]);
  } finally {
    over.abort();
    watch.close();
  }
}

export function runAdmissionsFile(stateRoot: string): string {
  return path.join(stateRoot, 'run-admissions.json');
}

/**
 * The registry a file holds. Bytes that do not parse or do not fit the schema are unreadable
 * (with the parser's own failure as the cause); a v1 registry that still lists participants
 * is a migration the operator must finish, a different refusal reached without a catch.
 */
function parseRegistry(raw: string, file: string): RunAdmissionRegistry {
  const unreadable = (cause: unknown) =>
    new RunWorkloadError(
      'run-admissions-unreadable',
      `${file} does not parse, so this node cannot say how many runs it is holding`,
      { cause },
    );
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (cause) {
    throw unreadable(cause);
  }
  const prior = z
    .strictObject({
      schema: z.literal('run-admissions/v1'),
      admissions: z.array(
        z.strictObject({
          pid: z.number().int().positive(),
          label: z.string().min(1),
          admittedAt: UtcInstantSchema,
        }),
      ),
    })
    .safeParse(value);
  if (prior.success) {
    if (prior.data.admissions.length > 0)
      throw new RunWorkloadError(
        'run-admissions-migration-required',
        'drain v1 participants before v2 admission',
      );
    return { schema: 'run-admissions/v2', admissions: [] };
  }
  const parsed = RunAdmissionRegistrySchema.safeParse(value);
  if (!parsed.success) throw unreadable(parsed.error);
  return parsed.data;
}

/** The bytes of the registry, or `null` on a node without one. */
function readRegistryText(stateRoot: string): string | null {
  // Synchronous: the node event indexer reads it every two seconds, and a pool round trip costs more.
  try {
    return readFileSync(runAdmissionsFile(stateRoot), 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw new RunWorkloadError('run-admissions-unreadable', 'registry IO failed', {
      cause: error,
    });
  }
}

/**
 * Keep who holds a place. Called under the admission lock, by every attempt of every run that waits, and most of them
 * change nobody. The same registry is not written again: thirty waiting runs rewrote it six times a second, and each
 * time every reader that watches it read the whole queue.
 */
export async function writeRunAdmissions(
  stateRoot: string,
  admissions: readonly RunAdmission[],
): Promise<void> {
  const file = runAdmissionsFile(stateRoot);
  const text = `${JSON.stringify(
    RunAdmissionRegistrySchema.parse({
      schema: 'run-admissions/v2',
      admissions: [...admissions].sort(
        (left, right) =>
          left.pid - right.pid || left.admissionId.localeCompare(right.admissionId),
      ),
    }),
    null,
    2,
  )}\n`;
  if (readRegistryText(stateRoot) === text) return;
  await mkdirExactMode(path.dirname(file), { mode: 0o750, recursive: true });
  /*
   * Written beside and renamed over, never rewritten in place. Runs of two users
   * share an admission root — root's own gates and the release's unprivileged
   * ones — and a file rewritten in place belongs to whoever created it: the
   * release's gates were refused with EACCES on a registry root had written.
   * A rename needs the directory, which the operator grants to both.
   */
  await writeFileAtomic(file, text, { mode: 0o640, durability: 'directory' });
}

/** The living and the dead of the registry, as written; a node without one holds nobody. */
export async function readRunAdmissions(
  stateRoot: string,
): Promise<RunAdmissionRegistry> {
  const raw = readRegistryText(stateRoot);
  if (raw === null) return { schema: 'run-admissions/v2', admissions: [] };
  /*
   * A damaged registry is not an empty one, and reading it as empty would admit
   * every run on the machine at once — the exact state this exists to prevent,
   * reached through the failure of the thing preventing it. Unparseable bytes
   * and bytes that parse into the wrong shape are the same fact here.
   */
  return parseRegistry(raw, runAdmissionsFile(stateRoot));
}
