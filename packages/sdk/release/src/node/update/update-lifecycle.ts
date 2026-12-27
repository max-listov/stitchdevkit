import { access, constants, rm } from 'node:fs/promises';
import path from 'node:path';
import { readConsumerOriginProfile } from '../../../../src/consumer-update/origin-profile.ts';
import type { RunScratch } from '../../../../src/run-scratch.ts';
import type { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { sweepProcessNames } from '../../process/run-process-names.ts';
import { describeRunWorkloadFailure } from '../../run/workload/errors.ts';
import { rotateAllManagedLaunchdLogs } from '../../supervisor/launchd-log-maintenance.ts';
import type { applyTrafficSwitchNode } from '../../traffic-switch/node-install.ts';
import type { TrafficSwitchNodeLayout } from '../../traffic-switch/node-layout.ts';
import { readInstalledAppsVersion } from '../commands/export-inventory.ts';
import type { NodeSurfaceApply } from './apply.ts';
import { NodeUpdateCancelled } from './cancellation.ts';
import {
  type NodeUpdateBusyHolder,
  type NodeUpdateEvent,
  type NodeUpdateProof,
  type NodeUpdateRequest,
  type NodeUpdateResult,
  NodeUpdateResultSchema,
  type NodeUpdateStage,
} from './contract.ts';
import { recordNodeUpdateFailure } from './failure-records.ts';
import { readNodeSurfaceHold } from './hold.ts';
import { NodeUpdateInstallFailed } from './install-terminal.ts';
import { sampleNodeLoad } from './load-budget.ts';
import type { NodeUpdateLoadRetryOptions } from './load-retry.ts';
import { NODE_UPDATE_TAIL_STEP_MS, type NodeUpdateTailStep } from './operation-budget.ts';
import type { PreviousWritersOptions } from './previous-writers.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import { boundNodeUpdateLog } from './scheduled-log.ts';
import type { SignedOriginNodeUpdateSource } from './source.ts';
import type { GithubReleasesNodeUpdateSource } from './source-github-releases.ts';
import {
  CandidateStepTimedOut,
  type verifyInstalledNodeSurface,
} from './verification.ts';

export interface NodeUpdateTrafficSwitchHooks {
  readonly layout?: TrafficSwitchNodeLayout;
  readonly apply?: typeof applyTrafficSwitchNode;
  readonly socketState?: (
    socketUnit: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
}

export interface NodeUpdateInput {
  request: NodeUpdateRequest;
  platform?: NodeJS.Platform;
  /** The effective user the apply is judged as; this process's own by default. */
  euid?: number;
  homeDirectory?: string;
  targetRoot?: string;
  signal?: AbortSignal;
  /** Overall wall-clock ceiling for this run; defaults by mode in `operation-deadline.ts`. */
  deadlineMs?: number;
  /** Pre-install wind-down window before abandoning an unresolved promise on timeout or signal. */
  abortGraceMs?: number;
  /** The bound of each step after the operation ended; `NODE_UPDATE_TAIL_STEP_MS` by default. */
  tailStepMs?: number;
  /** Files a failed check or apply under the state root; `recordNodeUpdateFailure` by default. */
  recordFailure?: typeof recordNodeUpdateFailure;
  sourcePolicy?: 'declared-delivery' | 'bound-store';
  onEvent?: (event: NodeUpdateEvent) => void;
  onError?: (error: unknown) => void;
  apply?: NodeSurfaceApply;
  verify?: typeof verifyInstalledNodeSurface;
  previousWriters?: PreviousWritersOptions;
  /** Retry policy when candidate installation times out under high host load. */
  loadRetry?: NodeUpdateLoadRetryOptions;
  /** Test/isolation hooks for same-version traffic-switch reconciliation. */
  trafficSwitch?: NodeUpdateTrafficSwitchHooks;
  now?: Date;
}

export interface NodeUpdateWhere {
  platform: NodeJS.Platform;
  homeDirectory: string;
  targetRoot: string;
}

export interface NodeUpdateRunState {
  operationId: string;
  started: number;
  checkedAt: string;
  mode: NodeUpdateRequest['mode'];
  phase: { stage: NodeUpdateStage };
  fromVersion: string | null;
  transferredBytes: number;
  target: NodeUpdateResult['target'];
  proof: NodeUpdateProof | null;
  observedVersion: string | null;
  enteredInstall: boolean;
  abandoned: boolean;
  activeScratches: Set<RunScratch>;
}

/**
 * What a result says about a failure. Only a refusal this package named carries its own
 * text out; anything else — a native error, a refusal with operator-only prose — reports
 * the stage alone, and its full reason goes to `onError` and the node's failure records.
 */
function failureDetail(error: unknown, stage: NodeUpdateStage): string {
  return (
    (error instanceof NodeUpdateRefusal ? error.externalDetail() : null) ??
    `node update failed during ${stage}`
  );
}

/**
 * A step after the operation ended, inside its own bound. The run releases the node lock only after
 * these steps, so a file system that stops answering must not hold the lock with them: a step that
 * outlives its bound is refused by name and the run goes on without it.
 */
export async function withinNodeUpdateTailStep<T>(
  input: { step: NodeUpdateTailStep; boundMs?: number },
  work: () => Promise<T>,
): Promise<T> {
  const boundMs = input.boundMs ?? NODE_UPDATE_TAIL_STEP_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = work();
  // tolerates: a step that settles after its bound already refused it; the refusal carries the cause.
  pending.catch(() => {});
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `node-update-tail-step-timeout: ${input.step} did not finish within ${boundMs} ms`,
              ),
            ),
          boundMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function safeDisarmScratch(scratch: RunScratch): void {
  try {
    scratch.disarm();
  } catch {
    // tolerates: best-effort handler/fd disarm while abandoning an operation; remaining scratches still disarm.
  }
}

export function trackNodeUpdateScratch(
  state: NodeUpdateRunState,
  scratch: RunScratch,
): () => void {
  if (state.abandoned) {
    safeDisarmScratch(scratch);
    return () => {};
  }
  state.activeScratches.add(scratch);
  return () => {
    state.activeScratches.delete(scratch);
  };
}

export function buildNodeUpdateResult(
  state: NodeUpdateRunState,
  status: NodeUpdateResult['status'],
  detail: string,
  selfVerification: NodeUpdateResult['selfVerification'] = 'not-run',
  busyHolder?: NodeUpdateBusyHolder,
): NodeUpdateResult {
  return NodeUpdateResultSchema.parse({
    schema: 'node-update/v1',
    operationId: state.operationId,
    status,
    mode: state.mode,
    fromVersion: state.fromVersion,
    target: state.target,
    available:
      state.proof?.available &&
      (!state.target || state.proof.available.revision > state.target.revision)
        ? state.proof.available
        : (state.target ?? state.proof?.available ?? null),
    observedVersion: state.proof?.version ?? state.observedVersion,
    selfVerification,
    proof: state.proof,
    detail,
    stage: state.phase.stage,
    checkedAt: state.checkedAt,
    elapsedMs: performance.now() - state.started,
    transferredBytes: state.transferredBytes,
    ...(busyHolder ? { busyHolder } : {}),
  });
}

export async function preflightNodeUpdate(input: {
  request: NodeUpdateRequest;
  updateInput: NodeUpdateInput;
  state: NodeUpdateRunState;
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  where: NodeUpdateWhere;
  signal: AbortSignal;
}): Promise<
  | { early: NodeUpdateResult }
  | {
      authority: 'github-releases';
      source: GithubReleasesNodeUpdateSource;
    }
  | {
      authority: 'signed-origin';
      binding: Extract<
        Awaited<ReturnType<typeof readConsumerOriginProfile>>,
        { status: 'installed' }
      >;
      source: SignedOriginNodeUpdateSource;
    }
> {
  const { request, updateInput, state, paths, where, signal } = input;
  signal.throwIfAborted();
  /* Before anything else is printed: the scheduled job appends its output to this file. */
  if (paths.updateLog) await boundNodeUpdateLog(paths.updateLog);
  if (paths.platform === 'darwin' && paths.residentLogRoot && request.mode === 'apply') {
    try {
      const outcomes = await rotateAllManagedLaunchdLogs(paths.residentLogRoot);
      for (const outcome of outcomes) {
        if (outcome.status === 'failed') {
          updateInput.onError?.(outcome.cause ?? new Error(outcome.detail));
        }
      }
    } catch (error) {
      // tolerates: periodic macOS process log rotation is best-effort and must never fail a node update.
      updateInput.onError?.(error);
    }
    try {
      await sweepProcessNames({ agentsDirectory: path.dirname(paths.updateUnit) });
    } catch (error) {
      // tolerates: a name nobody uses takes no space, and the next update asks again.
      updateInput.onError?.(error);
    }
  }
  const installed = await readInstalledAppsVersion(paths.libraryRoot);
  if (!state.abandoned) {
    state.fromVersion = installed;
    state.observedVersion = installed;
  }
  signal.throwIfAborted();
  const hold = await readNodeSurfaceHold(paths.stateRoot);
  if (hold)
    return {
      early: buildNodeUpdateResult(
        state,
        'held',
        `held since ${hold.heldAt}: ${hold.reason}`,
      ),
    };
  const binding = await readConsumerOriginProfile(where);
  let githubSource: GithubReleasesNodeUpdateSource | null = null;
  let originSource: SignedOriginNodeUpdateSource | undefined;
  if (binding.status !== 'installed') {
    // tolerates: an unbound machine without an apps profile remains unbound.
    const profile = await readHostAppsProfile({ profileFile: paths.profileFile }).catch(
      () => null,
    );
    if (profile?.surfaceUpdateSource?.kind === 'github-releases') {
      githubSource = profile.surfaceUpdateSource;
    } else {
      return {
        early: buildNodeUpdateResult(
          state,
          'unbound',
          `signed authority binding is ${binding.status}`,
        ),
      };
    }
  } else {
    const profile = await readHostAppsProfile({ profileFile: paths.profileFile });
    if (profile.surfaceUpdateSource?.kind === 'github-releases') {
      githubSource = profile.surfaceUpdateSource;
    } else {
      originSource =
        profile.surfaceUpdateSource ??
        (updateInput.sourcePolicy === 'bound-store'
          ? ({
              kind: 'local',
              root: binding.profile.originRoot,
            } satisfies SignedOriginNodeUpdateSource)
          : undefined);
      if (!originSource)
        return {
          early: buildNodeUpdateResult(
            state,
            'incomplete-source',
            'No update delivery source is declared. Configure it once with devkit source.',
          ),
        };
    }
  }
  if (
    request.mode === 'apply' &&
    where.platform !== 'darwin' &&
    (updateInput.euid ?? process.geteuid?.()) !== 0
  )
    return {
      early: buildNodeUpdateResult(
        state,
        'failed',
        'Machine update requires the host root privilege boundary; run devkit update with the node administrator.',
      ),
    };
  if (request.mode === 'apply' && !updateInput.apply) {
    const runtime = request.runtime ?? Bun.which('bun');
    if (runtime === null) throw new NodeUpdateRefusal('build-runtime-unavailable');
    await access(runtime, constants.X_OK).catch((cause: unknown) => {
      throw new NodeUpdateRefusal('build-runtime-unavailable', { cause });
    });
  }
  signal.throwIfAborted();
  if (githubSource !== null) {
    return { authority: 'github-releases', source: githubSource };
  }
  if (binding.status !== 'installed' || !originSource) {
    return {
      early: buildNodeUpdateResult(
        state,
        'incomplete-source',
        'No update delivery source is declared. Configure it once with devkit source.',
      ),
    };
  }
  return { authority: 'signed-origin', binding, source: originSource };
}

export async function recordAndClassifyNodeUpdateRejection(input: {
  updateInput: NodeUpdateInput;
  state: NodeUpdateRunState;
  paths: ReturnType<typeof hostAppsPlatformPaths>;
  error: unknown;
}): Promise<NodeUpdateResult> {
  const { updateInput, state, paths, error } = input;
  const boundMs = updateInput.tailStepMs;
  if (state.abandoned && !state.enteredInstall) {
    for (const scratch of [...state.activeScratches]) {
      // tolerates: best-effort cleanup of an abandoned pre-install scratch; the next run's sweep reclaims anything still busy.
      await withinNodeUpdateTailStep({ step: 'scratch-removal', boundMs }, () =>
        rm(scratch.root, { recursive: true, force: true }),
      ).catch(() => {});
    }
  }
  updateInput.onError?.(error);
  /*
   * Whoever started the run, and whichever mode: a result carries a machine word, and the cause
   * stays here. A check filed nothing, so the text of a delivery tool that refused (an rsync that
   * did not know an option, on a node started with a narrow PATH) existed nowhere at all.
   */
  const record = updateInput.recordFailure ?? recordNodeUpdateFailure;
  const load = (updateInput.loadRetry?.sampleLoad ?? sampleNodeLoad)();
  await withinNodeUpdateTailStep({ step: 'failure-record', boundMs }, () =>
    record(paths.stateRoot, {
      at: new Date(),
      stage: state.phase.stage,
      operationId: state.operationId,
      fromVersion: state.fromVersion,
      targetVersion: state.target?.version ?? null,
      load,
      cause: describeRunWorkloadFailure(error),
    }),
  ).catch((diagnosticError: unknown) => updateInput.onError?.(diagnosticError));
  try {
    state.observedVersion = await withinNodeUpdateTailStep(
      { step: 'installed-version', boundMs },
      () => readInstalledAppsVersion(paths.libraryRoot),
    );
  } catch (observationError) {
    updateInput.onError?.(observationError);
  }
  if (error instanceof NodeUpdateRefusal && error.code === 'operation-timeout')
    return buildNodeUpdateResult(
      state,
      'failed',
      failureDetail(error, state.phase.stage),
      state.phase.stage === 'self-verification' ? 'failed' : 'not-run',
    );
  if (error instanceof NodeUpdateRefusal && error.code === 'held-before-switch')
    return buildNodeUpdateResult(
      state,
      'held',
      'An operator held this node before the installation switch.',
    );
  if (error instanceof NodeUpdateCancelled)
    return buildNodeUpdateResult(
      state,
      'cancelled',
      'Cancelled before the active generation was changed.',
    );
  if (updateInput.signal?.aborted && (state.mode === 'check' || !state.enteredInstall))
    return buildNodeUpdateResult(
      state,
      'cancelled',
      'Cancelled before the active generation was changed.',
    );
  /*
   * Checking an already-installed generation on a saturated host can time out before any command
   * produces an answer. Nothing was installed and nothing was proven wrong, so report `unavailable`
   * with `selfVerification: 'not-run'` while keeping the exact timeout detail and failure record;
   * a wrong answer or a timeout after `install` remains `failed`.
   */
  const unchangedVerificationTimedOut =
    state.phase.stage === 'self-verification' &&
    !state.enteredInstall &&
    error instanceof NodeUpdateRefusal &&
    error.cause instanceof CandidateStepTimedOut;
  if (unchangedVerificationTimedOut)
    return buildNodeUpdateResult(
      state,
      'unavailable',
      failureDetail(error, state.phase.stage),
      'not-run',
    );
  return buildNodeUpdateResult(
    state,
    state.phase.stage === 'delivery' || state.phase.stage === 'verification'
      ? 'unavailable'
      : 'failed',
    failureDetail(error, state.phase.stage),
    error instanceof NodeUpdateInstallFailed
      ? error.selfVerification
      : state.phase.stage === 'self-verification'
        ? 'failed'
        : 'not-run',
  );
}
