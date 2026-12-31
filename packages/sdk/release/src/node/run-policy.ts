import path from 'node:path';
import type { WorkOwner } from 'stitchkit/service-host/work';
import type { Actor } from '../../../src/actor.ts';
import type {
  RunProgressKind,
  RunProgressVisibility,
} from '../../../src/run-progress-contract.ts';
import type { OutOfTurnWord } from '../../../src/run-times.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { admitRun, type RunAdmissionOutcome } from '../run/admission.ts';
import { enterRunQueue, type RunLineEntry } from '../run/admission-queue.ts';
import { type RunEnvelopeResolution, resolveRunEnvelope } from '../run/envelope.ts';
import type { RunBudget, RunEnvelopePolicy } from '../run/envelope-contract.ts';
import { resolveVerifiedRunLauncher } from '../run/launcher-origin.ts';
import { resolveRunCwd } from '../run/run-cwd.ts';
import type { RunDescription } from '../run/run-description.ts';
import type { RunExpectation } from '../run/run-expected.ts';
import { resolveRunActor, runInitiatorOf } from '../run/run-origin.ts';
import type { RaiseWord } from '../run/run-raises.ts';
import { liveRunScopes } from '../run/scope-census.ts';
import type { ShortRunRequest } from '../run/short-place.ts';
import { RunWorkloadError } from '../run/workload/errors.ts';
import { workloadMemoryRequest } from '../run/workload/headroom.ts';
import { ownCgroup } from '../system/cgroup-memory.ts';
import { machineOverload } from './machine-overload.ts';
import { readNodeProfileStateRoot } from './profile-state-root.ts';
import { readNodeRunPriority } from './run-priorities.ts';
import { type NodeRunQueuePolicy, readNodeRunQueuePolicy } from './run-queue-policy.ts';
import { runEnvelopePolicyOf } from './settings/checks.ts';
import { readNodeSettings } from './settings/node-settings.ts';

/** The node's run policy, its config directory and the state root its runs register under by default. */
interface NodeRunPolicy {
  policy: RunEnvelopePolicy;
  stateRoot: string;
  policyDirectory: string;
}

/**
 * The node's run policy, and where its runs register, or `null` on a node that sets no budget.
 *
 * Read from the settings of the node, so an unrelated or newer field of its profile never blinds a
 * run; the profile is asked only for its state root, and only when no `queue-folder` is set.
 */
export async function readNodeRunPolicy(
  profileFile?: string,
): Promise<NodeRunPolicy | null> {
  const resolvedProfileFile = await resolveHostAppsProfileFile(
    profileFile ? { profileFile } : {},
  );
  const policyDirectory = path.dirname(resolvedProfileFile);
  const policy = readNodeSettings(policyDirectory, runEnvelopePolicyOf);
  if (policy === null) return null;
  if (policy.admissionRoot !== undefined)
    return { policy, stateRoot: policy.admissionRoot, policyDirectory };
  const stateRoot = await readNodeProfileStateRoot(resolvedProfileFile);
  if (stateRoot === null)
    throw new RunWorkloadError(
      'run-node-profile-unreadable',
      `node profile ${resolvedProfileFile} is missing and the setting queue-folder is not set`,
    );
  return { policy, stateRoot, policyDirectory };
}

/**
 * What this node grants a run: a budget it will be held to, and a place among
 * the runs already here.
 *
 * Both answers come from the node's own profile, because a repository cannot
 * know what else lives on the machine it is about to run on — the same border
 * the kill timeout and the port quarantine already sit on.
 *
 * These two functions used to live in `scripts/coverage-floor.ts`, which made
 * the repository's own gate script the only place the policy existed and left a
 * package test importing upward out of its package to reach it. The policy is
 * release-domain logic: read the node profile, decide, refuse by name. The
 * script is one caller of it.
 */
