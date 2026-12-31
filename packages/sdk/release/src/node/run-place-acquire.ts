import os from 'node:os';
import path from 'node:path';
import type { Actor } from '../../../src/actor.ts';
import type {
  RunProgressKind,
  RunProgressVisibility,
} from '../../../src/run-progress-contract.ts';
import type { OutOfTurnGrant, OutOfTurnWord, RunTime } from '../../../src/run-times.ts';
import { operatorLine } from '../engine/command-output.ts';
import { errorRecordText } from '../engine/error-record.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { measureReleaseHeadroom } from '../release/headroom.ts';
import {
  admitRun,
  describeRunAdmission,
  type RunAdmissionOutcome,
} from '../run/admission.ts';
import { MACHINE_BUSY, START_GAP } from '../run/admission-place.ts';
import { describeRunEnvelope } from '../run/envelope.ts';
import { resolveVerifiedRunLauncher } from '../run/launcher-origin.ts';
import { memoryShortage } from '../run/memory-turn.ts';
import { createOutsideNames } from '../run/outside-queue-names.ts';
import { batchSessionOf } from '../run/run-batch-rule.ts';
import { resolveRunCwd } from '../run/run-cwd.ts';
import {
  firstAndMoreTasks,
  NO_RUN_STEPS,
  type RunDescription,
  type RunSteps,
  type RunTasks,
  runTaskList,
  writeRunDescription,
} from '../run/run-description.ts';
import { resolveRunActor, runInitiatorOf } from '../run/run-origin.ts';
import { repeatKeyOf } from '../run/run-supersede.ts';
import { createWaitLog, type WaitsOn, waitsOnMemory } from '../run/run-waits.ts';
import { measureAvailableMemory, ownCgroup } from '../system/cgroup-memory.ts';
import { processTreeMemoryBytes } from '../system/process-tree-memory.ts';
import type { CommandRest } from './command-rest.ts';
import type { HeldNodeRun, HeldQueueRun } from './held-run.ts';
import {
  heavyShortRun,
  type KnownRun,
  knownRun,
  neededMemory,
  promisedBudget,
} from './known-run.ts';
import { machineOverload } from './machine-overload.ts';
import type { ReleaseMemoryPauseRestoreOptions } from './memory/pause-restore.ts';
import {
  admitRunPlaceHeadroom,
  type RunPlaceHeadroomDeps,
} from './memory/run-headroom.ts';
import { RELEASE_MEMORY_PAUSES } from './memory/stand-pause.ts';
import { createBatchAsker } from './run-batch-ask.ts';
import {
  admissionWaitsOut,
  type BusyAttempt,
  describeAdmissionLockBusy,
  type NodeRunWait,
  standInNodeLine,
} from './run-line.ts';
import { runTreeLimit } from './run-memory-guard.ts';
import { combineFailure } from './run-place-scope.ts';
import {
  deliveryLimitMs,
  enterNodeRunQueue,
  nodeRunAdmission,
  nodeRunEnvelope,
  readNodeRunPolicy,
} from './run-policy.ts';
import { readNodeRunQueuePolicy } from './run-queue-policy.ts';
import { readNodeSettings } from './settings/node-settings.ts';
import { NodeStateLockTimeoutError } from './state-lock.ts';

