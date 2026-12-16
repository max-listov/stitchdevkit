import { readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { hostAppsPlatformPaths } from '../../packages/sdk/release/src/host-apps/paths.ts';
import { resolveNodeQueueState } from '../../packages/sdk/release/src/node/run-policy.ts';
import { passportProjectOf } from '../../packages/sdk/release/src/product/passport-project.ts';
import {
  type NodeQueueHolder,
  type NodeQueueWaiter,
  readNodeQueue,
} from '../../packages/sdk/release/src/run/node-queue.ts';
import {
  NODE_ROOT_ENVIRONMENT,
  REFUSE_REAL_NODE_ROOT_ENVIRONMENT,
} from '../../packages/sdk/src/node-target-root.ts';
import type { NodeRunProgress } from '../../packages/sdk/src/run-progress-contract.ts';
import { readRunProgressFiles } from '../../packages/sdk/src/run-progress-files.ts';

export type ProcessCwdProbe =
  | { readonly status: 'ok'; readonly cwd: string }
  | { readonly status: 'gone' }
  | { readonly status: 'unavailable' };

export interface ActiveVerifyGuardOptions {
  readonly profileFile?: string;
  readonly targetRoot?: string;
  readonly homeDirectory?: string;
  readonly readQueue?: typeof readNodeQueue;
  readonly readProgressRuns?: () => Promise<readonly NodeRunProgress[]>;
  readonly readProcessCwd?: (pid: number) => Promise<ProcessCwdProbe>;
  readonly readConsumerProject?: (consumerRoot: string) => Promise<string | null>;
}

const BLOCKING_RUN_KINDS: ReadonlySet<string> = new Set(['verify', 'gate']);

function errorCodeOf(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

async function canonicalPath(target: string): Promise<string> {
  // tolerates: a removed or inaccessible path falls back to lexical normalization so overlap checks stay deterministic.
  return await realpath(target).catch(() => path.resolve(target));
}

function isSameOrInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function pathsOverlap(left: string, right: string): boolean {
  return isSameOrInside(left, right) || isSameOrInside(right, left);
}

async function readLinuxProcessCwd(pid: number): Promise<ProcessCwdProbe> {
  if (process.platform !== 'linux') return { status: 'unavailable' };
  try {
    const cwd = await readlink(`/proc/${pid}/cwd`);
    return { status: 'ok', cwd };
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === 'ENOENT' || code === 'ESRCH') return { status: 'gone' };
    return { status: 'unavailable' };
  }
}

async function loadProgressRuns(
  profileFile: string | undefined,
  override?: ActiveVerifyGuardOptions['readProgressRuns'],
): Promise<readonly NodeRunProgress[]> {
  try {
    if (override !== undefined) return await override();
    const state = await resolveNodeQueueState(profileFile);
    if (state === null) return [];
    return await readRunProgressFiles(path.join(state.stateRoot, 'run-progress'));
  } catch {
    // tolerates: unreadable run-progress sidecars never drop queue-holder protection; Tier 2 /proc/<pid>/cwd and Tier 3 project attribution still apply.
    return [];
  }
}

function describeHolderMatch(
  holder: NodeQueueHolder,
  effectiveKind: string,
  consumerRoot: string,
  basis: string,
): string {
  const projectPart = holder.project ? `, project ${holder.project}` : '';
  return `dev-delivery-active-verify-refused: refusing to modify ${consumerRoot} while ${effectiveKind} run ${JSON.stringify(holder.label)} (PID ${holder.pid}, admission ${holder.id}${projectPart}, started ${holder.admittedAt}, matched by ${basis}) is active on this checkout`;
}

function describeWaiterMatch(
  waiter: NodeQueueWaiter,
  consumerRoot: string,
  basis: string,
): string {
  const projectPart = waiter.project ? `, project ${waiter.project}` : '';
  return `dev-delivery-active-verify-refused: refusing to modify ${consumerRoot} while queued ${waiter.kind ?? 'verify'} run ${JSON.stringify(waiter.label)} (PID ${waiter.pid}, queue position ${waiter.position}${projectPart}, waiting since ${waiter.waitingSince}, matched by ${basis}) is waiting on this checkout`;
}

/**
 * Refuse mutating a consumer checkout (`dev:deliver`, `dev:restore`, `dev:deliver --preview`)
 * whenever the node's DevKit run queue holds or queues a `verify` (or `gate`) run for the same
 * checkout. Uses a strict three-tier checkout match so a run on a different checkout of the same
 * project never causes a false refusal while raw `devkit run --kind verify -- <cmd>` runs without
 * `run-progress` are still caught via `/proc/<pid>/cwd`.
 */
export async function assertNoActiveVerifyForConsumer(
  consumerRootInput: string,
  options?: ActiveVerifyGuardOptions,
): Promise<void> {
  const consumerRoot = path.resolve(consumerRootInput);
  const explicitProfileFile =
    options?.profileFile ??
    (options?.targetRoot !== undefined || options?.homeDirectory !== undefined
      ? hostAppsPlatformPaths({
          ...(options?.targetRoot !== undefined
            ? { targetRoot: options.targetRoot }
            : {}),
          ...(options?.homeDirectory !== undefined
            ? { homeDirectory: options.homeDirectory }
            : {}),
        }).profileFile
      : undefined);

  /*
   * Isolated test subprocesses may set DEVKIT_REFUSE_REAL_NODE_ROOT=1 without staging a
   * DEVKIT_NODE_ROOT; skip host-queue inspection there rather than triggering real-node-root-refused.
   */
  if (explicitProfileFile === undefined && options?.readQueue === undefined) {
    if (Bun.env[REFUSE_REAL_NODE_ROOT_ENVIRONMENT] === '1') {
      const envRoot = Bun.env[NODE_ROOT_ENVIRONMENT];
      if (envRoot === undefined || path.resolve(envRoot) === '/') return;
    }
  }

  const queue = await (options?.readQueue ?? readNodeQueue)(
    explicitProfileFile !== undefined ? { profileFile: explicitProfileFile } : {},
  );
  if (queue.status === 'unmanaged') return;
  if (queue.status === 'unavailable') {
    throw new Error(
      `dev-delivery-verify-queue-unavailable: cannot inspect active node runs before modifying ${consumerRoot} (${queue.reason}${queue.detail ? `: ${queue.detail}` : ''})`,
    );
  }

  const candidateHolders = queue.holders.filter(
    (holder) => holder.kind === null || BLOCKING_RUN_KINDS.has(holder.kind),
  );
  const candidateWaiters = queue.waiters.filter(
    (waiter) => waiter.kind !== null && BLOCKING_RUN_KINDS.has(waiter.kind),
  );
  if (candidateHolders.length === 0 && candidateWaiters.length === 0) return;

  const canonicalConsumer = await canonicalPath(consumerRoot);
  const readCwd = options?.readProcessCwd ?? readLinuxProcessCwd;
  const progressRuns =
    candidateHolders.length > 0
      ? await loadProgressRuns(explicitProfileFile, options?.readProgressRuns)
      : [];

  let cachedConsumerProject: string | null | undefined;
  const consumerProject = async (): Promise<string | null> => {
    if (cachedConsumerProject === undefined) {
      cachedConsumerProject = await (options?.readConsumerProject ?? passportProjectOf)(
        consumerRoot,
      );
    }
    return cachedConsumerProject;
  };

  for (const holder of candidateHolders) {
    const admissionProgress = progressRuns.filter((run) => run.admissionId === holder.id);
    const runningProgress = admissionProgress.filter((run) => run.status === 'running');
    const effectiveKind =
      holder.kind ??
      runningProgress.find((run) => BLOCKING_RUN_KINDS.has(run.kind))?.kind ??
      null;
    if (effectiveKind === null || !BLOCKING_RUN_KINDS.has(effectiveKind)) continue;

    /* Tier 1: run-progress cwd joined by admissionId (authoritative when present). */
    const preferredProgress =
      runningProgress.length > 0 ? runningProgress : admissionProgress;
    const progressCwds = preferredProgress
      .map((run) => run.cwd)
      .filter((cwd): cwd is string => typeof cwd === 'string' && cwd.length > 0);
    if (progressCwds.length > 0) {
      for (const cwd of progressCwds) {
        const canonicalRunCwd = await canonicalPath(cwd);
        if (pathsOverlap(canonicalRunCwd, canonicalConsumer)) {
          throw new Error(
            describeHolderMatch(
              holder,
              effectiveKind,
              consumerRoot,
              `run-progress cwd ${cwd}`,
            ),
          );
        }
      }
      continue;
    }

    /* Tier 2: Linux /proc/<pid>/cwd (catches raw `devkit run --kind verify -- <cmd>` without run-progress). */
    const cwdProbe = await readCwd(holder.pid);
    if (cwdProbe.status === 'gone') continue;
    if (cwdProbe.status === 'ok') {
      const canonicalRunCwd = await canonicalPath(cwdProbe.cwd);
      if (pathsOverlap(canonicalRunCwd, canonicalConsumer)) {
        throw new Error(
          describeHolderMatch(
            holder,
            effectiveKind,
            consumerRoot,
            `process cwd ${cwdProbe.cwd}`,
          ),
        );
      }
      continue;
    }

    /* Tier 3: fallback to project attribution only when cwd cannot be observed. */
    const project = await consumerProject();
    if (holder.project !== null && project !== null && holder.project === project) {
      throw new Error(
        describeHolderMatch(
          holder,
          effectiveKind,
          consumerRoot,
          `project ${project} (process cwd unavailable)`,
        ),
      );
    }
  }

  for (const waiter of candidateWaiters) {
    const cwdProbe = await readCwd(waiter.pid);
    if (cwdProbe.status === 'gone') continue;
    if (cwdProbe.status === 'ok') {
      const canonicalRunCwd = await canonicalPath(cwdProbe.cwd);
      if (pathsOverlap(canonicalRunCwd, canonicalConsumer)) {
        throw new Error(
          describeWaiterMatch(waiter, consumerRoot, `process cwd ${cwdProbe.cwd}`),
        );
      }
      continue;
    }
    const project = await consumerProject();
    if (waiter.project !== null && project !== null && waiter.project === project) {
      throw new Error(
        describeWaiterMatch(
          waiter,
          consumerRoot,
          `project ${project} (process cwd unavailable)`,
        ),
      );
    }
  }
}
