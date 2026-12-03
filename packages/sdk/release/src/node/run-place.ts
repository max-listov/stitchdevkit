import os from 'node:os';
import path from 'node:path';
import { ambientEnvironmentWith, type CommandEnvironment } from '../../../src/index.ts';
import { NODE_RUN_ENVIRONMENT } from '../../../src/node-run-environment.ts';
import {
  formatRunProgressEnvironment,
  parseRunProgressEnvironment,
  RUN_PROGRESS_ENVIRONMENT,
  type RunProgressKind,
  type RunProgressVisibility,
} from '../../../src/run-progress-contract.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { passportProjectOf } from '../product/passport-project.ts';
import { measureReleaseHeadroom } from '../release/headroom.ts';
import { admitRun, describeRunAdmission } from '../run/admission.ts';
import { describeRunEnvelope } from '../run/envelope.ts';
import {
  describeRunScopeStop,
  type RunEnvelopeManager,
  type RunScopeStop,
  stopRunEnvelopeScope,
} from '../run/envelope-stop.ts';
import { verifyHeldQueueRun } from '../run/held-queue-run.ts';
import { resolveVerifiedRunLauncher } from '../run/launcher-origin.ts';
import { type UnmanagedNodeRun, withNamedRun } from '../run/named-run.ts';
import { runInitiatorOf } from '../run/run-origin.ts';
import { ownCgroup } from '../system/cgroup-memory.ts';
import type { RunDiskGuard } from './disk-guard.ts';
import {
  type HeldNodeRun,
  type HeldQueueRun,
  heldNodeRun,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from './held-run.ts';
import {
  describePauseInterruption,
  type ReleaseMemoryPauseRestoreOptions,
} from './memory/pause-restore.ts';
import {
  admitRunPlaceHeadroom,
  type RunPlaceHeadroomDeps,
} from './memory/run-headroom.ts';
import { RELEASE_MEMORY_PAUSES } from './memory/stand-pause.ts';
import { nodeRunDiskGuard } from './run-disk-guard.ts';
import {
  admissionWaitsOut,
  type BusyAttempt,
  type NodeRunWait,
  standInNodeLine,
} from './run-line.ts';
import {
  enterNodeRunQueue,
  nodeRunAdmission,
  nodeRunEnvelope,
  readNodeRunPolicy,
} from './run-policy.ts';
import { readNodeRunQueuePolicy } from './run-queue-policy.ts';

/**
 * One heavy run on a node is one place among its runs, one scope and one headroom check.
 *
 * A node declares how many such runs it holds at once (`concurrentRuns`) and what each may use
 * (`budget`). A run that takes its place here is counted with every other run on the node, lives
 * in a scope the node bounds, and gives the place back when its whole process tree is gone. A
 * run started beside this — a suite launched straight from a shell — is counted by nobody, and
 * two of those on one machine each read the other's load as their own failure.
 */

/** The scope a run lives in, as far as stopping it is concerned. */
export interface RunScope {
  unit: string;
  manager: RunEnvelopeManager;
}

const combineFailure = (first: unknown, second: unknown, detail: string) =>
  new AggregateError(
    [first, second],
    `${first instanceof Error ? first.message : String(first)}\n${detail}: ${second instanceof Error ? second.message : String(second)}`,
    { cause: first },
  );

/**
 * Run `action`, then stop the scope it ran in, whatever the action did.
 *
 * A scope is transient and ends when its last process leaves, so a run that
 * ends cleanly needs nothing — and a run that leaves a process behind keeps its
 * scope, its memory limit and its place among `concurrentRuns` for as long as
 * that process lives. Measured: eight such scopes lived two to three days on a
 * shared node, each holding an orphaned process supervisor. Stopping the unit by
 * name on every outcome is the same rule as removing the scratch directory on
 * every outcome, applied to the thing that scratch's processes live in.
 *
 * The action's own failure is the one that matters and is never replaced by the
 * teardown's; when both fail both travel, as `withRunScratch` does. A scope that
 * cannot be stopped fails a run that passed, because a green run that keeps a
 * scope alive is the leak this exists to end. A unit that is already gone is the
 * ordinary answer for a run that ended on its own and is not a failure.
 */
export async function stopRunScopeAfter<T>(
  scope: RunScope | null,
  action: () => Promise<T>,
  stop: (scope: RunScope) => Promise<RunScopeStop> = stopRunEnvelopeScope,
): Promise<T> {
  if (scope === null) return action();
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    outcome = { ok: true, value: await action() };
  } catch (error) {
    outcome = { ok: false, error };
  }
  const stopped = await stop(scope).catch(
    (cause: unknown): RunScopeStop => ({
      status: 'unstoppable',
      unit: scope.unit,
      detail: cause instanceof Error ? cause.message : String(cause),
    }),
  );
  if (stopped.status !== 'unstoppable') {
    if (!outcome.ok) throw outcome.error;
    return outcome.value;
  }
  const teardown = new Error(describeRunScopeStop(stopped));
  if (outcome.ok) throw teardown;
  /*
   * The message carries both, the run's own failure first: a reader of the refusal sees only the
   * message, and a release once refused with this heading alone while the run's failure named the
   * kernel killing a compiler for memory.
   */
  throw combineFailure(
    outcome.error,
    teardown,
    'The run failed and its scope could not be stopped',
  );
}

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
      /** The admission identifier of the granted place, when admitted through the node registry. */
      admissionId?: string;
      /** Where executors inside this run publish live progress (`<stateRoot>/run-progress`). */
      progressRoot?: string;
      /** File/directory visibility for progress written inside this run (`group` or `private`). */
      progressVisibility?: RunProgressVisibility;
      /** The project attributed to this place, forwarded to executors inside it. */
      project?: string | null;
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
type PlaceAttempt = NodeRunPlace | BusyAttempt;

