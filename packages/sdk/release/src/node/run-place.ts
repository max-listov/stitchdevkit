import { canonicalDigest } from '../../../src/canonical-json.ts';
import {
  BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
  type CommandEnvironment,
  declaredEnvironment,
} from '../../../src/command.ts';
import {
  NODE_RUN_ENVIRONMENT,
  NODE_RUN_NEEDS_ENVIRONMENT,
  NODE_RUN_QUEUE_ENVIRONMENT,
} from '../../../src/node-run-environment.ts';
import { isFailedExit, tellingFailure } from '../../../src/run-failure.ts';
import {
  formatRunProgressActorEnvironment,
  formatRunProgressEnvironment,
  parseRunProgressEnvironment,
  RUN_PROGRESS_ACTOR_ENVIRONMENT,
  RUN_PROGRESS_ENVIRONMENT,
  type RunWorkKind,
} from '../../../src/run-progress-contract.ts';
import type { RunFacts } from '../../../src/run-record.ts';
import type { OutOfTurnWord, RunTime } from '../../../src/run-times.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import { operatorLine } from '../engine/command-output.ts';
import { runNamedEnvironment } from '../process/run-process-names.ts';
import type { RunScopeStop } from '../run/envelope-stop.ts';
import { verifyHeldQueueRun } from '../run/held-queue-run.ts';
import { type UnmanagedNodeRun, withNamedRun } from '../run/named-run.ts';
import { resolveRunCwd } from '../run/run-cwd.ts';
import {
  firstAndMoreTasks,
  type RunDescription,
  type RunSteps,
  type RunTasks,
} from '../run/run-description.ts';
import { watchUndeclaredResources } from '../run/undeclared-resources.ts';
import type { ProcessTable } from '../system/process-table.ts';
import type { CommandRest } from './command-rest.ts';
import type { RunDiskGuard } from './disk-guard.ts';
import { type HeldNodeRun, type HeldQueueRun, heldNodeRun } from './held-run.ts';
import type { CompressorMeter } from './machine-overload.ts';
import {
  describePauseInterruption,
  type ReleaseMemoryPauseRestoreOptions,
} from './memory/pause-restore.ts';
import { guardCompressor, type RunCompressorGuard } from './run-compressor-guard.ts';
import { nodeRunDiskGuard } from './run-disk-guard.ts';
import type { NodeRunWait } from './run-line.ts';
import { guardRunMemory } from './run-memory-guard.ts';
import { type NodeRunPlace, takeNodeRunPlace } from './run-place-acquire.ts';
import { type RunScope, stopRunScopeAfter } from './run-place-scope.ts';
import { type EndedScopeMemoryDeps, reportEndedScopeMemory } from './run-scope-memory.ts';
import { moveOlderSettingsBeforeRun } from './settings/before-run.ts';

/**
 * One heavy run on a node is one place among its runs, one scope and one headroom check.
 *
 * A node declares how many such runs it holds at once (`concurrentRuns`) and what each may use
 * (`budget`). A run that takes its place here is counted with every other run on the node, lives
 * in a scope the node bounds, and gives the place back when its whole process tree is gone. A
 * run started beside this — a suite launched straight from a shell — is counted by nobody, and
 * two of those on one machine each read the other's load as their own failure.
 */

/**
 * Session D-Bus variables that allow child processes (for example Chromium) inside an admitted
 * systemd scope to ask the user session manager for a separate transient scope in `user.slice`,
 * escaping the admitted run's cgroup memory/CPU limits and teardown boundary.
 */
const SCOPED_RUN_STRIPPED_DBUS_ENVIRONMENT: Readonly<Record<string, undefined>> = {
  DBUS_SESSION_BUS_ADDRESS: undefined,
  DBUS_SESSION_BUS_PID: undefined,
  DBUS_SESSION_BUS_WINDOWID: undefined,
  DBUS_STARTER_ADDRESS: undefined,
  DBUS_STARTER_BUS_TYPE: undefined,
};

