import { mapConcurrently } from 'stitchkit/primitives';
import { observeProcessInstance, probeProcessOwner } from 'stitchkit/process';
import type { Actor } from '../../../src/actor.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import type { ReleaseProgressEvent } from '../progress/progress-contract.ts';
import type { ReleaseProgress } from '../progress/progress-stream.ts';
import { outsideReleaseProgress } from '../progress/progress-stream.ts';
import type { ReleaseCommandResult } from '../release/result-schema.ts';
import type {
  NodeRelease,
  NodeReleaseOutcome,
  NodeReleaseStage,
} from '../release-history/contract.ts';
import {
  hearMainRelease,
  isAskDue,
  loseReleaseCopy,
  type MainRelease,
  newReleaseCopy,
  type OpenReleaseCopy,
  type ReleaseLaunch,
  settleReleaseCopy,
} from '../release-history/copy.ts';
import { isEndedRelease } from '../release-history/fold.ts';
import { keepReleaseCopy } from '../release-history/launched.ts';
import { releaseHistoryRoot } from '../release-history/read.ts';
import { readOpenReleaseCopies } from '../release-history/store.ts';
import {
  knownNamesOfThisNode,
  type ReleaseHistoryPlace,
} from '../release-history/transfer.ts';
import { ReleaseInvocationFailure } from './invocation-failure.ts';
import { LauncherObservationError } from './launcher-observation.ts';
import { askNodeDeploymentRelease, type NodeAsk } from './node-ask.ts';
import type { DeployMode } from './schemas.ts';

/** How long the node may take to answer for a release; the release itself never waits for more. */
const ASK_BUDGET_MS = 10_000;
/** How many nodes one pass asks at the same time. */
const ASKED_AT_ONCE = 4;

type Ask = (input: {
  identity: ReleaseObservationIdentity;
  invocationId: string;
  node: NodeAsk;
}) => Promise<MainRelease>;

const askNode: Ask = (input) =>
  outsideReleaseProgress(() =>
    /* SSH reads nothing of the directory it starts in, and the checkout may be gone by now. */
    askNodeDeploymentRelease({ ...input, cwd: '/', timeoutMs: ASK_BUDGET_MS }),
  );

const textOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What a node is called until it says its own name: the host its releases enter by. */
function provisionalNodeName(sshHost: string): string {
  const host = sshHost.slice(sshHost.lastIndexOf('@') + 1).toLowerCase();
  return host.replaceAll(/[^a-z0-9-]/g, '-') || 'unnamed';
}

/**
 * Whether a release ended without this machine hearing how. A launcher that said how it stopped, and an
 * attempt that was read, are both an answer.
 */
export function isUnheardRelease(error: unknown): boolean {
  if (!(error instanceof ReleaseInvocationFailure)) return false;
  if (error.launchState !== 'ambiguous' || error.outcome !== undefined) return false;
  return !(
    error.cause instanceof LauncherObservationError &&
    error.cause.reason !== 'observation-unavailable'
  );
}

const OUTCOMES: Record<ReleaseCommandResult['status'], NodeReleaseOutcome> = {
  succeeded: 'verified',
  failed: 'failed',
  rejected: 'rejected',
  'no-op': 'no-op',
};

function withStage(
  copy: NodeRelease,
  event: Extract<ReleaseProgressEvent, { kind: 'stage.started' | 'stage.finished' }>,
): NodeRelease {
  if (event.stage === null) return copy;
  const running = event.kind === 'stage.started';
  const stage: NodeReleaseStage = {
    name: event.stage,
    state: running ? 'running' : 'passed',
    durationMs: null,
  };
  const others = copy.stages
    .filter(({ name }) => name !== event.stage)
    .map(
      (one): NodeReleaseStage =>
        running && one.state === 'running' ? { ...one, state: 'passed' } : one,
    );
  return {
    ...copy,
    stage: event.stage,
    stages: [...others, stage],
    updatedAt: event.at,
  };
}

function afterEvent(copy: NodeRelease, event: ReleaseProgressEvent): NodeRelease {
  if (event.kind === 'release.named')
    return { ...copy, version: event.version, tag: event.tag, updatedAt: event.at };
  if (event.kind === 'stage.started' || event.kind === 'stage.finished')
    return withStage(copy, event);
  return copy;
}