export type NodeRunPlace =
  | { status: 'refused'; message: string }
  /** The node declares no envelope: there is no number to enforce, so the run is not bounded. */
  | { status: 'unmanaged' }
  | {
      status: 'granted';
      /** Cgroup-backed run identity on Linux envelope nodes, or `null` on queue-only hosts. */
      held: HeldNodeRun | null;
      /** Queue-only (non-cgroup) run identity forwarded for re-entrant nested runs. */
      queueHeld?: HeldQueueRun;
      /** The command prefix that opens the scope; empty when inside a scope or on queue-only hosts. */
      wrapper: readonly string[];
      /** The scope's `MemoryMax`, or `null` on queue-only hosts without cgroup limits. */
      memoryMb: number | null;
      /** The most the processes of the run may hold on a Mac, where no scope limits them (`run-memory-guard.ts`). */
      treeLimitBytes?: number;
      /** How much of the room for compressed memory was taken as it was given its place; `null`: could not be measured. */
      compressorShare?: number | null;
      /** The admission identifier of the granted place, when admitted through the node registry. */
      admissionId?: string;
      /** Where executors inside this run publish live progress (`<stateRoot>/run-progress`). */
      progressRoot?: string;
      /** File/directory visibility for progress written inside this run (`group` or `private`). */
      progressVisibility?: RunProgressVisibility;
      /** The project attributed to this place, forwarded to executors inside it. */
      project?: string | null;
      /** Structured actor resolved once for this place, forwarded via `DEVKIT_RUN_PROGRESS_ACTOR`. */
      actor?: Actor | null;
      /** The word it was given out of turn by. */
      outOfTurn?: OutOfTurnGrant | null;
      /** It has the place kept for short runs. */
      shortPlace?: boolean;
      /** It has the place of the resource it needs, and no ordinary one. */
      resourcePlace?: boolean;
      /** What it waited for until it got this place. */
      waited?: RunTime['waited'];
      /** The lock files of the shared resources of the node (`resource-locks`). */
      resourceLocks?: Readonly<Record<string, string>>;
      /** What the run is for and will do, as it was said last while it waited. */
      description?: RunDescription;
      release: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void>;
    };

/**
 * The headroom a run asks for, unless the run was started inside a scope someone opened for it
 * (`wrapper` empty). Only a release transaction opens one around its gates, and it admitted
 * the release by memory itself, pausing the node's stands when short: a second measurement here
 * could only refuse, never free anything.
 */
export async function nodeRunHeadroomRefusal(
  envelope: { readonly wrapper: readonly string[] },
  measure: () => Promise<string | null>,
): Promise<string | null> {
  return envelope.wrapper.length === 0 ? null : await measure();
}

/**
 * How long a run that found the place taken stands in line, and where it says so.
 *
 * Without this a taken place is a refusal at once, naming who holds it: an agent that needs the
 * answer now learns in a second that the node is busy and with what. With it the run asks again
 * until the place is free or the time is out, and says whom it is waiting for whenever that
 * changes and once a minute, so a queue never looks like a hang.
 */
/** One ask: a refusal that waiting can outlast (`busy`), one it cannot, or the place. */
type PlaceAttempt =
  | Exclude<NodeRunPlace, { status: 'granted' }>
  | (Extract<NodeRunPlace, { status: 'granted' }> & {
      /** Write what the run says of itself beside its place, for whoever reads the queue. */
      describe?: (description: RunDescription) => Promise<void>;
    })
  | BusyAttempt;

const busyPlace = (
  message: string,
  waitsFor?: string,
  waitsOn?: WaitsOn,
): BusyAttempt => ({
  status: 'busy',
  message,
  ...(waitsFor === undefined ? {} : { waitsFor }),
  ...(waitsOn === undefined ? {} : { waitsOn }),
});

/** An admission the run waits out, or the refusal it ends with. */
async function refusedPlace(
  admission: Extract<RunAdmissionOutcome, { status: 'refused' }>,
  nameOutside: (() => Promise<string>) | undefined,
): Promise<BusyAttempt | { status: 'refused'; message: string }> {
  const message = describeRunAdmission(admission);
  if (!admissionWaitsOut(admission.reason)) return { status: 'refused', message };
  /* The load moves with every ask, so the wait is said again by the reason and not by the figure. */
  const byLoad = admission.reason === MACHINE_BUSY;
  return {
    ...busyPlace(
      byLoad ? `${message}${(await nameOutside?.()) ?? ''}` : message,
      byLoad || admission.reason === START_GAP ? admission.reason : undefined,
    ),
    ...(admission.behindRaised ? { behindRaised: true } : {}),
    ...(admission.waitsOn ? { waitsOn: admission.waitsOn } : {}),
  };
}

type AskingRun = Pick<
  Parameters<typeof askForNodeRunPlace>[0],
  'needs' | 'outOfTurn' | 'deliveries'
>;

/** Whether the run takes the place of the resource it needs; one out of turn starts by its word instead. */
const takesResourcePlace = (
  known: KnownRun | undefined,
  { needs = [], outOfTurn }: AskingRun,
): boolean => known?.light === true && needs.length > 0 && outOfTurn === undefined;

const isShort = (known: KnownRun | undefined): known is KnownRun =>
  known !== undefined && known.whyLong === null;