/**
 * Build the child command environment for an admitted run place. Always strips inherited Bun
 * inspector variables (`BUN_INSPECT*`) across cgroup-scoped and queue-only hosts so stale editor
 * debugger sockets cannot crash or attach automated workers; when executing inside a cgroup scope
 * (`held !== null`), also strips inherited D-Bus session-bus variables so descendants stay inside
 * the admitted scope instead of migrating to `user.slice`. Explicit `additions` win over both.
 */
export function runPlaceEnvironment(
  held: HeldNodeRun | null,
  additions: Readonly<Record<string, string | undefined>> = {},
  ambient: Readonly<Record<string, string | undefined>> = Bun.env,
): CommandEnvironment {
  return declaredEnvironment({
    ...ambient,
    ...BUN_INSPECTOR_STRIPPED_ENVIRONMENT,
    ...(held !== null ? SCOPED_RUN_STRIPPED_DBUS_ENVIRONMENT : {}),
    ...additions,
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
  /** What the run is for and will do, as it was said last while it waited; absent when nothing took it from a line. */
  description?: RunDescription;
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

/** The answer of a run whose caller does not judge it: an exit code speaks for itself. */
const isFailedAnswer = (value: unknown): boolean =>
  typeof value === 'number' && isFailedExit(value);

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
/**
 * The disk's refusal, asked again after the run gave back what its dead runs left and then after the
 * node freed what builds write again; `null` when the run may start.
 */
async function diskRefusalAfterReclaim(
  disk: RunDiskGuard | null | undefined,
  reclaim: (() => Promise<string | null>) | undefined,
  report: (line: string) => void,
): Promise<string | null> {
  const full = (await disk?.refusal()) ?? null;
  if (full === null || !disk) return full;
  const reclaimed = (await reclaim?.()) ?? null;
  if (reclaimed !== null) {
    report(`→ ${reclaimed}`);
    if ((await disk.refusal()) === null) return null;
  }
  await disk.reclaim(report);
  return await disk.refusal();
}

function progressOfOuterRun(environment: Readonly<Record<string, string | undefined>>) {
  try {
    return parseRunProgressEnvironment(environment[RUN_PROGRESS_ENVIRONMENT]);
  } catch {
    // tolerates: malformed inherited progress context never blocks taking a node run place.
    return null;
  }
}

function grantedRunEnvironmentAdditions(input: {
  taken: Extract<NodeRunPlace, { status: 'granted' }>;
  outerProgress: ReturnType<typeof progressOfOuterRun>;
  label: string;
  needs?: readonly string[];
}): Record<string, string> {
  const { taken, outerProgress } = input;
  return {
    ...(taken.held !== null
      ? { [NODE_RUN_ENVIRONMENT]: JSON.stringify(taken.held) }
      : {}),
    ...(taken.queueHeld !== undefined
      ? { [NODE_RUN_QUEUE_ENVIRONMENT]: JSON.stringify(taken.queueHeld) }
      : {}),
    ...(input.needs && input.needs.length > 0
      ? { [NODE_RUN_NEEDS_ENVIRONMENT]: input.needs.join(',') }
      : {}),
    ...(taken.admissionId && taken.progressRoot
      ? {
          [RUN_PROGRESS_ENVIRONMENT]: formatRunProgressEnvironment({
            root: taken.progressRoot,
            runId: taken.admissionId,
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
      : {}),
    ...(taken.actor !== undefined && taken.actor !== null
      ? {
          [RUN_PROGRESS_ACTOR_ENVIRONMENT]: formatRunProgressActorEnvironment(
            taken.actor,
          ),
        }
      : {}),
  };
}

/** What the history keeps of the room for compressed memory; nothing on a machine without this figure. */
function compressedMemoryOf(
  atStart: number | null | undefined,
  guard: RunCompressorGuard | null,
): RunTime['compressedMemory'] {
  const most = guard?.most() ?? null;
  const stoppedAt = guard?.stoppedAt() ?? null;
  return atStart === undefined && most === null
    ? undefined
    : {
        atStart: atStart ?? null,
        most: most === null ? (atStart ?? null) : Math.max(most, atStart ?? 0),
        ...(stoppedAt === null ? {} : { stoppedAt }),
      };
}

/** How paused stands are given back: said to be after an interrupted run, by a signal or by the work itself. */
function restoreAfter(
  signal: AbortSignal,
  interruption: Error | null,
): ReleaseMemoryPauseRestoreOptions | undefined {
  const reason: unknown = signal.aborted ? signal.reason : interruption;
  return reason === null
    ? undefined
    : { interrupted: true, detail: describePauseInterruption(reason) };
}

/** The disk guard of the node, once its settings are where this version reads them, or the one a test gave. */
async function diskOfRun(
  projectId: string | undefined,
  deps: { profileFile?: string; disk?: RunDiskGuard | null } | undefined,
  report: (line: string) => void,
): Promise<RunDiskGuard | null> {
  if (deps?.disk !== undefined) return deps.disk;
  await moveOlderSettingsBeforeRun({ profileFile: deps?.profileFile, report });
  return await nodeRunDiskGuard(projectId ?? null, deps?.profileFile);
}

/** What a test replaces of a run and its place. */
interface NodeRunPlaceDeps {
  held?: () => HeldNodeRun | null;
  heldQueue?: () => Promise<HeldQueueRun | null>;
  profileFile?: string;
  take?: (input: {
    label: string;
    runtimeMaxSeconds?: number;
    memoryMb?: number;
    wait?: NodeRunWait;
    outOfTurn?: OutOfTurnWord;
    needs?: readonly string[];
    deliveries?: readonly string[];
    steps?: RunSteps;
    command?: string;
    rest?: CommandRest;
    project?: string | null;
    cwd?: string | null;
    kind?: RunWorkKind | null;
    heavy?: boolean;
    task?: RunTasks | null;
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
  /** Ambient environment to derive the child command environment from; `Bun.env` by default. */
  ambientEnvironment?: Readonly<Record<string, string | undefined>>;
  /** How the journal of an ended scope is read; the real journal unless `take` is scripted. */
  scopeMemory?: EndedScopeMemoryDeps;
  /** How much of the room for compressed memory is taken; what this machine says by default. */
  compressor?: CompressorMeter;
  /** The processes a run with a limit of its own is weighed by; those of this machine by default. */
  readProcesses?: () => Promise<ProcessTable>;
}

export async function withNodeRunPlace<T>(input: {
  label: string;
  /** Project of an unmanaged run, when the current checkout does not supply a passport. */
  projectId?: string;
  /** Working directory (checkout root) the run was started in; defaults to `process.cwd()`. */
  cwd?: string | null;
  /** Typed workload kind (`gate`, `build`, `test`, `acceptance`, `verify`, `quality`, `release`). */
  kind?: RunWorkKind;
  /** It takes an ordinary place whatever its earlier runs were measured at (`devkit run --heavy`). */
  heavy?: boolean;
  /** The task the run is for, as the caller names it, or every one of them. */
  task?: RunTasks;
  facts?: RunFacts;
  /** Optional smaller memory ceiling in MiB (bounded by the node envelope policy). */
  memoryMb?: number;
  runtimeMaxSeconds?: number;
  wait?: NodeRunWait;
  /**
   * The word of whoever let this run start out of turn: it passes the line and starts beside the
   * runs that hold the places. A word covers the job of one project (`run/run-out-of-turn.ts`).
   */
  outOfTurn?: OutOfTurnWord;
  /** Shared resources the run declares with `--needs`. */
  needs?: readonly string[];
  /** Its parts by name, which the queue shows. */
  steps?: RunSteps;
  /** The command it runs, by which its earlier runs are known; absent for a run of several. */
  argv?: readonly string[];
  /** Where the lines about the envelope, the place and the queue go; standard output by default. */
  report?: (line: string) => void;
  /**
   * What the run gives back before a full disk refuses it, as the line that says so, or `null`
   * when there was nothing: the scratch its own earlier runs left when they were killed. Asked only
   * when the disk is short, and the disk is asked again after it.
   */
  reclaim?: () => Promise<string | null>;
  inside: (held: HeldNodeRun | null) => Promise<T>;
  unmanaged: (run: UnmanagedNodeRun) => Promise<T>;
  granted: (run: GrantedNodeRun) => Promise<T>;
  /**
   * Whether a granted run's answer is a failure. A failed run in a scope this process opened is
   * asked of the scope's journal, and memory that ended it is said (`run-memory-exceeded:`).
   */
  failed?: (value: T) => boolean;
  /** The sleep of the command this process was started for, while it waits (`command-rest.ts`). */
  rest?: CommandRest;
  /** What a test replaces; the defaults are the real node and the real stop. */
  deps?: NodeRunPlaceDeps;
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
  const slept = input.rest?.resumed ?? null;
  if (slept?.state.signal === 'SIGINT') interrupt();
  else if (slept?.state.signal) terminate(slept.state.signal);
  const report = input.report ?? operatorLine;
  const disk = await diskOfRun(input.projectId, input.deps, report);
  try {
    /* Before the line: a run that would be refused for the disk does not wait an hour to learn it. */
    const full = slept
      ? null
      : await diskRefusalAfterReclaim(disk, input.reclaim, report);
    if (full) return { status: 'refused', message: full };
    const queuedAt = input.rest?.queuedAt ?? new Date();
    const cwd = resolveRunCwd(input.cwd);
    const command = input.argv === undefined ? null : canonicalDigest(input.argv);
    const taken = await (input.deps?.take ?? takeNodeRunPlace)({
      label: input.label,
      ...(input.runtimeMaxSeconds === undefined
        ? {}
        : { runtimeMaxSeconds: input.runtimeMaxSeconds }),
      ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }),
      ...(input.wait ? { wait: input.wait } : {}),
      ...(input.outOfTurn ? { outOfTurn: input.outOfTurn } : {}),
      ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
      ...(input.facts?.deliveries ? { deliveries: input.facts.deliveries } : {}),
      ...(input.steps ? { steps: input.steps } : {}),
      ...(command === null ? {} : { command }),
      ...(input.rest ? { rest: input.rest } : {}),
      ...(input.projectId ? { project: input.projectId } : {}),
      ...(cwd === null ? {} : { cwd }),
      ...(input.kind ? { kind: input.kind } : {}),
      ...(input.heavy ? { heavy: true } : {}),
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
            report: input.report ?? operatorLine,
            ...(input.kind === undefined ? {} : { kind: input.kind }),
            ...(input.task === undefined ? {} : { task: input.task }),
            ...(input.facts === undefined ? {} : { facts: input.facts }),
            failed: input.failed ?? isFailedAnswer,
            ...(input.deps?.namedRunDirectory
              ? { directory: input.deps.namedRunDirectory }
              : {}),
            ...(input.deps?.ambientEnvironment === undefined
              ? {}
              : { ambientEnvironment: input.deps.ambientEnvironment }),
          },
          input.unmanaged,
        ),
      };
    }
    let interruption: Error | null = null;
    try {
      interrupted.signal.throwIfAborted();
      const scope: RunScope | null =
        taken.wrapper.length > 0 && taken.held !== null
          ? { unit: taken.held.unit, manager: taken.held.manager }
          : null;
      const outerProgress = progressOfOuterRun(input.deps?.ambientEnvironment ?? Bun.env);
      const grantedAdditions = grantedRunEnvironmentAdditions({
        taken,
        outerProgress,
        label: input.label,
        ...(input.needs === undefined ? {} : { needs: input.needs }),
      });
      const startedAt = new Date();
      const resources = await watchUndeclaredResources({
        resourceLocks: taken.resourceLocks,
        needs: input.needs ?? [],
        report,
      });
      let measured: { startedAt: Date; finishedAt: Date } | null = null;
      let compressor: RunCompressorGuard | null = null;
      let endedWell = false;
      const work = async () => {
        const named = await runNamedEnvironment({
          label: input.label,
          projectId: taken.project ?? input.projectId ?? null,
          environment: input.deps?.ambientEnvironment ?? Bun.env,
          report,
        });
        const guard = guardRunMemory({
          root: process.pid,
          limitBytes: taken.treeLimitBytes,
          report,
          readTable: input.deps?.readProcesses,
        });
        compressor = guardCompressor({
          run:
            taken.queueHeld === undefined
              ? null
              : {
                  stateRoot: taken.queueHeld.stateRoot,
                  admissionId: taken.queueHeld.admissionId,
                },
          root: process.pid,
          report,
          measure: input.deps?.compressor,
          readTable: input.deps?.readProcesses,
        });
        const began = new Date();
        try {
          const value = await input.granted({
            held: taken.held,
            wrapper: taken.wrapper,
            scope,
            memoryMb: taken.memoryMb,
            ...(taken.description ? { description: taken.description } : {}),
            environment: runPlaceEnvironment(taken.held, grantedAdditions, named),
            signal: interrupted.signal,
          });
          endedWell = !(input.failed ?? isFailedAnswer)(value);
          return value;
        } finally {
          guard.stop();
          compressor.stop();
          /* The scope is stopped after this, for seconds that are no part of the command. */
          measured = { startedAt: began, finishedAt: new Date() };
          teardownPhase = true;
        }
      };
      const value = await tellingFailure(
        taken.admissionId && taken.progressRoot
          ? {
              root: taken.progressRoot,
              visibility: taken.progressVisibility ?? 'group',
              id: taken.admissionId,
              parentId: outerProgress?.parentId ?? null,
              label: input.label,
              kind: input.kind ?? null,
              project: taken.project ?? outerProgress?.project ?? null,
              actor: taken.actor ?? null,
              ...firstAndMoreTasks(taken.description?.tasks ?? input.task),
              ...input.facts,
              queuedAt,
              waited: taken.waited ?? null,
              environment: input.deps?.ambientEnvironment ?? Bun.env,
              cwd,
              scopeUnit: scope?.unit ?? null,
              command,
              shortPlace: taken.shortPlace ?? false,
              ...(taken.resourcePlace ? { resourcePlace: true } : {}),
              outOfTurn: taken.outOfTurn ?? null,
              undeclaredResources: () => resources?.read() ?? null,
              compressedMemory: () =>
                compressedMemoryOf(taken.compressorShare, compressor),
              startedAt,
            }
          : null,
        {
          failed: input.failed ?? isFailedAnswer,
          /* What the machine stopped says nothing of the code the run was for. */
          stopped: () =>
            interrupted.signal.aborted ||
            (!endedWell && compressor !== null && compressor.stoppedAt() !== null),
          measured: () => measured,
          report,
        },
        () => stopRunScopeAfter(scope, work, input.deps?.stop),
      ).finally(() => resources?.stop());
      /* A place a test scripted has no scope systemd started: its journal is read only when asked. */
      const scopeMemory =
        input.deps?.scopeMemory ?? (input.deps?.take === undefined ? {} : null);
      if (scope !== null && scopeMemory !== null && input.failed?.(value))
        await reportEndedScopeMemory(scope, taken.memoryMb, report, scopeMemory);
      return { status: 'done', value };
    } catch (error) {
      if (
        error instanceof TerminalCommandSignal ||
        error instanceof NodeRunInterruptedError
      ) {
        interruption = error;
      }
      throw error;
    } finally {
      teardownPhase = true;
      /* While the place is still held: nobody else of this project starts a build in between. */
      try {
        await disk?.afterRun(report);
      } catch (error) {
        report(
          `→ build directories were not measured: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        await taken.release(restoreAfter(interrupted.signal, interruption));
      }
    }
  } finally {
    interrupts.off(interrupt);
    detachTerminationSignals();
  }
}