function afterResult(copy: NodeRelease, result: ReleaseCommandResult): NodeRelease {
  const outcome = OUTCOMES[result.status];
  const stopped = outcome === 'failed' || outcome === 'rejected';
  const stage = (stopped ? result.failure?.stage : null) ?? copy.stage;
  return {
    ...copy,
    outcome,
    sha: result.sha,
    previousSha: result.previousSha ?? result.rollback?.previousSha ?? copy.previousSha,
    attemptNumber: result.attemptNumber ?? copy.attemptNumber,
    stage,
    reason: stopped
      ? (result.failure?.engineDetail ?? result.failure?.detail ?? null)
      : null,
    stages: copy.stages.map(
      (one): NodeReleaseStage =>
        stopped && one.name === stage
          ? { ...one, state: 'failed' }
          : one.state === 'running'
            ? { ...one, state: 'passed' }
            : one,
    ),
    updatedAt: result.finishedAt,
    finishedAt: result.finishedAt,
    durationMs: Math.max(0, Date.parse(result.finishedAt) - Date.parse(copy.startedAt)),
  };
}

/** The copy of a release while this process launches it. */
interface LaunchedRelease {
  /**
   * Write how it ended, then the record of its node over it. `error` is what the release was stopped by, and
   * without a result nobody here knows how it went.
   */
  finish(result: ReleaseCommandResult | null, error?: unknown): Promise<void>;
}

const NOT_KEPT: LaunchedRelease = { finish: () => Promise.resolve() };

/**
 * Keep a copy of a release this machine launches on another one: from its start, stage by stage, to its end.
 *
 * It is beside the release and never in its way. Every write waits for the one before it and none is waited for
 * until the verdict is out; a history that cannot be written and a node that does not answer are said once and
 * change nothing. A release onto this very machine has no copy: its own journal tells of it. `actions` hands
 * the release to a hosted run and needs no way to the node, so its copy is settled later.
 */
export function keepLaunchedRelease(input: {
  config: ReleaseDeployConfig;
  mode: DeployMode;
  command: 'deploy' | 'rollback';
  invocationId: string;
  /** The commit it starts from; the release may name another one before it reaches its node. */
  sha: () => Promise<string>;
  actor: Actor;
  startedAt: Date;
  progress: ReleaseProgress;
  /** The history to keep it in and the names of this machine; its own without it. */
  place?: ReleaseHistoryPlace;
  ask?: Ask;
  report?: (line: string) => void;
}): LaunchedRelease {
  const { project } = input.config;
  const identity = resolveReleaseObservationIdentity(project);
  if (identity === null || (input.mode !== 'direct' && input.mode !== 'actions'))
    return NOT_KEPT;
  const root = input.place?.root ?? releaseHistoryRoot();
  const report = input.report ?? ((line: string) => console.error(line));
  const node: NodeAsk = {
    mode: 'ssh',
    sshHost: project.sshHost,
    ...(project.sshAgent ? { sshAgent: project.sshAgent } : {}),
  };
  const ask = () =>
    input.mode === 'direct'
      ? (input.ask ?? askNode)({ identity, invocationId: input.invocationId, node })
      : Promise.reject(new Error('the release was handed to a hosted run'));

  let copy: NodeRelease | null = null;
  let launch: ReleaseLaunch | null = null;
  let said = false;

  const begin = async (): Promise<void> => {
    const [names, main, own, sha] = await Promise.all([
      input.place?.ownNames ?? knownNamesOfThisNode(),
      // tolerates: a node that does not answer yet; the copy begins under the name of its host.
      ask().catch(() => null),
      observeProcessInstance(process.pid),
      input.sha(),
    ]);
    const nodeId = main?.nodeId ?? null;
    if (nodeId !== null && names.includes(nodeId)) return;
    launch = {
      sshHost: project.sshHost,
      ...(project.sshAgent ? { sshAgent: project.sshAgent } : {}),
      launcher: {
        pid: process.pid,
        instance: own.state === 'observed' ? own.instance : null,
      },
      askedAt: null,
    };
    copy = newReleaseCopy({
      id: input.invocationId,
      identity,
      sha,
      command: input.command,
      actor: input.actor,
      startedAt: input.startedAt.toISOString(),
      node: nodeId ?? provisionalNodeName(project.sshHost),
      launchedFrom: names[0] ?? null,
      cwd: input.config.projectRoot,
    });
    await keepReleaseCopy(root, copy, launch);
  };

  const kept = (action: () => Promise<void>): Promise<void> =>
    action().catch((error: unknown) => {
      if (!said)
        report(
          `⚠ release history: the copy of this release is not kept: ${textOf(error)}`,
        );
      said = true;
    });
  let written = kept(begin);
  const change = (edit: (copy: NodeRelease) => NodeRelease): void => {
    written = written.then(() =>
      kept(async () => {
        if (copy === null) return;
        const next = edit(copy);
        if (next === copy) return;
        copy = next;
        await keepReleaseCopy(root, copy, launch);
      }),
    );
  };
  const unwatch = input.progress.watch((event) => {
    if (
      event.kind === 'release.named' ||
      event.kind === 'stage.started' ||
      event.kind === 'stage.finished'
    )
      change((it) => afterEvent(it, event));
  });

  return {
    async finish(result, error) {
      unwatch();
      const unheard = result === null || isUnheardRelease(error);
      change((it) =>
        unheard
          ? loseReleaseCopy(result === null ? it : { ...it, sha: result.sha }, new Date())
          : afterResult(it, result),
      );
      await written;
      await kept(async () => {
        if (copy === null) return;
        /* Nothing was released, so no node has a record of it to wait for. */
        if (copy.outcome === 'no-op') return await keepReleaseCopy(root, copy, null);
        // tolerates: a node that does not answer; the copy stays open, and the pass of the machine asks again.
        const main = await ask().catch(() => null);
        const now = new Date();
        const heard =
          main === null
            ? { release: copy, ended: false }
            : hearMainRelease(copy, main, now);
        const left =
          launch === null
            ? null
            : {
                ...launch,
                launcher: null,
                askedAt: input.mode === 'direct' ? now.toISOString() : null,
              };
        await keepReleaseCopy(root, heard.release, heard.ended ? null : left);
      });
    },
  };
}