/** What a short run asks with: a heavy one goes first in the line, and takes an ordinary place. */
const shortRequest = (known: KnownRun | undefined, asking: AskingRun) =>
  isShort(known) && !asking.outOfTurn
    ? {
        short: {
          places: known.shortPlaces,
          whyOrdinary: heavyShortRun(known, asking.needs ?? []),
        },
      }
    : {};

/** How long it usually takes, which place it takes and what it delivers, as the line and the place say it. */
const expectedOf = (known: KnownRun | undefined, asking: AskingRun) =>
  known || asking.deliveries
    ? {
        expected: {
          usualMs: known?.usualMs ?? null,
          short: isShort(known),
          whyLong: known?.whyLong ?? null,
          resourcePlace: takesResourcePlace(known, asking),
          deliveries: [...(asking.deliveries ?? [])],
        },
      }
    : {};

const withRuntime = (runtimeMaxSeconds?: number) =>
  runtimeMaxSeconds === undefined ? {} : { runtimeMaxSeconds };

/** The place on a node without budgets: the queue alone admits the run, and nothing bounds it. */
async function askOnQueueNode(
  input: Parameters<typeof askForNodeRunPlace>[0],
  queuePolicy: NonNullable<Awaited<ReturnType<typeof readNodeRunQueuePolicy>>>,
): Promise<PlaceAttempt> {
  const { outOfTurn, memoryMb } = input;
  if (outOfTurn && memoryMb === undefined)
    return {
      status: 'refused',
      message:
        'run-out-of-turn-memory-unknown: this node does not know what a run needs; name it with --memory-mb, and the run starts beside the others when it fits',
    };
  const project = input.project ?? null;
  const launchedBy = await resolveVerifiedRunLauncher({ project });
  const actor =
    input.actor !== undefined
      ? input.actor
      : input.loadActor
        ? await input.loadActor()
        : await resolveRunActor();
  const known = await input.loadKnown?.(queuePolicy);
  const resourceLocks = readNodeSettings(
    queuePolicy.policyDirectory,
    (all) => all['resource-locks'],
  );
  const treeLimitBytes = runTreeLimit({
    limitGib: readNodeSettings(
      queuePolicy.policyDirectory,
      (all) => all['run-memory-limit'],
    ),
    memoryMb,
  });
  const machine = machineOverload(queuePolicy, input.onUnmeasured);
  const available = async (): Promise<number | null> => {
    try {
      return await measureAvailableMemory();
    } catch (error) {
      input.onUnmeasured?.(
        'memory',
        `the memory of this machine could not be measured, so it holds no run back: ${errorRecordText(error)}`,
      );
      return null;
    }
  };
  const measureHeld = async (pids: ReadonlySet<number>) => {
    try {
      return await processTreeMemoryBytes(pids);
    } catch (error) {
      input.onUnmeasured?.(
        'held memory',
        `what the runs that work hold could not be measured, so nothing is kept free for them: ${errorRecordText(error)}`,
      );
      return null;
    }
  };
  const needed = neededMemory({ memory: known?.memory ?? null, memoryMb });
  let admission: Awaited<ReturnType<typeof admitRun>>;
  try {
    admission = await admitRun({
      ...expectedOf(known, input),
      ...machine.limits,
      needsFree: { ...needed, available, measureHeld },
      deliveryLimitMs: deliveryLimitMs(queuePolicy.policyDirectory),
      ...shortRequest(known, input),
      stateRoot: queuePolicy.stateRoot,
      concurrentRuns: queuePolicy.concurrentRuns,
      label: input.label,
      numbered: { visibility: queuePolicy.visibility },
      project,
      ...(input.cwd ? { cwd: input.cwd } : {}),
      holderLease: true,
      ...(input.waitId === undefined ? {} : { waitId: input.waitId }),
      ...(launchedBy ? { launchedBy } : {}),
      initiator: runInitiatorOf(launchedBy),
      actor,
      ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
      resourceLocks,
      ...(outOfTurn && memoryMb !== undefined
        ? {
            outOfTurn: {
              word: outOfTurn,
              memory: {
                bytes: memoryMb * 1_024 * 1_024,
                measureAvailableBytes: () => measureAvailableMemory(),
              },
            },
          }
        : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.task ? { task: input.task } : {}),
      ...(input.lockWaitMs === undefined ? {} : { waitMs: input.lockWaitMs }),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    if (
      error instanceof NodeStateLockTimeoutError &&
      error.lockName === 'run-admissions'
    ) {
      return busyPlace(describeAdmissionLockBusy(error), 'run-admission-lock-busy');
    }
    throw error;
  }
  if (admission.status === 'refused') {
    const refused = await refusedPlace(admission, input.nameOutside);
    if (
      refused.status !== 'busy' ||
      admission.reason === MACHINE_BUSY ||
      admission.reason === START_GAP ||
      input.waitId !== undefined
    )
      return refused;
    /* Said as the wait begins and not once its turn has come: a wrong number is named anew while others work. */
    const short = memoryShortage(needed, await available());
    return short === null
      ? refused
      : {
          ...refused,
          message: `${refused.message} Then ${short}`,
          waitsFor: refused.waitsFor ?? refused.message,
        };
  }
  input.report(`→ run queue: ${describeRunAdmission(admission)} (no cgroup limits)`);
  const compressorShare = machine.compressorShare();
  return {
    status: 'granted',
    held: null,
    queueHeld: {
      schema: 'held-queue-run/v1',
      admissionId: admission.admissionId,
      stateRoot: queuePolicy.stateRoot,
      ownerPid: process.pid,
    },
    wrapper: [],
    memoryMb: null,
    ...(treeLimitBytes === null ? {} : { treeLimitBytes }),
    ...(compressorShare === undefined ? {} : { compressorShare }),
    admissionId: admission.admissionId,
    progressRoot: path.join(queuePolicy.stateRoot, 'run-progress'),
    progressVisibility: queuePolicy.visibility,
    project,
    actor,
    outOfTurn: admission.outOfTurn,
    shortPlace: admission.shortPlace,
    resourcePlace: admission.resourcePlace,
    resourceLocks,
    describe: (description) =>
      writeRunDescription(queuePolicy.stateRoot, admission.admissionId, description),
    release: () => admission.release(),
  };
}

async function askForNodeRunPlace(input: {
  label: string;
  runtimeMaxSeconds?: number;
  cpuWeight?: number;
  memoryMb?: number;
  unit?: string;
  onScope?: (scope: { unit: string; manager: 'user' | 'system' }) => void;
  /** This run's entry in the node's line, once it stands in it. */
  waitId?: string;
  /** `caller`: the caller judges the machine's memory itself, after it has the place. */
  headroom?: 'caller';
  /** Test overrides for headroom measurement and stand pausing inside `askForNodeRunPlace`. */
  headroomDeps?: RunPlaceHeadroomDeps;
  /** The project the place is given for, written beside the admission for observers. */
  project?: string | null;
  /** Working directory (checkout root) the run was started in. */
  cwd?: string | null;
  /** Typed workload kind (`gate`, `build`, `test`, `acceptance`, `verify`, `quality`, `release`). */
  kind?: RunProgressKind | null;
  task?: string | null;
  /** Structured actor override; resolved once via `resolveActorAsync()` by default. */
  actor?: Actor | null;
  /** The word the run asks to start out of turn by (`devkit run --out-of-turn`). */
  outOfTurn?: OutOfTurnWord;
  /** Shared resources the run declares with `--needs`. */
  needs?: readonly string[];
  /** The deliveries it names, by id. */
  deliveries?: readonly string[];
  /** What its earlier runs say of it (`knownRun`), asked where the runs are kept. */
  loadKnown?: (node: { stateRoot: string; policyDirectory: string }) => Promise<KnownRun>;
  /** Lazy memoized actor resolver shared across queue entry and poll retries. */
  loadActor?: () => Promise<Actor | null>;
  /** Optional profile file override; defaults to the host's ambient node profile. */
  profileFile?: string;
  /** The heavy work outside the queue, for a run that waits for the machine (`createOutsideNames`). */
  nameOutside?: () => Promise<string>;
  /** Told what of the machine could not be measured, at every ask. */
  onUnmeasured?: (what: string, detail: string) => void;
  /** Lock-acquisition wait cap for this ask, bounded by the remaining `--wait` budget. */
  lockWaitMs?: number;
  signal?: AbortSignal;
  report: (line: string) => void;
}): Promise<PlaceAttempt> {
  const envelope = await nodeRunEnvelope(input.profileFile, {
    ...withRuntime(input.runtimeMaxSeconds),
    ...(input.cpuWeight === undefined ? {} : { cpuWeight: input.cpuWeight }),
    ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
    ...(input.unit === undefined ? {} : { unit: input.unit }),
  });
  if (envelope === null) {
    const queuePolicy = await readNodeRunQueuePolicy(input.profileFile);
    if (queuePolicy === null) return { status: 'unmanaged' };
    return askOnQueueNode(input, queuePolicy);
  }
  /* A node that cannot hold a run to its declared budget does not run it anyway. */
  if (envelope.status === 'refused')
    return { status: 'refused', message: describeRunEnvelope(envelope) };
  input.onScope?.({ unit: envelope.unit, manager: envelope.manager });
  /*
   * The place before the memory: a node whose place is held is short of memory because of the run
   * that holds it, and a refusal that names that run is the one a reader can act on.
   */
  let admission: Awaited<ReturnType<typeof nodeRunAdmission>>;
  const actor =
    input.actor !== undefined
      ? input.actor
      : input.loadActor
        ? await input.loadActor()
        : await resolveRunActor();
  const node = await readNodeRunPolicy(input.profileFile);
  const known = node === null ? undefined : await input.loadKnown?.(node);
  const startsBeside =
    shortRequest(known, input).short?.whyOrdinary === null ||
    takesResourcePlace(known, input);
  const promised = promisedBudget(
    startsBeside && known !== undefined ? known : null,
    envelope.budget,
    input.memoryMb,
  );
  try {
    admission = await nodeRunAdmission({
      label: input.label,
      numbered: true,
      envelope,
      promised,
      ...expectedOf(known, input),
      ...shortRequest(known, input),
      ...(input.onUnmeasured ? { onUnmeasured: input.onUnmeasured } : {}),
      ...(input.profileFile === undefined ? {} : { profileFile: input.profileFile }),
      ...(input.project === undefined ? {} : { project: input.project }),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.task ? { task: input.task } : {}),
      ...(actor === undefined ? {} : { actor }),
      ...(input.outOfTurn ? { outOfTurn: input.outOfTurn } : {}),
      ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
      ...(input.waitId === undefined ? {} : { waitId: input.waitId }),
      ...(input.lockWaitMs === undefined ? {} : { waitMs: input.lockWaitMs }),
      ...(input.signal ? { signal: input.signal } : {}),
    });
  } catch (error) {
    if (
      error instanceof NodeStateLockTimeoutError &&
      error.lockName === 'run-admissions'
    ) {
      return busyPlace(describeAdmissionLockBusy(error), 'run-admission-lock-busy');
    }
    throw error;
  }
  if (admission?.status === 'refused') return refusedPlace(admission, input.nameOutside);
  const stateRoot = node?.stateRoot ?? null;
  let restoreStands: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void> =
    async () => {};
  if (input.headroom !== 'caller' && envelope.wrapper.length > 0) {
    let outcome: Awaited<ReturnType<typeof admitRunPlaceHeadroom>>;
    try {
      const slice = node?.policy.placement?.slice;
      outcome = await admitRunPlaceHeadroom({
        budget: promised,
        policyDirectory: node?.policyDirectory ?? os.tmpdir(),
        recordsDirectory: path.join(stateRoot ?? os.tmpdir(), RELEASE_MEMORY_PAUSES),
        otherRunsActive: (admission?.held ?? 0) > 1,
        report: input.report,
        measure: () =>
          measureReleaseHeadroom(os.tmpdir(), slice ? { slice, own: ownCgroup() } : {}),
        runContext: {
          admissionId: admission?.admissionId ?? null,
          label: input.label,
          project: input.project ?? null,
          kind: input.kind ?? null,
        },
        ...(input.signal ? { signal: input.signal } : {}),
        deps: {
          ...input.headroomDeps,
          /* Nobody's stand is stopped for a run beside the ordinary places: it waits for memory instead. */
          ...(admission?.shortPlace || admission?.resourcePlace
            ? { readMemory: () => null }
            : {}),
        },
      });
    } catch (error) {
      /* The place was taken to ask about memory; a question that failed gives the place back. */
      await admission?.release?.({ unstarted: true }).catch((releaseError: unknown) => {
        throw combineFailure(error, releaseError, 'The run place was not given back');
      });
      throw error;
    }
    if (outcome.status !== 'admitted') {
      /* Memory other runs use is given back when they end, so a run waits for it as for the place. */
      const waitsOn = await waitsOnMemory(stateRoot, admission?.admissionId);
      await admission?.release?.({ unstarted: true });
      return outcome.status === 'busy'
        ? busyPlace(outcome.message, outcome.waitsFor, waitsOn)
        : { status: 'refused', message: outcome.message };
    }
    restoreStands = outcome.restore;
  }
  input.report(`→ ${describeRunEnvelope(envelope)}`);
  if (admission) input.report(`→ ${describeRunAdmission(admission)}`);
  return {
    status: 'granted',
    held: {
      unit: envelope.unit,
      manager: envelope.manager,
      scratchBytes: envelope.budget.scratchMb * 1_024 * 1_024,
      cpuPercent: envelope.budget.cpuPercent,
    },
    wrapper: envelope.wrapper,
    memoryMb: envelope.budget.memoryMb,
    ...(admission ? { admissionId: admission.admissionId } : {}),
    ...(admission && node
      ? {
          describe: (description: RunDescription) =>
            writeRunDescription(
              node.policy.admissionRoot ?? node.stateRoot,
              admission.admissionId,
              description,
            ),
        }
      : {}),
    ...(stateRoot ? { progressRoot: path.join(stateRoot, 'run-progress') } : {}),
    project: input.project ?? null,
    actor,
    outOfTurn: admission?.outOfTurn ?? null,
    shortPlace: admission?.shortPlace ?? false,
    resourcePlace: admission?.resourcePlace ?? false,
    ...(node === null
      ? {}
      : {
          resourceLocks: readNodeSettings(
            node.policyDirectory,
            (all) => all['resource-locks'],
          ),
        }),
    release: async (options) => {
      let restoreError: unknown;
      let releaseError: unknown;
      try {
        await restoreStands(options);
      } catch (error) {
        restoreError = error;
      }
      if (admission) {
        try {
          await admission.release();
        } catch (error) {
          releaseError = error;
        }
      }
      if (restoreError !== undefined && releaseError !== undefined) {
        throw combineFailure(
          restoreError,
          releaseError,
          'The run place was not given back after stand restore failed',
        );
      }
      if (releaseError !== undefined) throw releaseError;
      if (restoreError !== undefined) throw restoreError;
    },
  };
}

/**
 * The place a run takes before any of its work: the envelope that sizes it, a place among the
 * runs already on this node, and the proof that the machine can hold that size.
 *
 * The envelope sizes the run and the admission counts the runs; neither asks what the machine
 * has left, so the headroom is asked too, against the budget the run has just declared for
 * itself. A run short of memory is refused and its place given back in the same step.
 */
export async function takeNodeRunPlace(input: {
  label: string;
  runtimeMaxSeconds?: number;
  cpuWeight?: number;
  memoryMb?: number;
  wait?: NodeRunWait;
  /** The project the run stands in line for, by which the node orders it; the passport of the working directory when not named. */
  project?: string | null;
  /** Working directory (checkout root) the run was started in; defaults to `process.cwd()`. */
  cwd?: string | null;
  /** Typed workload kind declared by the run. */
  kind?: RunProgressKind | null;
  /** It takes an ordinary place whatever its earlier runs were measured at (`devkit run --heavy`). */
  heavy?: boolean;
  task?: RunTasks | null;
  /** Structured actor override; resolved once via `resolveActorAsync()` by default. */
  actor?: Actor | null;
  /** The word the run asks to start out of turn by: at once, above the node's number of runs. */
  outOfTurn?: OutOfTurnWord;
  /** Shared resources the run declares with `--needs`. */
  needs?: readonly string[];
  /** The deliveries it names, by id: one that goes first puts it before the others. */
  deliveries?: readonly string[];
  /** Its parts by name, which the queue shows. */
  steps?: RunSteps;
  /** The digest of its command, by which the node knows whether it is short (`run/short-place.ts`). */
  command?: string;
  /**
   * `caller`: the place is taken without asking the machine's memory, which the caller judges
   * itself once it holds the place — a release frees memory by pausing stands, and may pause them
   * only while it holds the node.
   */
  headroom?: 'caller';
  /** Test overrides for headroom measurement and stand pausing inside `askForNodeRunPlace`. */
  headroomDeps?: RunPlaceHeadroomDeps;
  /** Optional profile file override; defaults to the host's ambient node profile. */
  profileFile?: string;
  signal?: AbortSignal;
  /** Where the lines about the envelope, the place and the queue go; standard output by default. */
  report?: (line: string) => void;
  /** The sleep of the command this process was started for, while it waits (`command-rest.ts`). */
  rest?: CommandRest;
  /** What a test replaces: one ask of the node. */
  ask?: typeof askForNodeRunPlace;
  /** What a test replaces: standing in the node's line, which readers of the registry see. */
  queue?: typeof enterNodeRunQueue;
}): Promise<NodeRunPlace> {
  /* One answer for the line and for the place, so the holder is attributed as its waiter was. */
  const cwd = resolveRunCwd(input.cwd);
  const project =
    input.project === undefined
      ? await passportProjectOf(cwd ?? process.cwd())
      : input.project;
  let actorPromise: Promise<Actor | null> | undefined;
  const loadActorOnce = (): Promise<Actor | null> => {
    actorPromise ??=
      input.actor !== undefined ? Promise.resolve(input.actor) : resolveRunActor();
    return actorPromise;
  };
  let known: Promise<KnownRun> | undefined;
  const { command, label } = input;
  const loadKnownOnce = ({
    stateRoot,
    policyDirectory,
  }: {
    stateRoot: string;
    policyDirectory: string;
  }) => {
    const { kind = null, heavy = false } = input;
    const node = { stateRoot, policyDirectory };
    known ??= knownRun({ label, project, command, cwd, kind, heavy, ...node });
    return known;
  };
  const { rest } = input;
  const slept = rest?.resumed ?? null;
  let plannedScope = slept?.state.scope ?? undefined;
  const said: RunDescription = {
    tasks: runTaskList(input.task),
    steps: input.steps ?? NO_RUN_STEPS,
  };
  const { task } = firstAndMoreTasks(input.task);
  /* What was said of the run while it stood in the line, read as it leaves it. */
  const line: { said: RunDescription | null } = { said: null };
  const waited = createWaitLog(Date.now, slept?.state.waits);
  const nameOutside = createOutsideNames({ profileFile: input.profileFile });
  const report = input.wait?.report ?? input.report ?? operatorLine;
  const unmeasured = new Set<string>();
  /* A wait asks every five seconds, and one line about it is enough. */
  const onUnmeasured = (what: string, detail: string) => {
    if (!unmeasured.has(what)) report(`→ ${detail}`);
    unmeasured.add(what);
  };
  /* A run that starts by a word asks every time: nobody else can tell when its word lets it. */
  const mayRest = rest !== undefined && input.outOfTurn === undefined;
  const batches = createBatchAsker({
    label,
    project,
    cwd,
    outOfTurn: input.outOfTurn !== undefined,
    profileFile: input.profileFile,
    by: async () => batchSessionOf(await loadActorOnce(), Bun.env),
    isShort: async (node) => isShort(await loadKnownOnce(node)),
  });
  let standing: (Awaited<ReturnType<typeof enterNodeRunQueue>> & object) | null = null;
  const noting = (own: NonNullable<typeof standing>) => {
    standing = own;
    return {
      ...own,
      leave: async () => {
        line.said = await own.leave();
      },
    };
  };
  const place = await standInNodeLine<Exclude<PlaceAttempt, BusyAttempt>>({
    ...(slept === null
      ? {}
      : { resumed: { ...slept.state, entry: noting(slept.entry) } }),
    ...(mayRest
      ? {
          rest: async ({ waitId }, { seconds, extensionMs, waitedMs, saidMs }) => {
            const lease = (await standing?.rest?.()) ?? null;
            if (lease === null) return;
            const scope = plannedScope ?? null;
            const wait = { waitId, seconds, extensionMs, waitedMs, saidMs, scope };
            await rest.sleep(
              { ...wait, waits: waited.kept() },
              lease,
              report,
              input.signal,
            );
          },
        }
      : {}),
    label: input.label,
    ...(input.wait ? { wait: input.wait } : {}),
    report: input.report ?? operatorLine,
    ...(input.signal ? { signal: input.signal } : {}),
    ask: async (waitId, lockWaitMs) => {
      const batched = await batches.ask(waitId);
      if (batched.status === 'refused') return batched;
      if (batched.status === 'waits')
        return {
          ...busyPlace(batched.message, `run-batch-checks:${batched.batch.id}`),
          behindRaised: true,
        };
      const attempt = await (input.ask ?? askForNodeRunPlace)({
        label: input.label,
        report,
        ...(waitId === undefined ? {} : { waitId }),
        project,
        cwd,
        ...(input.kind ? { kind: input.kind } : {}),
        ...(task === null ? {} : { task }),
        ...(input.outOfTurn ? { outOfTurn: input.outOfTurn } : {}),
        ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
        ...(input.deliveries ? { deliveries: input.deliveries } : {}),
        loadKnown: loadKnownOnce,
        nameOutside,
        onUnmeasured,
        ...(input.actor === undefined
          ? { loadActor: loadActorOnce }
          : { actor: input.actor }),
        ...(input.headroom ? { headroom: input.headroom } : {}),
        ...(input.headroomDeps ? { headroomDeps: input.headroomDeps } : {}),
        ...(input.profileFile === undefined ? {} : { profileFile: input.profileFile }),
        ...(lockWaitMs === undefined ? {} : { lockWaitMs }),
        ...withRuntime(input.runtimeMaxSeconds),
        ...(input.cpuWeight === undefined ? {} : { cpuWeight: input.cpuWeight }),
        ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
        ...(plannedScope === undefined ? {} : { unit: plannedScope.unit }),
        onScope: (scope) => {
          plannedScope ??= scope;
        },
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (attempt.status === 'busy') waited.waits(attempt.waitsOn);
      return attempt;
    },
    enter: async (waitSeconds, lockWaitMs) => {
      const repeatKey = repeatKeyOf({
        actor: await loadActorOnce(),
        label,
        project,
        cwd,
        command,
        needs: input.needs ?? [],
        deliveries: input.deliveries ?? [],
        environment: Bun.env,
      });
      const entry = await (input.queue ?? enterNodeRunQueue)({
        repeatKey,
        label: input.label,
        waitSeconds,
        project,
        cwd,
        ...(input.kind ? { kind: input.kind } : {}),
        ...(task === null ? {} : { task }),
        ...(input.outOfTurn ? { outOfTurn: input.outOfTurn } : batches.goesFirst()),
        ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
        description: said,
        ...expectedOf(await known, input),
        ...(input.queue === undefined
          ? { actor: await loadActorOnce() }
          : input.actor === undefined
            ? {}
            : { actor: input.actor }),
        ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
        ...(input.profileFile === undefined ? {} : { profileFile: input.profileFile }),
        ...(plannedScope === undefined ? {} : { workload: plannedScope }),
        ...(lockWaitMs === undefined ? {} : { waitMs: lockWaitMs }),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (entry === null) return null;
      for (const { pid, waitingSince } of entry.replaced ?? [])
        report(
          `→ this command waited already (PID ${pid}, since ${waitingSince}): this run takes its place in the line, and that one ends`,
        );
      return noting(entry);
    },
    refuse: (last, waited) => ({
      status: 'refused',
      message: waited === null ? last.message : `${last.message} ${waited}`,
    }),
    giveBack: async (outcome) => {
      if (outcome.status === 'granted') await outcome.release();
    },
  });
  if (place.status !== 'granted') return place;
  const { describe, ...granted } = {
    ...place,
    waited: waited.ended(),
    release: async (options?: ReleaseMemoryPauseRestoreOptions) => {
      await place.release(options);
      await batches.ended(report);
    },
  };
  const description = line.said ?? said;
  if (
    line.said !== null ||
    description.tasks.length > 1 ||
    description.steps.names.length > 0
  )
    try {
      await describe?.(description);
    } catch (error) {
      await place.release().catch((releaseError: unknown) => {
        throw combineFailure(error, releaseError, 'The run place was not given back');
      });
      throw error;
    }
  return { ...granted, description };
}