export async function nodeRunEnvelope(
  profileFile?: string,
  limits: {
    runtimeMaxSeconds?: number;
    cpuWeight?: number;
    memoryMb?: number;
    unit?: string;
    cgroupRoot?: string;
  } = {},
): Promise<RunEnvelopeResolution | null> {
  const node = await readNodeRunPolicy(profileFile);
  if (!node) return null;
  const requestedBudget =
    limits.memoryMb === undefined
      ? undefined
      : { ...node.policy.budget, memoryMb: limits.memoryMb };
  return resolveRunEnvelope({
    policy: node.policy,
    ...(requestedBudget === undefined ? {} : { requestedBudget }),
    ...(limits.runtimeMaxSeconds === undefined
      ? {}
      : { runtimeMaxSeconds: limits.runtimeMaxSeconds }),
    ...(limits.cpuWeight === undefined ? {} : { cpuWeight: limits.cpuWeight }),
    ...(limits.unit === undefined ? {} : { unit: limits.unit }),
    ...(limits.cgroupRoot === undefined ? {} : { cgroupRoot: limits.cgroupRoot }),
  });
}

/**
 * Ask this node for one of its run places.
 *
 * Absent from a node that declares no envelope: with no policy there is no
 * number to enforce, and inventing one would be this program deciding how busy
 * somebody else's machine may be. A node that declares an envelope enforces the
 * `concurrentRuns` in it — until this existed, that number was checked only
 * against itself and every run that asked was admitted.
 */
export async function nodeRunAdmission(
  input: {
    label: string;
    profileFile?: string;
    signal?: AbortSignal;
    waitMs?: number;
    /** The caller's entry in the node's line, when it stands in it (`enterNodeRunQueue`). */
    waitId?: string;
    /** Pre-resolved bounded envelope so admission records the exact unit the caller launches. */
    envelope?: Extract<RunEnvelopeResolution, { status: 'bounded' }>;
    /** What the run is counted at beside the others (`promisedBudget`); its whole budget by default. */
    promised?: RunBudget;
    /** Where the cgroup hierarchy is mounted; a test points it at a fixture tree. */
    cgroupRoot?: string;
    /** This process's cgroup; defaults to the real one. */
    ownCgroup?: string | null;
    /** The project the place is given for, written beside the admission with the run's scope. */
    project?: string | null;
    /** Working directory (checkout root) the run was started in; defaults to `process.cwd()`. */
    cwd?: string | null;
    /** Boundary-verified launcher override; resolved from the caller's environment and cgroup by default. */
    launchedBy?: WorkOwner | null;
    /** Typed workload kind declared by the run. */
    kind?: RunProgressKind | null;
    task?: string | null;
    /** Structured actor override; resolved via `resolveActorAsync()` by default. */
    actor?: Actor | null;
    /** The word it asks to start out of turn by. */
    outOfTurn?: OutOfTurnWord;
    /** Take the short place when no ordinary one is to be had. */
    short?: ShortRunRequest;
    /** What the node knows of its length (`knownRun`). */
    expected?: RunExpectation;
    /** Shared resources the run declares with `--needs`. */
    needs?: readonly string[];
    /** The caller keeps the run in the history of the node, so its number is told of. */
    numbered?: boolean;
    /** Told what of the machine could not be measured (`machineOverload`). */
    onUnmeasured?: (what: string, detail: string) => void;
  } = { label: 'run' },
): Promise<RunAdmissionOutcome | null> {
  input.signal?.throwIfAborted();
  const node = await readNodeRunPolicy(input.profileFile);
  if (!node) return null;
  if (node.policy.diskReserveBytes !== undefined)
    return {
      status: 'refused',
      reason: 'run-admission-resource-scope-required',
      detail:
        'This node declares disk reserve. Use runNodeWorkload/node-workload-run so the reservation survives until the entire scope is empty.',
    };
  const slice = node.policy.placement?.slice;
  const envelope = input.envelope ?? (await resolveRunEnvelope({ policy: node.policy }));
  const launchedBy =
    input.launchedBy === undefined
      ? await resolveVerifiedRunLauncher({ project: input.project ?? null })
      : input.launchedBy;
  const actor = input.actor === undefined ? await resolveRunActor() : input.actor;
  const cwd = resolveRunCwd(input.cwd);
  const resourceLocks = readNodeSettings(
    node.policyDirectory,
    (all) => all['resource-locks'],
  );
  return admitRun({
    stateRoot: node.policy.admissionRoot ?? node.stateRoot,
    concurrentRuns: node.policy.concurrentRuns,
    label: input.label,
    ...(input.numbered ? { numbered: { visibility: 'group' as const } } : {}),
    ...(cwd === null ? {} : { cwd }),
    ...(input.waitId === undefined ? {} : { waitId: input.waitId }),
    ...(launchedBy ? { launchedBy } : {}),
    initiator: runInitiatorOf(launchedBy),
    actor,
    ...(input.outOfTurn ? { outOfTurn: { word: input.outOfTurn } } : {}),
    ...(input.short ? { short: input.short } : {}),
    ...(input.expected ? { expected: input.expected } : {}),
    ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
    resourceLocks,
    deliveryLimitMs: deliveryLimitMs(node.policyDirectory),
    ...machineOverload(
      {
        policyDirectory: node.policyDirectory,
        stateRoot: node.policy.admissionRoot ?? node.stateRoot,
      },
      input.onUnmeasured,
    ).limits,
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.task ? { task: input.task } : {}),
    ...(envelope.status === 'bounded'
      ? {
          place: {
            project: input.project ?? null,
            unit: envelope.unit,
            manager: envelope.manager,
          },
          memory: workloadMemoryRequest(input.promised ?? envelope.budget, {
            scratchRoot: node.policy.admissionRoot ?? node.stateRoot,
            unit: envelope.unit,
            manager: envelope.manager,
            ...(slice === undefined ? {} : { slice }),
          }),
        }
      : {}),
    ...(slice === undefined
      ? {}
      : {
          liveScopes: await liveRunScopes({
            slice,
            own: input.ownCgroup === undefined ? ownCgroup() : input.ownCgroup,
            ...(input.cgroupRoot === undefined ? {} : { cgroupRoot: input.cgroupRoot }),
          }),
        }),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.waitMs === undefined ? {} : { waitMs: input.waitMs }),
  });
}

