import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { forgetNodeRoutes } from '../node/route/registry.ts';
import { withNodeStateLock } from '../node/state-lock.ts';
import { releaseDeploymentReservations } from './reservation-release.ts';

/**
 * The verb that was missing opposite reservation.
 *
 * `retired` existed as an observed *state* — something a row could be found in
 * — but nothing performed it. So reservations only ever accumulated: the first
 * project that moved to another machine or dropped a preview domain left its
 * port, its route and its catalog row behind forever, and by our own rule from
 * the reservation work "it is not listening" is no evidence that a deployment is
 * unwanted — that is now normal for a whole class of deployments.
 *
 * An asymmetry of "we can give but not take back" breaks nothing today and
 * makes the node unmanageable within a year.
 */
export const DeploymentRetirementStepSchema = z.enum([
  'route',
  'processes',
  'units',
  'reservation',
  'catalog',
]);
export type DeploymentRetirementStep = z.infer<typeof DeploymentRetirementStepSchema>;
/** The fixed order: stop accepting traffic before you stop being able to serve it. */
export const DEPLOYMENT_RETIREMENT_STEPS: readonly DeploymentRetirementStep[] =
  DeploymentRetirementStepSchema.options;

export const DeploymentRetirementSchema = z.strictObject({
  schema: z.literal('deployment-retirement/v1'),
  /** Moves forward on every write, so a resumed record is never mistaken for the first. */
  revision: z.number().int().nonnegative().default(0),
  identity: ReleaseObservationIdentitySchema,
  reason: z.string().min(1),
  startedAt: UtcInstantSchema,
  /** Steps that completed, in the order they ran. */
  completed: z.array(DeploymentRetirementStepSchema),
  /** Where it stopped, if it stopped. Naming the step is what makes a retry safe. */
  stoppedAt: DeploymentRetirementStepSchema.nullable(),
  detail: z.string().nullable(),
  releasedPorts: z.array(z.number().int().min(1).max(65_535)),
  /** Data is a separate decision with a different cost of being wrong. */
  dataRemoved: z.boolean(),
  /** When it finished, if it did. A completed retirement is the tombstone. */
  completedAt: UtcInstantSchema.nullable().default(null),
  /** Active release commit captured from the host catalog right before unregistering. */
  retiredReleaseSha: GitShaSchema.optional(),
  /** Runtime root captured from the host catalog right before unregistering. */
  retiredRuntimeRoot: AbsolutePathSchema.optional(),
});
export type DeploymentRetirement = z.infer<typeof DeploymentRetirementSchema>;

/**
 * Return true only when `record` proves a complete retirement of `identity`,
 * with no stop point, a completion timestamp, and every retirement step in canonical order.
 */
export function isCompletedDeploymentRetirement(
  record: DeploymentRetirement | null | undefined,
  identity: ReleaseObservationIdentity,
): record is DeploymentRetirement & { stoppedAt: null; completedAt: string } {
  return (
    record !== null &&
    record !== undefined &&
    record.identity.schemaVersion === identity.schemaVersion &&
    record.identity.projectId === identity.projectId &&
    record.identity.deploymentId === identity.deploymentId &&
    record.identity.environment === identity.environment &&
    record.stoppedAt === null &&
    record.completedAt !== null &&
    record.completed.length === DEPLOYMENT_RETIREMENT_STEPS.length &&
    record.completed.every((step, index) => step === DEPLOYMENT_RETIREMENT_STEPS[index])
  );
}

/** Catalog metadata captured immediately as `unregister` removes the active row. */
interface DeploymentUnregisterCapture {
  readonly releaseSha?: string | null;
  readonly runtimeRoot?: string | null;
}

export interface DeploymentRetirementDriver {
  /** Stop accepting traffic first. */
  removeRoute(identity: ReleaseObservationIdentity): Promise<void>;
  stopProcesses(identity: ReleaseObservationIdentity): Promise<void>;
  removeUnits(identity: ReleaseObservationIdentity): Promise<void>;
  unregister(
    identity: ReleaseObservationIdentity,
    capture?: (info: DeploymentUnregisterCapture) => void,
  ): Promise<void>;
  /** Optional safety preflight invoked before step 1 when `removeData: true`. */
  preflightRemoveData?(identity: ReleaseObservationIdentity): Promise<void>;
  removeData?(identity: ReleaseObservationIdentity): Promise<void>;
}

/**
 * Retire one deployment, in the only order that has no bad window.
 *
 * Route first, then processes: stop accepting traffic before you stop being
 * able to serve it. The reverse leaves a window in which the route points at
 * nothing.
 *
 * Every step is individually idempotent and the record names where it stopped,
 * so a second call continues instead of starting over. Nothing here is reachable
 * from retention, reconciliation or rollback — retention owns the generations
 * inside a deployment and never the deployment itself. The one caller in a
 * release is cleanup, for this project's previews whose declared time to live
 * expired: a preview is a deployment that said when it ends.
 */
