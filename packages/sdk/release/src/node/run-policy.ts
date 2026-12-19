import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { WorkOwner } from 'stitchkit/service-host/work';
import { z } from 'zod';
import type { Actor } from '../../../src/actor.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/index.ts';
import type {
  RunProgressKind,
  RunProgressVisibility,
} from '../../../src/run-progress-contract.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { admitRun, type RunAdmissionOutcome } from '../run/admission.ts';
import { enterRunQueue } from '../run/admission-queue.ts';
import {
  type RunEnvelopePolicy,
  RunEnvelopePolicySchema,
  type RunEnvelopeResolution,
  resolveRunEnvelope,
} from '../run/envelope.ts';
import { resolveVerifiedRunLauncher } from '../run/launcher-origin.ts';
import { resolveRunActor, runInitiatorOf } from '../run/run-origin.ts';
import { liveRunScopes } from '../run/scope-census.ts';
import { RunWorkloadError } from '../run/workload/errors.ts';
import { measureWorkloadMemory } from '../run/workload/headroom.ts';
import { ownCgroup } from '../system/cgroup-memory.ts';
import { formatPolicyIoDetail, readNodeProfileStateRoot } from './profile-state-root.ts';
import { readNodeRunPriorities, runPriorityOf } from './run-priorities.ts';
import { type NodeRunQueuePolicy, readNodeRunQueuePolicy } from './run-queue-policy.ts';

/** The file beside the node profile that carries the full run policy. */
export const NODE_RUN_ENVELOPE_FILE = 'run-envelope.json';

/** The run policy file; any other schema, `node-run-envelope/v1` included, is refused by name. */
export const NodeRunEnvelopeFileSchema = z.strictObject({
  schema: z.literal('node-run-envelope/v2'),
  policy: RunEnvelopePolicySchema,
});

/** The node's run policy, its config directory and the state root its runs register under by default. */
interface NodeRunPolicy {
  policy: RunEnvelopePolicy;
  stateRoot: string;
  policyDirectory: string;
}

/**
 * The node's run policy, and where its runs register.
 *
 * Beside the profile rather than inside it: the envelope file is read first so
 * unrelated or newer fields in `apps-profile.json` never blind run-policy or
 * queue observers. When `run-envelope.json` is absent, this returns `null`
 * without reading the profile; when `policy.admissionRoot` is declared, the
 * profile is not read either. Only when `policy.admissionRoot` is omitted does
 * this read `stateRoot` minimally from the sibling profile. A present policy
 * file (or needed `stateRoot`) that does not parse is refused by name with the
 * file path and failing field, never read as «no policy».
 */
export async function readNodeRunPolicy(
  profileFile?: string,
): Promise<NodeRunPolicy | null> {
  const resolvedProfileFile = await resolveHostAppsProfileFile(
    profileFile ? { profileFile } : {},
  );
  const policyDirectory = path.dirname(resolvedProfileFile);
  const file = path.join(policyDirectory, NODE_RUN_ENVELOPE_FILE);
  // Synchronous: the node event indexer reads it twice every two seconds, and a pool round trip costs more.
  let raw: string | null;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (!isMissing(error))
      throw new RunWorkloadError(
        'run-envelope-unreadable',
        `node policy IO failed for ${file} (${formatPolicyIoDetail(error)})`,
        { cause: error },
      );
    raw = null;
  }
  if (raw === null) return null;
  const parsedJson = parseJsonOrNull(raw);
  if (parsedJson === null) {
    throw new RunWorkloadError('run-envelope-unreadable', `${file} is not valid JSON`);
  }
  const parsed = NodeRunEnvelopeFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new RunWorkloadError(
      'run-envelope-unreadable',
      `${file} is not a node-run-envelope/v2 document: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
        .join('; ')}`,
    );
  }
  const { policy } = parsed.data;
  if (policy.admissionRoot !== undefined) {
    return { policy, stateRoot: policy.admissionRoot, policyDirectory };
  }
  const stateRoot = await readNodeProfileStateRoot(
    resolvedProfileFile,
    'run-envelope-unreadable',
  );
  if (stateRoot === null) {
    throw new RunWorkloadError(
      'run-envelope-unreadable',
      `node profile ${resolvedProfileFile} is missing and ${file} declares no policy.admissionRoot`,
    );
  }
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
    /** Where the cgroup hierarchy is mounted; a test points it at a fixture tree. */
    cgroupRoot?: string;
    /** This process's cgroup; defaults to the real one. */
    ownCgroup?: string | null;
    /** The project the place is given for, written beside the admission with the run's scope. */
    project?: string | null;
    /** Boundary-verified launcher override; resolved from the caller's environment and cgroup by default. */
    launchedBy?: WorkOwner | null;
    /** Typed workload kind declared by the run. */
    kind?: RunProgressKind | null;
    task?: string | null;
    /** Structured actor override; resolved via `resolveActorAsync()` by default. */
    actor?: Actor | null;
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
  return admitRun({
    stateRoot: node.policy.admissionRoot ?? node.stateRoot,
    concurrentRuns: node.policy.concurrentRuns,
    label: input.label,
    ...(input.waitId === undefined ? {} : { waitId: input.waitId }),
    ...(launchedBy ? { launchedBy } : {}),
    initiator: runInitiatorOf(launchedBy),
    actor,
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.task ? { task: input.task } : {}),
    ...(envelope.status === 'bounded'
      ? {
          place: {
            project: input.project ?? null,
            unit: envelope.unit,
            manager: envelope.manager,
          },
          memory: {
            budget: envelope.budget,
            measureAvailableBytes: () =>
              measureWorkloadMemory({
                scratchRoot: node.policy.admissionRoot ?? node.stateRoot,
                unit: envelope.unit,
                manager: envelope.manager,
                ...(slice === undefined ? {} : { slice }),
              }),
          },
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
 * Resolve whichever run queue mode this node declares: full `run-envelope.json` first, then
 * optional lightweight `run-queue-policy.json` (used on macOS or hosts without Linux cgroups).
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
  const queuePolicy = await readNodeRunQueuePolicy(profileFile ? { profileFile } : {});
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
 * the priority is the one the node names for the project (`run-priorities.json`).
 */
export async function enterNodeRunQueue(input: {
  label: string;
  waitSeconds: number;
  project?: string | null;
  workload?: { unit: string; manager: 'user' | 'system' };
  launchedBy?: WorkOwner | null;
  kind?: RunProgressKind | null;
  task?: string | null;
  /** Structured actor override; resolved via `resolveActorAsync()` by default. */
  actor?: Actor | null;
  memoryMb?: number;
  profileFile?: string;
  signal?: AbortSignal;
  waitMs?: number;
}): Promise<{ waitId: string; leave: () => Promise<void> } | null> {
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
  const priorityProfile =
    input.profileFile ?? path.join(node.policyDirectory, 'profile.json');
  return enterRunQueue({
    stateRoot: node.stateRoot,
    label: input.label,
    waitSeconds: input.waitSeconds,
    project,
    priority: runPriorityOf(project, await readNodeRunPriorities(priorityProfile)),
    ...(envelope?.status === 'bounded' ? { budget: envelope.budget } : {}),
    ...(input.workload ? { workload: input.workload } : {}),
    ...(launchedBy ? { launchedBy } : {}),
    initiator: runInitiatorOf(launchedBy),
    actor,
    ...(input.kind ? { kind: input.kind } : {}),
    ...(input.task ? { task: input.task } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.waitMs === undefined ? {} : { waitMs: input.waitMs }),
  });
}