/** How long a run waits before it takes the next place before a delivery (the setting `delivery-wait-limit`). */
export const deliveryLimitMs = (policyDirectory: string): number =>
  readNodeSettings(policyDirectory, (all) => all['delivery-wait-limit']) * 60_000;

/** The active run queue configuration on this node: full Linux envelope or lightweight file-lock queue. */
type ResolvedNodeQueueState =
  | {
      mode: 'envelope';
      policy: RunEnvelopePolicy;
      stateRoot: string;
      policyDirectory: string;
      concurrentRuns: number;
      visibility: RunProgressVisibility;
    }
  | {
      mode: 'queue-only';
      queuePolicy: NodeRunQueuePolicy;
      stateRoot: string;
      policyDirectory: string;
      concurrentRuns: number;
      visibility: RunProgressVisibility;
    };

/**
 * How this node queues its runs: with a budget the system holds (`run-budget`), or by a number of
 * places alone (`places`), which is all a node without Linux cgroups can keep.
 */
export async function resolveNodeQueueState(
  profileFile?: string,
): Promise<ResolvedNodeQueueState | null> {
  const envelope = await readNodeRunPolicy(profileFile);
  if (envelope !== null) {
    return {
      mode: 'envelope',
      policy: envelope.policy,
      stateRoot: envelope.policy.admissionRoot ?? envelope.stateRoot,
      policyDirectory: envelope.policyDirectory,
      concurrentRuns: envelope.policy.concurrentRuns,
      visibility: 'group',
    };
  }
  const queuePolicy = await readNodeRunQueuePolicy(profileFile);
  if (queuePolicy === null) return null;
  return {
    mode: 'queue-only',
    queuePolicy,
    stateRoot: queuePolicy.stateRoot,
    policyDirectory: queuePolicy.policyDirectory,
    concurrentRuns: queuePolicy.concurrentRuns,
    visibility: queuePolicy.visibility,
  };
}