export async function retireDeployment(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  reason: string;
  driver: DeploymentRetirementDriver;
  removeData?: boolean;
  now?: () => Date;
}): Promise<DeploymentRetirement> {
  return await withNodeStateLock(
    {
      stateRoot: input.stateRoot,
      name: 'deployment-retirement',
    },
    async () => await retireDeploymentUnderLock(input),
  );
}

async function retireDeploymentUnderLock(input: {
  stateRoot: string;
  identity: ReleaseObservationIdentity;
  reason: string;
  driver: DeploymentRetirementDriver;
  removeData?: boolean;
  now?: () => Date;
}): Promise<DeploymentRetirement> {
  const now = input.now ?? (() => new Date());
  if (input.removeData) {
    if (!input.driver.removeData) {
      throw new Error(
        'deployment-retire-remove-data-unsupported: retirement driver does not implement data removal',
      );
    }
    if (input.driver.preflightRemoveData) {
      await input.driver.preflightRemoveData(input.identity);
    }
  }
  /*
   * Resume, not restart. The record on disk names the step it stopped at, so a
   * second call continues from there instead of walking the whole order again.
   * Only an unfinished record is resumed: a completed one is the tombstone of an
   * earlier retirement, and the same identity may have been deployed again since —
   * a preview whose run id came back, an operator who redeployed. Resuming that
   * tombstone skipped every step and left the new processes running, so a call
   * after completion walks the whole order again; each step is idempotent.
   */
  const previous = await readDeploymentRetirement(input.stateRoot, input.identity);
  const previousCompleted =
    previous !== null && previous.completedAt !== null ? previous : null;
  const resumed = previous !== null && previous.completedAt === null ? previous : null;
  const startedAt = resumed?.startedAt ?? now().toISOString();
  const completed: DeploymentRetirementStep[] = [...(resumed?.completed ?? [])];
  let releasedPorts: number[] = [...(resumed?.releasedPorts ?? [])];
  let dataRemoved = resumed?.dataRemoved ?? false;
  let retiredReleaseSha: string | undefined = resumed?.retiredReleaseSha;
  let retiredRuntimeRoot: string | undefined = resumed?.retiredRuntimeRoot;
  let revision = (previous?.revision ?? -1) + 1;
  /*
   * When starting a fresh retirement after a prior completed tombstone (for example,
   * the identity was redeployed and retired again), supersede the old tombstone
   * before mutating live state so no concurrent lockless reader or crash window can
   * pair an older completed tombstone with the new catalog unregistration.
   */
  if (previousCompleted !== null) {
    const started = DeploymentRetirementSchema.parse({
      schema: 'deployment-retirement/v1',
      revision,
      identity: input.identity,
      reason: input.reason,
      startedAt,
      completed: [],
      stoppedAt: 'route',
      detail: 'retirement in progress',
      releasedPorts: [],
      dataRemoved: false,
      completedAt: null,
    });
    await writeDeploymentRetirement(input.stateRoot, started);
    revision += 1;
  }
  const capturedMetadata = () => ({
    ...(retiredReleaseSha !== undefined ? { retiredReleaseSha } : {}),
    ...(retiredRuntimeRoot !== undefined ? { retiredRuntimeRoot } : {}),
  });
  const recordUnregisterCapture = (info: DeploymentUnregisterCapture) => {
    if (info.releaseSha) retiredReleaseSha = info.releaseSha;
    if (info.runtimeRoot) retiredRuntimeRoot = info.runtimeRoot;
  };
  /*
   * Resuming a partial retirement written before `route` cleared the route registry
   * must also clear any orphaned entry in `routes.json` without mutating `completed`.
   */
  if (resumed !== null && completed.includes('route')) {
    await forgetNodeRoutes({ stateRoot: input.stateRoot, identity: input.identity });
  }
  const steps: Array<[DeploymentRetirementStep, () => Promise<void>]> = [
    [
      'route',
      async () => {
        await input.driver.removeRoute(input.identity);
        await forgetNodeRoutes({ stateRoot: input.stateRoot, identity: input.identity });
      },
    ],
    ['processes', () => input.driver.stopProcesses(input.identity)],
    ['units', () => input.driver.removeUnits(input.identity)],
    [
      'reservation',
      async () => {
        releasedPorts = await releaseDeploymentReservations({
          stateRoot: input.stateRoot,
          identity: input.identity,
          ...(input.now ? { now: input.now } : {}),
        });
      },
    ],
    [
      'catalog',
      async () => {
        await input.driver.unregister(input.identity, recordUnregisterCapture);
        /* An idempotent re-retire of an already-unregistered deployment preserves prior provenance. */
        if (
          retiredReleaseSha === undefined &&
          retiredRuntimeRoot === undefined &&
          previousCompleted !== null
        ) {
          retiredReleaseSha = previousCompleted.retiredReleaseSha;
          retiredRuntimeRoot = previousCompleted.retiredRuntimeRoot;
        }
      },
    ],
  ];
  for (const [step, run] of steps) {
    if (completed.includes(step)) continue;
    try {
      await run();
    } catch (error) {
      const stopped = DeploymentRetirementSchema.parse({
        schema: 'deployment-retirement/v1',
        revision,
        identity: input.identity,
        reason: input.reason,
        startedAt,
        completed,
        stoppedAt: step,
        detail: error instanceof Error ? error.message : String(error),
        releasedPorts,
        dataRemoved,
        completedAt: null,
        ...capturedMetadata(),
      });
      await writeDeploymentRetirement(input.stateRoot, stopped);
      return stopped;
    }
    completed.push(step);
  }
  /*
   * Removing a deployment and removing its data are different decisions. The second
   * is unrecoverable, so it never rides along with the first. When data removal
   * fails after the five retirement steps have already finished, persist the
   * five-step tombstone with `dataRemoved: false` before rethrowing so released
   * ports and observation resolution are never lost.
   */
  if (input.removeData && input.driver.removeData) {
    try {
      await input.driver.removeData(input.identity);
      dataRemoved = true;
    } catch (error) {
      const tombstone = DeploymentRetirementSchema.parse({
        schema: 'deployment-retirement/v1',
        revision,
        identity: input.identity,
        reason: input.reason,
        startedAt,
        completed,
        stoppedAt: null,
        detail: error instanceof Error ? error.message : String(error),
        releasedPorts,
        dataRemoved: false,
        completedAt: now().toISOString(),
        ...capturedMetadata(),
      });
      await writeDeploymentRetirement(input.stateRoot, tombstone);
      throw error;
    }
  }
  /* A completed retirement is the tombstone: it outlives the process that ran it. */
  const record = DeploymentRetirementSchema.parse({
    schema: 'deployment-retirement/v1',
    revision,
    identity: input.identity,
    reason: input.reason,
    startedAt,
    completed,
    stoppedAt: null,
    detail: null,
    releasedPorts,
    dataRemoved,
    completedAt: now().toISOString(),
    ...capturedMetadata(),
  });
  await writeDeploymentRetirement(input.stateRoot, record);
  return record;
}

