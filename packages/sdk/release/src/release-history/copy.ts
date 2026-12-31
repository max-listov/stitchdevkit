import { ProcessInstanceSchema } from 'stitchkit/process';
import { z } from 'zod';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  ReleaseInvocationIdSchema,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { SshAgentPolicySchema } from '../contract/ssh-agent-policy.ts';
import { ReleaseNodeIdSchema } from '../node/identity.ts';
import {
  type NodeRelease,
  type NodeReleaseRecord,
  NodeReleaseRecordSchema,
} from './contract.ts';
import { fillInRelease, isEndedRelease } from './fold.ts';
/*
 * A deployment is recorded by the machine it is made on. The machine that launched it keeps a copy under the
 * same number, so what was launched here is known here without asking anybody. The record of the other machine
 * is the main one: where the two differ, it is right.
 */

/**
 * `deployment-release-read/v1`: what the history of a node says of one release of a deployment, as it
 * answers `apps deployment-release`; `release` is `null` when it has none of that number.
 */
export const DeploymentReleaseReadSchema = z.object({
  schema: z.literal('deployment-release-read/v1'),
  identity: ReleaseObservationIdentitySchema,
  invocationId: ReleaseInvocationIdSchema,
  /** The name of the node; `null` on one nobody named. */
  nodeId: ReleaseNodeIdSchema.nullable(),
  release: NodeReleaseRecordSchema.nullable(),
});
export type DeploymentReleaseRead = z.infer<typeof DeploymentReleaseReadSchema>;

export type MainRelease = Pick<DeploymentReleaseRead, 'nodeId' | 'release'>;

/** For how long the machine goes on asking for a main record that does not come. */
const ASKED_FOR_MS = 30 * 86_400_000;
const FIRST_WAIT_MS = 60_000;
const LONGEST_WAIT_MS = 86_400_000;
/** How long a node may need to write the first word of a release its launcher handed over. */
const FIRST_WORD_MS = 10 * 60_000;

/** How a copy asks for its main record, until that one has ended. */
export const ReleaseLaunchSchema = z.object({
  sshHost: z.string().min(1),
  sshAgent: SshAgentPolicySchema.optional(),
  /** The process that launches it: while it lives, the copy is its own to write. `null` once it is done. */
  launcher: z
    .object({ pid: z.int().positive(), instance: ProcessInstanceSchema.nullable() })
    .nullable(),
  askedAt: UtcInstantSchema.nullable(),
});
export type ReleaseLaunch = z.infer<typeof ReleaseLaunchSchema>;

/** A copy whose main record has not ended yet. */
export interface OpenReleaseCopy {
  readonly release: NodeRelease;
  readonly launch: ReleaseLaunch;
}

/** The copy a machine begins when it launches a release: what is known before anything has run. */
export function newReleaseCopy(
  facts: Pick<
    NodeReleaseRecord,
    'id' | 'identity' | 'sha' | 'command' | 'actor' | 'startedAt'
  > & { node: string; launchedFrom: string | null; cwd: string | null },
): NodeRelease {
  const { launchedFrom, ...known } = facts;
  return {
    ...known,
    kind: 'deployment',
    version: null,
    tag: null,
    previousSha: null,
    attemptNumber: null,
    outcome: 'running',
    stage: null,
    reason: null,
    updatedAt: facts.startedAt,
    finishedAt: null,
    durationMs: null,
    stages: [],
    availability: null,
    timing: null,
    migrations: null,
    recovery: null,
    commitSubject: null,
    purpose: null,
    contents: [],
    workItems: [],
    transferred: null,
    copy: { launchedFrom, heardAt: null, lostAt: null },
  };
}

/** The copy after its main record was read, and whether that one has said its last word. */
export function hearMainRelease(
  copy: NodeRelease,
  main: MainRelease,
  now: Date,
): { release: NodeRelease; ended: boolean } {
  const node = main.nodeId ?? copy.node;
  const kept = copy.copy ?? { launchedFrom: null, lostAt: null };
  if (main.release === null) return { release: { ...copy, node }, ended: false };
  const ended = isEndedRelease(main.release.outcome);
  /* The launcher heard the end first: the node is about to say it as well. */
  if (!ended && isEndedRelease(copy.outcome))
    return { release: { ...copy, node }, ended };
  const at = now.toISOString();
  return {
    release: {
      ...fillInRelease(main.release, copy),
      node,
      transferred: { from: node ?? 'its node', at },
      copy: { launchedFrom: kept.launchedFrom, heardAt: at, lostAt: null },
    },
    ended,
  };
}

/** A copy nobody can tell the end of. One that has ended stays as it is. */
export function loseReleaseCopy(release: NodeRelease, now: Date): NodeRelease {
  if (isEndedRelease(release.outcome) || !release.copy || release.copy.lostAt)
    return release;
  return {
    ...release,
    outcome: 'unknown',
    copy: { ...release.copy, lostAt: now.toISOString() },
  };
}

/** Whether the main record of a copy is to be asked for now: often at first, once a day in the end. */
export function isAskDue({ release, launch }: OpenReleaseCopy, now: Date): boolean {
  if (launch.askedAt === null) return true;
  const age = now.getTime() - Date.parse(release.startedAt);
  const wait = Math.min(LONGEST_WAIT_MS, Math.max(FIRST_WAIT_MS, age / 4));
  return now.getTime() - Date.parse(launch.askedAt) >= wait;
}

/**
 * What becomes of an open copy whose launcher is gone, after its node was asked. `main` is `null` when the node
 * did not answer. Without a word of the node for ten minutes, a release that never reached it ended with the
 * process that launched it.
 */
export function settleReleaseCopy(
  { release, launch }: OpenReleaseCopy,
  main: MainRelease | null,
  now: Date,
): OpenReleaseCopy | { release: NodeRelease; launch: null } {
  const over = now.getTime() - Date.parse(release.startedAt) > ASKED_FOR_MS;
  const asked = over ? null : { ...launch, askedAt: now.toISOString() };
  if (main === null) return { release: loseReleaseCopy(release, now), launch: asked };
  const heard = hearMainRelease(release, main, now);
  if (heard.ended) return { release: heard.release, launch: null };
  const at = now.toISOString();
  if (
    main.release === null &&
    !isEndedRelease(release.outcome) &&
    now.getTime() - Date.parse(release.updatedAt) > FIRST_WORD_MS
  )
    return {
      release: {
        ...heard.release,
        outcome: 'abandoned',
        reason:
          'the process that launched it was gone before the release reached its node',
        updatedAt: at,
        finishedAt: at,
        copy: {
          launchedFrom: release.copy?.launchedFrom ?? null,
          heardAt: at,
          lostAt: null,
        },
      },
      launch: null,
    };
  return { release: heard.release, launch: asked };
}