/**
 * Stand in this node's line for a run place, where the holders are written, or `null` on a node
 * that declares no run policy and so has no line. The budget is the one the place will give, and
 * the priority is the one the node names for the project (the setting `priorities`).
 */
export async function enterNodeRunQueue(input: {
  label: string;
  waitSeconds: number;
  project?: string | null;
  /** Working directory (checkout root) the waiting run was started in; defaults to `process.cwd()`. */
  cwd?: string | null;
  workload?: { unit: string; manager: 'user' | 'system' };
  launchedBy?: WorkOwner | null;
  kind?: RunProgressKind | null;
  task?: string | null;
  /** Structured actor override; resolved via `resolveActorAsync()` by default. */
  actor?: Actor | null;
  /** The word it asks to start out of turn by: it stands first in the line. */
  outOfTurn?: OutOfTurnWord;
  /** Why it goes first in the line without starting out of turn: a common check of a batch. */
  goesFirst?: RaiseWord;
  /** What the node knows of its length (`knownRun`). */
  expected?: RunExpectation;
  /** Shared resources the run declares with `--needs`. */
  needs?: readonly string[];
  /** What it is for and will do, for a caller that takes it from `leave` when the run starts. */
  description?: RunDescription;
  /** What makes it the same check as another run of its session (`repeatKeyOf`). */
  repeatKey?: string | null;
  memoryMb?: number;
  profileFile?: string;
  signal?: AbortSignal;
  waitMs?: number;
}): Promise<(Pick<RunLineEntry, 'waitId' | 'leave'> & Partial<RunLineEntry>) | null> {
  input.signal?.throwIfAborted();
  const node = await resolveNodeQueueState(input.profileFile);
  if (!node) return null;
  input.signal?.throwIfAborted();
  const requestedBudget =
    node.mode === 'envelope' && input.memoryMb !== undefined
      ? { ...node.policy.budget, memoryMb: input.memoryMb }
      : undefined;
  const envelope =
    node.mode === 'envelope'
      ? await resolveRunEnvelope({
          policy: node.policy,
          ...(requestedBudget === undefined ? {} : { requestedBudget }),
        })
      : null;
  const project = input.project ?? null;
  const launchedBy =
    input.launchedBy === undefined
      ? await resolveVerifiedRunLauncher({ project })
      : input.launchedBy;
  const actor = input.actor === undefined ? await resolveRunActor() : input.actor;
  const cwd = resolveRunCwd(input.cwd);
  return enterRunQueue({
    stateRoot: node.stateRoot,
    /* A wait for something elsewhere is no run whose end anybody is told. */
    ...(input.kind === 'wait' ? {} : { numbered: { visibility: node.visibility } }),
    label: input.label,
    waitSeconds: input.waitSeconds,
    project,
    ...(cwd === null ? {} : { cwd }),
    priority: readNodeRunPriority(project, node.policyDirectory),
    ...(envelope?.status === 'bounded' ? { budget: envelope.budget } : {}),
    ...(input.description ? { description: input.description } : {}),
    ...(input.repeatKey ? { repeatKey: input.repeatKey } : {}),
    ...(input.workload ? { workload: input.workload } : {}),
    ...(launchedBy ? { launchedBy } : {}),
    initiator: runInitiatorOf(launchedBy),
    actor,
    ...(input.outOfTurn ? { outOfTurn: input.outOfTurn } : {}),
    ...(input.goesFirst ? { goesFirst: input.goesFirst } : {}),
    ...(input.expected ? { expected: input.expected } : {}),
    ...(input.needs && input.needs.length > 0 ? { needs: input.needs } : {}),
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.task ? { task: input.task } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.waitMs === undefined ? {} : { waitMs: input.waitMs }),
  });
}
