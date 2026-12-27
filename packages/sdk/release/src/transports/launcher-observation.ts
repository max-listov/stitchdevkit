import { overranCommandBound } from '../../../src/command-error.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  type LauncherObservation,
  LauncherObservationSchema,
} from '../artifact/launcher-evidence.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { ReleaseInvocationIdSchema } from '../contract/observation.ts';
import { isReleaseRefusal } from '../contract/release-refusal.ts';
import {
  type DeploymentLauncherRead,
  DeploymentLauncherReadSchema,
  LAUNCHER_OBSERVATION_MAX_BYTES,
} from '../deployment/deployment-launcher-read.ts';
import { operatorLine } from '../engine/command-output.ts';
import { LauncherProgressReport } from './launcher-progress-report.ts';
import { askDeploymentNode, deploymentNodeCommand } from './node-ask.ts';
import { deploymentNodeOf } from './outcome-read.ts';

export class LauncherObservationError extends Error {
  constructor(
    readonly reason:
      | 'launcher-failed'
      | 'launcher-lost'
      | 'engine-failed'
      | 'engine-not-admitted'
      | 'finalization-failed'
      | 'observation-unavailable',
    readonly evidence: LauncherObservation | null,
  ) {
    super(
      `${reason}${evidence ? ` at ${reason === 'engine-failed' ? evidence.engine?.stage : evidence.launcher.phase}; exit=${evidence.launcher.exitCode ?? 'unknown'}; diagnostic=${evidence.launcher.diagnosticRef}; engine=${evidence.engine?.state ?? 'not-admitted'}${refusalReason(evidence)}` : ''}`,
    );
    this.name = 'LauncherObservationError';
  }
}

/**
 * Why the run failed, in the engine's words: an admitted attempt's failure detail, or the coded
 * refusal of a run the engine never admitted, which carries its code and the command that clears it.
 */
function refusalReason(evidence: LauncherObservation): string {
  if (evidence.engine?.failureDetail) return `; reason: ${evidence.engine.failureDetail}`;
  if (evidence.engine === null && evidence.launcher.refusal)
    return `; reason: ${evidence.launcher.refusal.detail}`;
  return '';
}

/** What of a read's bound the connection to the node and its `apps` keep; the observer has the rest. */
const LAUNCHER_CONNECTION_MS = 2_000;

/** The node answered more than an observation may hold: a refusal, never a node caught mid-write. */
class LauncherObservationOversized extends Error {
  constructor(options: { cause: unknown }) {
    super('launcher-observation-oversized', options);
    this.name = 'LauncherObservationOversized';
  }
}

export async function readRemoteLauncher(input: {
  config: ReleaseDeployConfig;
  invocationId: string;
  sha: string;
  ssh: string;
  timeoutMs: number;
  /** Stage log bytes already shown; the reply carries the events after them. */
  progressFrom?: number;
}): Promise<LauncherObservation | null> {
  const { identity, node } = deploymentNodeOf(input.config, 'its launcher');
  let answer: DeploymentLauncherRead;
  try {
    answer = await askDeploymentNode({
      argv: deploymentNodeCommand({
        subject: 'launcher',
        identity,
        options: [
          '--invocationId',
          input.invocationId,
          '--sha',
          input.sha,
          '--progressFrom',
          String(input.progressFrom ?? 0),
          '--timeoutMs',
          String(Math.max(1, input.timeoutMs - LAUNCHER_CONNECTION_MS)),
        ],
      }),
      node,
      cwd: input.config.projectRoot,
      ssh: input.ssh,
      schema: DeploymentLauncherReadSchema,
      maxBytes: 2 * LAUNCHER_OBSERVATION_MAX_BYTES,
      timeoutMs: input.timeoutMs,
    });
  } catch (error) {
    if (overranCommandBound(error, 'timeout')) return null;
    if (overranCommandBound(error, 'output-budget'))
      throw new LauncherObservationOversized({ cause: error });
    /* A node that did not answer this time is asked again on the next poll, as a lost connection was. */
    if (isReleaseRefusal(error) && error.code === 'node-unanswered') return null;
    throw error;
  }
  if (answer.outcome === 'oversized')
    throw new LauncherObservationOversized({
      cause: new Error(
        `the observer answered more than ${LAUNCHER_OBSERVATION_MAX_BYTES} bytes`,
      ),
    });
  if (answer.outcome === 'unavailable') return null;
  return LauncherObservationSchema.parse(answer.observation);
}

/**
 * Resume observation by identity; this function never dispatches or cancels a release.
 *
 * Each stage and command the engine logs is reported once as it happens, and
 * the verdict line names the last stage and command, so an operator can tell a
 * long stage from a stuck one without reading the node.
 */
