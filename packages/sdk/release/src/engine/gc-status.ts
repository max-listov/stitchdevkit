import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { CapacityRetentionPlanSchema } from '../release/capacity-retention-contract.ts';
import { CleanupReportSchema } from './cleanup-schema.ts';
import { pathExists } from './layout.ts';
import { ReleaseRetentionInventoryFailureCodeSchema } from './release-retention-inventory.ts';

export const ReleaseGcIntentSchema = z.object({
  schemaVersion: z.literal(1),
  intentId: z.uuid(),
  sha: GitShaSchema,
  /**
   * Exact failed release whose invocation pin no longer protects a usable
   * rollback. Older intents did not carry this field and mean "none".
   */
  abandonedSha: GitShaSchema.nullable().default(null),
  /**
   * `abandoned` is the outcome that was missing: an intent that cannot succeed.
   *
   * The selector takes everything that is not `completed`, which is right for a
   * transient failure and wrong for a permanent one. A durable plan is pinned
   * to the inventory it was computed against, so once the inventory has moved
   * the plan cannot stop being stale — and the intent was therefore selected,
   * failed and recorded a refusal on every run, for ever. Measured on a
   * production node after the queue drained: two entries in `failed`, both
   * `stale-plan`, both destined to repeat. A growing log of refusals about work
   * that can never happen is indistinguishable from a real recurring problem,
   * and the operator reading refusals reads noise.
   */
  status: z.enum(['pending', 'running', 'completed', 'deferred', 'failed', 'abandoned']),
  /** How many times this intent has been attempted, so a bound can exist. */
  attempts: z.number().int().nonnegative().default(0),
  /**
   * Why nothing was decided, when nothing was decided.
   *
   * `ambiguous-owner` stops the planner before selection: it cannot tell what
   * on the disk is ours, so there is nothing to carry out. The run finished
   * without error, and finishing without error was recorded as `completed` —
   * the terminal success state — for a run that reclaimed nothing and decided
   * nothing. The intent was then never selected again, while the condition it
   * waited on is resolvable from outside in one command. Measured on a
   * production node: a root eligible, unpinned, past the declared generation
   * count and retained anyway, with the intent spent and no way to replan
   * before the next release.
   */
  deferredBecause: z.enum(['ambiguous-owner']).nullable().default(null),
  requestedAt: UtcInstantSchema,
  startedAt: UtcInstantSchema.nullable(),
  finishedAt: UtcInstantSchema.nullable(),
  failure: z.string().nullable(),
  failureEvidence: z
    .strictObject({
      operation: z.enum(['drain-quarantine']),
      artifactId: z.string().min(1),
      expectedIdentity: Sha256HexSchema,
      observedIdentity: Sha256HexSchema.nullable(),
      cause: z.string().min(1),
    })
    .nullable()
    .default(null),
  failureCode: ReleaseRetentionInventoryFailureCodeSchema.nullable().default(null),
  plan: CapacityRetentionPlanSchema.nullable().default(null),
  transitions: z
    .array(
      z.strictObject({
        artifactId: z.string().min(1),
        status: z.enum(['removing', 'removed', 'absent', 'failed']),
        removedBytes: z.number().int().nonnegative(),
        observedAt: UtcInstantSchema,
      }),
    )
    .max(10_000)
    .default([]),
  report: CleanupReportSchema.nullable(),
});

export type ReleaseGcIntent = z.infer<typeof ReleaseGcIntentSchema>;

const ReleaseGcStatusSchema = z.strictObject({
  schema: z.literal('release-gc-status/v1'),
  counts: z.strictObject({
    pending: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    deferred: z.number().int().nonnegative().default(0),
    failed: z.number().int().nonnegative(),
    abandoned: z.number().int().nonnegative().default(0),
  }),
  latest: z.array(
    z.strictObject({
      sha: GitShaSchema,
      status: z.enum([
        'pending',
        'running',
        'completed',
        'deferred',
        'failed',
        'abandoned',
      ]),
      requestedAt: UtcInstantSchema,
      finishedAt: UtcInstantSchema.nullable(),
      planId: z
        .string()
        .regex(/^rgp1_[0-9a-f]{64}$/)
        .nullable(),
      outcome: z
        .enum([
          'completed',
          'blocked-pins',
          'stale-plan',
          'ambiguous-owner',
          'insufficient-headroom',
          'partial',
        ])
        .nullable(),
      inspectedBytes: z.number().int().nonnegative(),
      plannedReclaimBytes: z.number().int().nonnegative(),
      removedBytes: z.number().int().nonnegative(),
      deficitBytes: z.number().int().nonnegative(),
      failureCode: ReleaseRetentionInventoryFailureCodeSchema.nullable(),
    }),
  ),
});

type ReleaseGcStatus = z.infer<typeof ReleaseGcStatusSchema>;

/** The same projection from a runtime root's intents directory, for a reader that holds no project. */
export async function readReleaseGcStatusAt(
  gcIntentsRoot: string,
): Promise<ReleaseGcStatus> {
  if (!(await pathExists(gcIntentsRoot))) {
    return ReleaseGcStatusSchema.parse({
      schema: 'release-gc-status/v1',
      counts: {
        pending: 0,
        running: 0,
        completed: 0,
        deferred: 0,
        failed: 0,
        abandoned: 0,
      },
      latest: [],
    });
  }
  const values: ReleaseGcIntent[] = [];
  const files = (await readdir(gcIntentsRoot))
    .filter((entry) => /^[0-9a-f]{40}\.json$/.test(entry))
    .sort()
    .slice(-100);
  for (const file of files) {
    values.push(
      ReleaseGcIntentSchema.parse(
        JSON.parse(await readFile(path.join(gcIntentsRoot, file), 'utf8')),
      ),
    );
  }
  const counts = {
    pending: 0,
    running: 0,
    completed: 0,
    deferred: 0,
    failed: 0,
    abandoned: 0,
  };
  for (const value of values) counts[value.status] += 1;
  values.sort(
    (left, right) =>
      right.requestedAt.localeCompare(left.requestedAt) ||
      left.sha.localeCompare(right.sha),
  );
  return ReleaseGcStatusSchema.parse({
    schema: 'release-gc-status/v1',
    counts,
    latest: values.map((value) => {
      const plan = value.report?.capacityPlan ?? value.plan;
      const result = value.report?.capacityResult ?? null;
      return {
        sha: value.sha,
        status: value.status,
        requestedAt: value.requestedAt,
        finishedAt: value.finishedAt,
        planId: plan?.planId ?? null,
        outcome: result?.status ?? null,
        inspectedBytes: plan?.items.reduce((total, item) => total + item.bytes, 0) ?? 0,
        plannedReclaimBytes: plan?.plannedReclaimBytes ?? 0,
        removedBytes: result?.removedBytes ?? 0,
        deficitBytes: plan?.deficitBytes ?? 0,
        failureCode: value.failureCode,
      };
    }),
  });
}
