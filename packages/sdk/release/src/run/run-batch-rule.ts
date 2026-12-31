import type { Actor } from '../../../src/actor.ts';
import { repositoryAt } from '../../../src/run-repository.ts';
import { readRunWaiters } from './admission-queue.ts';
import {
  type BatchSession,
  isLeadOf,
  type RunBatch,
  readRunBatches,
} from './run-batch.ts';
import { batchChecksGoOn, describeBatchChecks } from './run-batch-checks.ts';
import { readRunCwd } from './run-cwd.ts';
import { activeRunRaises, raiseCovering, readRunRaises } from './run-raises.ts';

/** What the rule asks of a run that wants a place. */
export interface BatchedRun {
  readonly label: string;
  readonly project: string | null;
  /** The repository of the directory it was started in; `null` where no passport names one. */
  readonly repository: string | null;
  readonly by: BatchSession;
}

/** Who asks: a person in a terminal is nobody's session, and one that says nothing of itself is unknown. */
export const batchSessionOf = (
  actor: Actor | null,
  environment: Readonly<Record<string, string | undefined>>,
): BatchSession => ({
  address: actor?.kind === 'agent' ? actor.address : null,
  sessionId: environment.STITCHMUX_SESSION_ID?.trim() || null,
  isPerson: actor?.kind === 'human',
});

/** The batch a run belongs to: by its repository, and by its project when its directory names none. */
const batchOf = (
  batches: readonly RunBatch[],
  run: Pick<BatchedRun, 'repository' | 'project'>,
): RunBatch | null =>
  batches.find((batch) =>
    run.repository === null
      ? run.project !== null && batch.project === run.project
      : batch.repository === run.repository,
  ) ?? null;

/** Why a run of an open batch gets no place, or `null`: only its lead starts what takes one. */
function leadOnlyRefusal(batch: RunBatch | null, run: BatchedRun): string | null {
  if (batch === null || run.by.isPerson || batch.openToAll.includes(run.label))
    return null;
  if (isLeadOf(batch, run.by)) return null;
  const who = run.by.address ?? 'a session that does not say who it is';
  const open =
    batch.openToAll.length === 0
      ? ''
      : ` Open to every session: ${batch.openToAll.join(', ')}.`;
  const where = batch.list === null ? 'the list of the batch' : batch.list;
  return (
    `run-batch-lead-only: ${batch.repository} is written by several sessions, and only ${batch.lead.address} starts what takes a place; this run is of ${who}. ` +
    `Run the test and the types of your own files without a place.${open} ` +
    `Write what has to be checked into ${where}: the lead checks everything in one run`
  );
}

interface Standing {
  readonly waitId: string;
  readonly pid: number;
  readonly label: string;
  readonly project: string | null;
  readonly waitingSince: string;
}

/** The earlier run of the same label and repository that still waits: it reads the sources when it starts. */
async function sameThatWaits(
  stateRoot: string,
  run: BatchedRun,
  waitId: string | undefined,
): Promise<Standing | null> {
  const same: Standing[] = [];
  for (const waiter of await readRunWaiters(stateRoot)) {
    if (waiter.label !== run.label) continue;
    const cwd = await readRunCwd(stateRoot, waiter.waitId);
    const repository = cwd === null ? null : await repositoryAt(cwd);
    if (
      repository === null ? waiter.project === run.project : repository === run.repository
    )
      same.push(waiter);
  }
  const [first] = same.sort(
    (left, right) =>
      left.waitingSince.localeCompare(right.waitingSince) ||
      left.waitId.localeCompare(right.waitId),
  );
  return first === undefined || first.waitId === waitId ? null : first;
}

/** Whether a person put this run, or its project, first: such a one waits for nobody's checks. */
async function isRaised(
  stateRoot: string,
  waitId: string | undefined,
  project: string | null,
): Promise<boolean> {
  const active = activeRunRaises(await readRunRaises(stateRoot), new Date());
  return raiseCovering(active, { waitId: waitId ?? '', project }) !== null;
}

/** What the batches of a node say to a run that asks for a place. */
export type BatchVerdict =
  | { readonly status: 'refused'; readonly message: string }
  /** The common checks of another repository go on, and it starts after them. */
  | { readonly status: 'waits'; readonly batch: RunBatch; readonly message: string }
  /** It asks as always; `check` is the batch whose common check it is. */
  | { readonly status: 'asks'; readonly check: RunBatch | null };

/**
 * Asked at each ask of a run, so one that waited before the batch was opened leaves the line too. A short
 * run of another project does not wait for the checks: it is over in minutes.
 */
export async function batchVerdict(
  stateRoot: string,
  run: {
    readonly label: string;
    readonly project: string | null;
    readonly cwd: string | null;
    readonly outOfTurn: boolean;
  },
  asks: {
    waitId: string | undefined;
    by: () => Promise<BatchSession>;
    isShort: () => Promise<boolean>;
  },
): Promise<BatchVerdict> {
  const batches = await readRunBatches(stateRoot);
  if (batches.length === 0) return { status: 'asks', check: null };
  const { label, project, cwd } = run;
  const repository = cwd === null ? null : await repositoryAt(cwd);
  const batch = batchOf(batches, { repository, project });
  if (batch === null) {
    if (run.outOfTurn || (await isRaised(stateRoot, asks.waitId, project)))
      return { status: 'asks', check: null };
    for (const other of batches)
      if ((await batchChecksGoOn(stateRoot, other)) && !(await asks.isShort()))
        return { status: 'waits', batch: other, message: describeBatchChecks(other) };
    return { status: 'asks', check: null };
  }
  if (batch.openToAll.includes(label)) return { status: 'asks', check: null };
  const batched: BatchedRun = { label, project, repository, by: await asks.by() };
  const refused = leadOnlyRefusal(batch, batched);
  if (refused !== null) return { status: 'refused', message: refused };
  const first = await sameThatWaits(stateRoot, batched, asks.waitId);
  return first === null
    ? { status: 'asks', check: batch.checks === null ? null : batch }
    : {
        status: 'refused',
        message: `run-batch-same-run-waits: "${first.label}" of ${batch.repository} waits already (PID ${first.pid}, since ${first.waitingSince}). It reads the sources when it starts, so it answers for this one too`,
      };
}