async function isLauncherGone({ launch }: OpenReleaseCopy): Promise<boolean> {
  if (launch.launcher === null) return true;
  const { pid, instance } = launch.launcher;
  const owner = await probeProcessOwner(pid, instance);
  return (
    owner.liveness === 'gone' ||
    owner.identity === 'different-boot' ||
    owner.identity === 'reused-pid'
  );
}

/** What a pass over the open copies did. */
export interface SettledReleases {
  /** The copies that waited for the last word of their node. */
  readonly open: number;
  /** The ones that have it now. */
  readonly settled: number;
  readonly unanswered: readonly { id: string; node: string | null; why: string }[];
}

/**
 * Ask the nodes for the releases this machine launched and has not heard the end of. A copy whose launcher
 * still works is its to write. One that cannot be asked for says `unknown` until its node answers.
 */
export async function settleLaunchedReleases(
  input: {
    root?: string;
    /** Ask for every open copy, also the ones asked for a while ago. */
    all?: boolean;
    ask?: Ask;
    now?: () => Date;
  } = {},
): Promise<SettledReleases> {
  const root = input.root ?? releaseHistoryRoot();
  const now = input.now ?? (() => new Date());
  const open = await readOpenReleaseCopies(root);
  const settled = await mapConcurrently(open, {
    limit: ASKED_AT_ONCE,
    run: async (one): Promise<{ settled: boolean; why: string | null }> => {
      const { release, launch } = one;
      if (!release.copy) {
        await keepReleaseCopy(root, release, null);
        return { settled: true, why: null };
      }
      if (!(await isLauncherGone(one))) return { settled: false, why: null };
      if (!input.all && !isAskDue(one, now())) return { settled: false, why: null };
      let main: MainRelease | null = null;
      let why: string | null = null;
      try {
        main = await (input.ask ?? askNode)({
          identity: ReleaseObservationIdentitySchema.parse(release.identity),
          invocationId: release.id,
          node: {
            mode: 'ssh',
            sshHost: launch.sshHost,
            ...(launch.sshAgent ? { sshAgent: launch.sshAgent } : {}),
          },
        });
      } catch (error) {
        why = textOf(error);
      }
      const next = settleReleaseCopy(one, main, now());
      await keepReleaseCopy(root, next.release, next.launch);
      return {
        settled: next.launch === null && isEndedRelease(next.release.outcome),
        why,
      };
    },
  });
  return {
    open: open.length,
    settled: settled.filter((one) => one.settled).length,
    unanswered: settled.flatMap(({ why }, index) => {
      const release = open[index]?.release;
      return why === null || release === undefined
        ? []
        : [{ id: release.id, node: release.node, why }];
    }),
  };
}