const busyPlace = (message: string, waitsFor?: string): BusyAttempt => ({
  status: 'busy',
  message,
  ...(waitsFor === undefined ? {} : { waitsFor }),
});

const withRuntime = (runtimeMaxSeconds?: number) =>
  runtimeMaxSeconds === undefined ? {} : { runtimeMaxSeconds };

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
  /** Typed workload kind (`gate`, `build`, `test`, `acceptance`, `verify`, `quality`, `release`). */
  kind?: RunProgressKind | null;
  task?: string | null;
  /** Optional profile file override; defaults to the host's ambient node profile. */
  profileFile?: string;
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
    const queuePolicy = await readNodeRunQueuePolicy(
      input.profileFile ? { profileFile: input.profileFile } : {},
    );
    if (queuePolicy === null) return { status: 'unmanaged' };
    const project = input.project ?? null;
    const launchedBy = await resolveVerifiedRunLauncher({ project });
    const admission = await admitRun({
      stateRoot: queuePolicy.stateRoot,
      concurrentRuns: queuePolicy.concurrentRuns,
      label: input.label,
      project,
      holderLease: true,
      ...(input.waitId === undefined ? {} : { waitId: input.waitId }),
      ...(launchedBy ? { launchedBy } : {}),
      initiator: runInitiatorOf(launchedBy),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.task ? { task: input.task } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (admission.status === 'refused') {
      return admissionWaitsOut(admission.reason)
        ? busyPlace(describeRunAdmission(admission))
        : { status: 'refused', message: describeRunAdmission(admission) };
    }
    input.report(`→ run queue: ${describeRunAdmission(admission)} (no cgroup limits)`);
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
      admissionId: admission.admissionId,
      progressRoot: path.join(queuePolicy.stateRoot, 'run-progress'),
      progressVisibility: queuePolicy.visibility,
      project,
      release: admission.release,
    };
  }
  /* A node that cannot hold a run to its declared budget does not run it anyway. */
  if (envelope.status === 'refused')
    return { status: 'refused', message: describeRunEnvelope(envelope) };
  input.onScope?.({ unit: envelope.unit, manager: envelope.manager });
  /*
   * The place before the memory: a node whose place is held is short of memory because of the run
   * that holds it, and a refusal that names that run is the one a reader can act on.
   */
  const admission = await nodeRunAdmission({
    label: input.label,
    envelope,
    ...(input.profileFile === undefined ? {} : { profileFile: input.profileFile }),
    ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.task ? { task: input.task } : {}),
    ...(input.waitId === undefined ? {} : { waitId: input.waitId }),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (admission?.status === 'refused')
    return admissionWaitsOut(admission.reason)
      ? busyPlace(describeRunAdmission(admission))
      : { status: 'refused', message: describeRunAdmission(admission) };
  const policy = await readNodeRunPolicy(input.profileFile);
  const stateRoot = policy ? (policy.policy.admissionRoot ?? policy.stateRoot) : null;
  let restoreStands: (options?: ReleaseMemoryPauseRestoreOptions) => Promise<void> =
    async () => {};
  if (input.headroom !== 'caller' && envelope.wrapper.length > 0) {
    let outcome: Awaited<ReturnType<typeof admitRunPlaceHeadroom>>;
    try {
      const slice = policy?.policy.placement?.slice;
      outcome = await admitRunPlaceHeadroom({
        budget: envelope.budget,
        policyDirectory: policy?.policyDirectory ?? os.tmpdir(),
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
        ...(input.headroomDeps ? { deps: input.headroomDeps } : {}),
      });
    } catch (error) {
      /* The place was taken to ask about memory; a question that failed gives the place back. */
      await admission?.release?.().catch((releaseError: unknown) => {
        throw combineFailure(error, releaseError, 'The run place was not given back');
      });
      throw error;
    }
    if (outcome.status === 'busy') {
      /* Memory other runs use is given back when they end, so a run waits for it as for the place. */
      await admission?.release?.();
      return busyPlace(outcome.message, outcome.waitsFor);
    }
    if (outcome.status === 'refused') {
      await admission?.release?.();
      return { status: 'refused', message: outcome.message };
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
    ...(stateRoot ? { progressRoot: path.join(stateRoot, 'run-progress') } : {}),
    project: input.project ?? null,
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
  /** Typed workload kind declared by the run. */
  kind?: RunProgressKind | null;
  task?: string | null;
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
  /** What a test replaces: one ask of the node. */
  ask?: typeof askForNodeRunPlace;
  /** What a test replaces: standing in the node's line, which readers of the registry see. */
  queue?: typeof enterNodeRunQueue;
}): Promise<NodeRunPlace> {
  /* One answer for the line and for the place, so the holder is attributed as its waiter was. */
  const project =
    input.project === undefined ? await passportProjectOf(process.cwd()) : input.project;
  let plannedScope: { unit: string; manager: 'user' | 'system' } | undefined;
  return standInNodeLine<NodeRunPlace>({
    label: input.label,
    ...(input.wait ? { wait: input.wait } : {}),
    report: input.report ?? ((line: string) => console.log(line)),
    ...(input.signal ? { signal: input.signal } : {}),
    ask: (waitId) =>
      (input.ask ?? askForNodeRunPlace)({
        label: input.label,
        report:
          input.wait?.report ?? input.report ?? ((line: string) => console.log(line)),
        ...(waitId === undefined ? {} : { waitId }),
        project,
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.task ? { task: input.task } : {}),
        ...(input.headroom ? { headroom: input.headroom } : {}),
        ...(input.headroomDeps ? { headroomDeps: input.headroomDeps } : {}),
        ...(input.profileFile === undefined ? {} : { profileFile: input.profileFile }),
        ...withRuntime(input.runtimeMaxSeconds),
        ...(input.cpuWeight === undefined ? {} : { cpuWeight: input.cpuWeight }),
        ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
        ...(plannedScope === undefined ? {} : { unit: plannedScope.unit }),
        onScope: (scope) => {
          plannedScope ??= scope;
        },
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    enter: async (waitSeconds) =>
      (input.queue ?? enterNodeRunQueue)({
        label: input.label,
        waitSeconds,
        project,
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.task ? { task: input.task } : {}),
        ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
        ...(input.profileFile === undefined ? {} : { profileFile: input.profileFile }),
        ...(plannedScope === undefined ? {} : { workload: plannedScope }),
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    refuse: (last, waited) => ({
      status: 'refused',
      message: waited === null ? last.message : `${last.message} ${waited}`,
    }),
    giveBack: async (outcome) => {
      if (outcome.status === 'granted') await outcome.release();
    },
  });
}

/** What a run that was given a place is started with. */
export interface GrantedNodeRun {
  /** Cgroup-backed run identity, or `null` when granted via lightweight file-lock queue. */
  held: HeldNodeRun | null;
  /** The command prefix that opens the scope; empty when inside a scope or on queue-only hosts. */
  wrapper: readonly string[];
  /** The scope this process opened and will stop, or `null` when inside a scope or on queue-only hosts. */
  scope: RunScope | null;
  memoryMb: number | null;
  /** The caller's environment with the run named in it, for the process started in the scope. */
  environment: CommandEnvironment;
  /** Aborted by Ctrl-C, so the work ends and the place still goes back. */
  signal: AbortSignal;
}

/** The run was interrupted from its terminal before or while it held its place; the place has gone back. */
export class NodeRunInterruptedError extends Error {
  constructor() {
    super('node-run-interrupted');
    this.name = 'NodeRunInterruptedError';
  }
}

/** Where an interruption of the run comes from; a listener is told once, and taken off when the run ends. */
export interface NodeRunInterrupts {
  on(listener: () => void): void;
  off(listener: () => void): void;
}

/* SIGTERM and SIGHUP are the terminal runner's; Ctrl-C reaches the run through the terminal, and must still reach the `finally`. */
const TERMINAL_INTERRUPTS: NodeRunInterrupts = {
  on: (listener) => {
    process.on('SIGINT', listener);
  },
  off: (listener) => {
    process.off('SIGINT', listener);
  },
};

/**
 * Do work as one admitted run of this node, whichever of three situations the process is in.
 *
 * Inside a run already (`inside`): the work takes nothing. On a node that declares no envelope
 * (`unmanaged`): there is no place to take. Otherwise the place is taken here and given back on
 * every outcome, and the scope this process opened is stopped by name; a scope it was started
 * inside belongs to whoever opened it, and stopping it from here would end this process too.
 */
export async function withNodeRunPlace<T>(input: {
  label: string;
  /** Project of an unmanaged run, when the current checkout does not supply a passport. */
  projectId?: string;
  /** Typed workload kind (`gate`, `build`, `test`, `acceptance`, `verify`, `quality`, `release`). */
  kind?: RunProgressKind;
  /** The task the run is for, as the caller names it. */
  task?: string;
  /** Optional smaller memory ceiling in MiB (bounded by the node envelope policy). */
  memoryMb?: number;
  runtimeMaxSeconds?: number;
  wait?: NodeRunWait;
  /** Where the lines about the envelope, the place and the queue go; standard output by default. */
  report?: (line: string) => void;
  inside: (held: HeldNodeRun | null) => Promise<T>;
  unmanaged: (run: UnmanagedNodeRun) => Promise<T>;
  granted: (run: GrantedNodeRun) => Promise<T>;
  /** What a test replaces; the defaults are the real node and the real stop. */
  deps?: {
    held?: () => HeldNodeRun | null;
    heldQueue?: () => Promise<HeldQueueRun | null>;
    profileFile?: string;
    take?: (input: {
      label: string;
      runtimeMaxSeconds?: number;
      memoryMb?: number;
      wait?: NodeRunWait;
      project?: string | null;
      kind?: RunProgressKind | null;
      task?: string | null;
      profileFile?: string;
      signal?: AbortSignal;
      report?: (line: string) => void;
    }) => Promise<NodeRunPlace>;
    stop?: (scope: RunScope) => Promise<RunScopeStop>;
    namedRunDirectory?: string;
    /** Ctrl-C of this process by default. */
    interrupts?: NodeRunInterrupts;
    /** The disk guard of this run; the node's own by default, `null` for none. */
    disk?: RunDiskGuard | null;
  };
}): Promise<{ status: 'refused'; message: string } | { status: 'done'; value: T }> {
  const held = (input.deps?.held ?? heldNodeRun)();
  if (held !== null) return { status: 'done', value: await input.inside(held) };
  if (input.deps?.held === undefined || input.deps?.heldQueue !== undefined) {
    const heldQueue = await (input.deps?.heldQueue ?? verifyHeldQueueRun)();
    if (heldQueue !== null) return { status: 'done', value: await input.inside(null) };
  }
  const interrupted = new AbortController();
  const interrupt = () => interrupted.abort(new NodeRunInterruptedError());
  const interrupts = input.deps?.interrupts ?? TERMINAL_INTERRUPTS;
  interrupts.on(interrupt);
  /*
   * Keep SIGTERM and SIGHUP handled across queuing and teardown: while waiting in line they abort
   * with `TerminalCommandSignal` so the waiter leaves cleanly, and after `granted` returns or
   * throws they keep a second signal from killing the process before `stopRunScopeAfter` and
   * `taken.release()` finish cleaning up the scope and admission record.
   */
  let teardownPhase = false;
  const terminate = (signal: NodeJS.Signals) => {
    if (!teardownPhase && !interrupted.signal.aborted) {
      interrupted.abort(new TerminalCommandSignal(signal));
    }
  };
  const manageTerminationSignals = input.deps?.interrupts === undefined;
  const detachTerminationSignals = () => {
    if (!manageTerminationSignals) return;
    process.off('SIGTERM', terminate);
    process.off('SIGHUP', terminate);
  };
  if (manageTerminationSignals) {
    process.on('SIGTERM', terminate);
    process.on('SIGHUP', terminate);
  }
  const report = input.report ?? ((line: string) => console.log(line));
  const disk =
    input.deps?.disk === undefined
      ? await nodeRunDiskGuard(input.projectId ?? null, input.deps?.profileFile)
      : input.deps.disk;
  try {
    /* Before the line: a run that would be refused for the disk does not wait an hour to learn it. */
    const full = await disk?.refusal();
    if (full) return { status: 'refused', message: full };
    const taken = await (input.deps?.take ?? takeNodeRunPlace)({
      label: input.label,
      ...withRuntime(input.runtimeMaxSeconds),
      ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
      ...(input.wait ? { wait: input.wait } : {}),
      ...(input.projectId ? { project: input.projectId } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.task ? { task: input.task } : {}),
      ...(input.deps?.profileFile === undefined
        ? {}
        : { profileFile: input.deps.profileFile }),
      signal: interrupted.signal,
      ...(input.report ? { report: input.report } : {}),
    });
    if (taken.status === 'refused') return taken;
    if (taken.status === 'unmanaged') {
      interrupts.off(interrupt);
      detachTerminationSignals();
      return {
        status: 'done',
        value: await withNamedRun(
          {
            label: input.label,
            ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            /* Its lines go where this run says its others go: standard output unless told. */
            report: input.report ?? ((line: string) => console.log(line)),
            ...(input.deps?.namedRunDirectory
              ? { directory: input.deps.namedRunDirectory }
              : {}),
          },
          input.unmanaged,
        ),
      };
    }
    let interruptionReason: unknown;
    let wasInterrupted = false;
    try {
      interrupted.signal.throwIfAborted();
      const scope: RunScope | null =
        taken.wrapper.length > 0 && taken.held !== null
          ? { unit: taken.held.unit, manager: taken.held.manager }
          : null;
      let outerProgress: ReturnType<typeof parseRunProgressEnvironment> = null;
      try {
        outerProgress = parseRunProgressEnvironment(Bun.env[RUN_PROGRESS_ENVIRONMENT]);
      } catch {
        // tolerates: malformed inherited progress context never blocks taking a node run place.
        outerProgress = null;
      }
      const progressEnvironment =
        taken.admissionId && taken.progressRoot
          ? {
              [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
                root: taken.progressRoot,
                runId: outerProgress?.parentId ? null : taken.admissionId,
                parentId: outerProgress?.parentId ?? null,
                admissionId: taken.admissionId,
                namedRunId: outerProgress?.namedRunId ?? null,
                label: input.label,
                project: taken.project ?? outerProgress?.project ?? null,
                scope: taken.held
                  ? { unit: taken.held.unit, manager: taken.held.manager }
                  : null,
                visibility: taken.progressVisibility ?? 'group',
              }),
            }
          : {};
      const runMarkerEnvironment: Record<string, string> = {
        ...(taken.held !== null
          ? { [NODE_RUN_ENVIRONMENT]: JSON.stringify(taken.held) }
          : {}),
        ...(taken.queueHeld !== undefined
          ? { [NODE_RUN_QUEUE_ENVIRONMENT]: JSON.stringify(taken.queueHeld) }
          : {}),
      };
      const value = await stopRunScopeAfter(
        scope,
        async () => {
          try {
            return await input.granted({
              held: taken.held,
              wrapper: taken.wrapper,
              scope,
              memoryMb: taken.memoryMb,
              environment: ambientEnvironmentWith({
                ...runMarkerEnvironment,
                ...progressEnvironment,
              }),
              signal: interrupted.signal,
            });
          } finally {
            teardownPhase = true;
          }
        },
        input.deps?.stop,
      );
      return { status: 'done', value };
    } catch (error) {
      if (
        error instanceof TerminalCommandSignal ||
        error instanceof NodeRunInterruptedError
      ) {
        wasInterrupted = true;
        interruptionReason = error;
      }
      throw error;
    } finally {
      teardownPhase = true;
      const releaseOptions: ReleaseMemoryPauseRestoreOptions | undefined = interrupted
        .signal.aborted
        ? {
            interrupted: true,
            detail: describePauseInterruption(interrupted.signal.reason),
          }
        : wasInterrupted
          ? {
              interrupted: true,
              detail: describePauseInterruption(interruptionReason),
            }
          : undefined;
      /* While the place is still held: nobody else of this project starts a build in between. */
      try {
        await disk?.afterRun(report);
      } catch (error) {
        report(
          `→ build directories were not measured: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        await taken.release(releaseOptions);
      }
    }
  } finally {
    interrupts.off(interrupt);
    detachTerminationSignals();
  }
}
