import { BUN_INSPECTOR_STRIPPED_ENVIRONMENT } from '../../../src/command.ts';
import { type CommandEnvironment, declaredEnvironment } from '../../../src/index.ts';
import { NODE_RUN_ENVIRONMENT } from '../../../src/node-run-environment.ts';
import { isFailedExit, tellingFailure } from '../../../src/run-failure.ts';
import {
  formatRunProgressActorEnvironment,
  formatRunProgressEnvironment,
  parseRunProgressEnvironment,
  RUN_PROGRESS_ACTOR_ENVIRONMENT,
  RUN_PROGRESS_ENVIRONMENT,
  type RunProgressKind,
} from '../../../src/run-progress-contract.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import type { RunScopeStop } from '../run/envelope-stop.ts';
import { verifyHeldQueueRun } from '../run/held-queue-run.ts';
import { type UnmanagedNodeRun, withNamedRun } from '../run/named-run.ts';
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
import { nodeRunDiskGuard } from './run-disk-guard.ts';
import type { NodeRunWait } from './run-line.ts';
import { type NodeRunPlace, takeNodeRunPlace } from './run-place-acquire.ts';
import { type RunScope, stopRunScopeAfter } from './run-place-scope.ts';
import { type EndedScopeMemoryDeps, reportEndedScopeMemory } from './run-scope-memory.ts';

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
/** The disk's refusal, asked again after the run gave back what it could; `null` when it may start. */
async function diskRefusalAfterReclaim(
  disk: RunDiskGuard | null | undefined,
  reclaim: (() => Promise<string | null>) | undefined,
  report: (line: string) => void,
): Promise<string | null> {
  const full = (await disk?.refusal()) ?? null;
  if (full === null || reclaim === undefined) return full;
  const reclaimed = await reclaim();
  if (reclaimed === null) return full;
  report(`→ ${reclaimed}`);
  return (await disk?.refusal()) ?? null;
}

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
    /** Ambient environment to derive the child command environment from; `Bun.env` by default. */
    ambientEnvironment?: Readonly<Record<string, string | undefined>>;
    /** How the journal of an ended scope is read; the real journal unless `take` is scripted. */
    scopeMemory?: EndedScopeMemoryDeps;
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
    const full = await diskRefusalAfterReclaim(disk, input.reclaim, report);
    if (full) return { status: 'refused', message: full };
    const queuedAt = new Date();
    const taken = await (input.deps?.take ?? takeNodeRunPlace)({
      label: input.label,
      ...(input.runtimeMaxSeconds === undefined
        ? {}
        : { runtimeMaxSeconds: input.runtimeMaxSeconds }),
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
            ...(input.kind === undefined ? {} : { kind: input.kind }),
            ...(input.task === undefined ? {} : { task: input.task }),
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
        const ambient = input.deps?.ambientEnvironment ?? Bun.env;
        outerProgress = parseRunProgressEnvironment(ambient[RUN_PROGRESS_ENVIRONMENT]);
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
      const progressActorEnvironment: Record<string, string> =
        taken.actor !== undefined && taken.actor !== null
          ? {
              [RUN_PROGRESS_ACTOR_ENVIRONMENT]: formatRunProgressActorEnvironment(
                taken.actor,
              ),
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
      const startedAt = new Date();
      let measured: { startedAt: Date; finishedAt: Date } | null = null;
      const work = async () => {
        const began = new Date();
        try {
          return await input.granted({
            held: taken.held,
            wrapper: taken.wrapper,
            scope,
            memoryMb: taken.memoryMb,
            environment: runPlaceEnvironment(
              taken.held,
              {
                ...runMarkerEnvironment,
                ...progressEnvironment,
                ...progressActorEnvironment,
              },
              input.deps?.ambientEnvironment,
            ),
            signal: interrupted.signal,
          });
        } finally {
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
              task: input.task ?? null,
              queuedAt,
              environment: input.deps?.ambientEnvironment ?? Bun.env,
              cwd: process.cwd(),
              scopeUnit: scope?.unit ?? null,
              startedAt,
            }
          : null,
        {
          failed: input.failed ?? isFailedAnswer,
          stopped: () => interrupted.signal.aborted,
          measured: () => measured,
          report,
        },
        () => stopRunScopeAfter(scope, work, input.deps?.stop),
      );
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