export async function observeDirectReleaseInvocation(input: {
  config: ReleaseDeployConfig;
  invocationId: string;
  sha: string;
  ssh?: string;
  observationTimeoutMs?: number;
  pollIntervalMs?: number;
  read?: (timeoutMs: number, progressFrom: number) => Promise<LauncherObservation | null>;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<unknown>;
  report?: (line: string) => void;
}): Promise<LauncherObservation> {
  const report = new LauncherProgressReport(input.report ?? operatorLine);
  try {
    const verified = await observeUntilVerdict(input, report);
    report.final('verified', '✓ production verified', verified);
    return verified;
  } catch (error) {
    if (error instanceof LauncherObservationError)
      report.final('failed', `✗ release ${error.reason}`, error.evidence);
    throw error;
  }
}

/** The first wait between two reads of a launcher's evidence; it doubles up to the poll interval. */
const OBSERVATION_FIRST_WAIT_MS = 100;

async function observeUntilVerdict(
  input: Parameters<typeof observeDirectReleaseInvocation>[0],
  report: LauncherProgressReport,
): Promise<LauncherObservation> {
  GitShaSchema.parse(input.sha);
  ReleaseInvocationIdSchema.parse(input.invocationId);
  const now = input.now ?? (() => performance.now());
  const sleep = input.sleep ?? Bun.sleep;
  const budget =
    input.observationTimeoutMs ?? (input.config.project.lockWaitSeconds + 3660) * 1000;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 86_400_000)
    throw new Error('invalid-observation-budget');
  const deadline = now() + budget;
  const interval = input.pollIntervalMs ?? 1000;
  if (!Number.isFinite(interval) || interval < 1 || interval > 10_000)
    throw new Error('invalid-observation-interval');
  /*
   * The wait between two reads starts short and doubles up to `interval` while nothing changes, and
   * starts short again after the node handed over new events. A fixed second cost every release half
   * a second on average after its verdict was already on the node; a long release still settles at
   * one read a second.
   */
  const firstWait = Math.min(OBSERVATION_FIRST_WAIT_MS, interval);
  let wait = firstWait;
  let unavailableSince: number | null = null;
  let acceptedSince: number | null = null;
  let last: LauncherObservation | null = null;
  while (now() < deadline) {
    let evidence: LauncherObservation | null;
    try {
      const timeoutMs = Math.max(1, Math.min(10_000, deadline - now()));
      evidence = await (input.read
        ? input.read(timeoutMs, report.cursor)
        : readRemoteLauncher({
            ...input,
            ssh: input.ssh ?? 'ssh',
            timeoutMs,
            progressFrom: report.cursor,
          }));
      if (evidence !== null) evidence = LauncherObservationSchema.parse(evidence);
    } catch (error) {
      /*
       * An answer that does not parse is the node caught mid-write, the way a non-zero exit is a
       * node that could not answer: both are unavailable for now, inside the same 30 s. Read every
       * 100 ms, a release finishing its evidence was caught half-written beside other runs and
       * refused although its engine had verified. An oversized answer stays a refusal at once.
       */
      if (error instanceof LauncherObservationOversized)
        throw new LauncherObservationError('observation-unavailable', last);
      evidence = null;
    }
    if (evidence === null) {
      unavailableSince ??= now();
      if (now() - unavailableSince >= 30_000)
        throw new LauncherObservationError('observation-unavailable', last);
    } else {
      if (
        evidence.launcher.invocationId !== input.invocationId ||
        evidence.launcher.sha !== input.sha
      )
        throw new LauncherObservationError('observation-unavailable', null);
      last = evidence;
      unavailableSince = null;
      // The verdict waits for every event before it: the node hands them over a window at a time.
      if (report.take(evidence)) {
        wait = firstWait;
        continue;
      }
      if (evidence.engine?.state === 'failed')
        throw new LauncherObservationError('engine-failed', evidence);
      if (evidence.launcher.state === 'terminal') {
        if (evidence.launcher.exitCode !== 0)
          throw new LauncherObservationError(
            evidence.engine?.state === 'verified'
              ? 'finalization-failed'
              : 'launcher-failed',
            evidence,
          );
        if (evidence.engine?.state === 'verified') return evidence;
        throw new LauncherObservationError('engine-not-admitted', evidence);
      }
      if (evidence.launcher.state === 'accepted') {
        acceptedSince ??= now();
        if (now() - acceptedSince >= 30_000)
          throw new LauncherObservationError('observation-unavailable', evidence);
      } else if (!evidence.alive)
        throw new LauncherObservationError('launcher-lost', evidence);
    }
    await sleep(Math.min(wait, Math.max(0, deadline - now())));
    wait = Math.min(interval, wait * 2);
  }
  throw new LauncherObservationError('observation-unavailable', last);
}