/*
 * The record used to live only in the caller's hands.
 *
 * Nothing was written, so a second call started at `route` again, a partial
 * failure did not survive the process that received it, and the tombstone the
 * task called a result did not exist. Idempotent steps are not resume: between
 * "this step can be repeated" and "the operation continues from where it
 * stopped" lies exactly the durable state that was missing.
 */
export function deploymentRetirementFile(
  stateRoot: string,
  identity: ReleaseObservationIdentity,
): string {
  if (!path.isAbsolute(stateRoot)) throw new Error('node state root must be absolute');
  const name = [identity.projectId, identity.deploymentId, identity.environment]
    .map((part) => encodeURIComponent(part))
    .join('__');
  return path.join(stateRoot, 'retirements', `${name}.json`);
}

/**
 * The persisted retirement record could not be parsed as JSON or did not satisfy the
 * retirement schema. Callers distinguish corruption from absence or IO failures by type,
 * never by matching the error message.
 */
export class DeploymentRetirementCorruptError extends Error {
  constructor(file: string) {
    super(`deployment-retirement-record-corrupt: ${file}`);
    this.name = 'DeploymentRetirementCorruptError';
  }
}

export async function readDeploymentRetirement(
  stateRoot: string,
  identity: ReleaseObservationIdentity,
): Promise<DeploymentRetirement | null> {
  const file = deploymentRetirementFile(stateRoot, identity);
  const raw = await readTextOrNull(file);
  if (raw === null) return null;
  const parsed = DeploymentRetirementSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success) {
    throw new DeploymentRetirementCorruptError(file);
  }
  return parsed.data;
}

async function writeDeploymentRetirement(
  stateRoot: string,
  record: DeploymentRetirement,
): Promise<void> {
  const file = deploymentRetirementFile(stateRoot, record.identity);
  await mkdirExactMode(path.dirname(file), { mode: 0o750, recursive: true });
  /* Durable means survives the machine, not just the process: the write syncs. */
  await writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o640,
    durability: 'directory',
  });
}

/** What an operator reads after a partial retirement. */
export function describeDeploymentRetirement(record: DeploymentRetirement): string {
  const who = `${record.identity.projectId}/${record.identity.deploymentId}/${record.identity.environment}`;
  if (record.stoppedAt === null) {
    return `retired ${who}: ${record.completed.join(' → ')}${
      record.releasedPorts.length > 0
        ? `, released ${record.releasedPorts.join(', ')}`
        : ''
    }${record.dataRemoved ? ', data removed' : ''}`;
  }
  return `deployment-retirement-incomplete: ${who} stopped at ${record.stoppedAt} (${record.detail ?? 'no detail'}).\n  Calling retirement again continues from there; every step is idempotent.`;
}
