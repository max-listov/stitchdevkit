import path from 'node:path';
import { z } from 'zod';
import { readDirentsOrEmpty, readTextOrNull } from '../../../../src/index.ts';
import type { ReleaseObservationIdentity } from '../../contract/observation.ts';
import {
  type AbandonedAttemptClosure,
  type AbandonedAttemptPaths,
  closeAbandonedAttempts,
} from '../../engine/abandoned-attempt.ts';
import type { StageCapture } from '../../engine/command.ts';
import { ReleaseAttemptSchema } from '../../engine/outcome-schema.ts';
import {
  type NodeObservationSource,
  readNodeObservationSources,
} from '../observation/release-exporter.ts';
import {
  AbandonedReleaseTransactionSchema,
  reconcileAbandonedReleaseTransactions,
} from './abandoned-release-transactions.ts';

/**
 * Where the run's own engine keeps the pointer to its latest attempt.
 *
 * The filename is a project declaration, so a node — which has no project — can
 * only find it by looking. Bounded to the top of the state directory and to
 * files that parse as an attempt naming the run being closed, because the point
 * is to avoid leaving two statements of one fact disagreeing: the archive says
 * the run ended and the pointer would go on saying it is running.
 */
async function discoverLatestPointer(
  stateRoot: string,
  attemptId: string,
): Promise<string | null> {
  const entries = await readDirentsOrEmpty(stateRoot);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const target = path.join(stateRoot, entry.name);
    const raw = await readTextOrNull(target);
    if (raw === null) continue;
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      continue;
    }
    const parsed = ReleaseAttemptSchema.safeParse(decoded);
    if (parsed.success && parsed.data.attemptId === attemptId) return target;
  }
  return null;
}

/** The four paths a sweep needs, derived from a runtime root alone. */
export function abandonedAttemptPaths(
  runtimeRoot: string,
  attemptReportPath?: string,
): AbandonedAttemptPaths {
  const stateRoot = path.join(runtimeRoot, 'state');
  return {
    runtimeRoot,
    stateRoot,
    attemptsRoot: path.join(stateRoot, 'runtime', 'attempts'),
    /*
     * When the pointer has not been found, the archive stands in for it. Every
     * write in the sweep is conditional on the pointer naming the same run, so
     * pointing this at the archive means the pointer is simply left alone.
     */
    attemptReportPath:
      attemptReportPath ?? path.join(stateRoot, 'runtime', 'attempts', '.absent.json'),
  };
}

const NodeAbandonedRunsResultSchema = z.strictObject({
  schema: z.literal('node-abandoned-runs/v1'),
  dryRun: z.boolean(),
  inspectedDeployments: z.number().int().nonnegative(),
  closedRuns: z.number().int().nonnegative(),
  deployments: z.array(
    z.strictObject({
      identity: z.object({
        schemaVersion: z.literal(1),
        projectId: z.string(),
        deploymentId: z.string(),
        environment: z.string(),
      }),
      runtimeRoot: z.string(),
      closed: z.array(
        z.strictObject({
          attemptId: z.string(),
          sha: z.string(),
          stage: z.string(),
          lastTrustworthyAt: z.string(),
          published: z.boolean(),
        }),
      ),
    }),
  ),
  releaseTransactions: z.array(AbandonedReleaseTransactionSchema).optional(),
  /** Dead release transactions may be waiting and were not judged; the reason, as the node read it. */
  releaseTransactionsNotExamined: z.string().min(1).max(512).optional(),
});
type NodeAbandonedRunsResult = z.infer<typeof NodeAbandonedRunsResultSchema>;

function matchesSelector(
  identity: ReleaseObservationIdentity,
  selector: string | null,
): boolean {
  if (selector === null) return true;
  return (
    `${identity.projectId}/${identity.deploymentId}/${identity.environment}` === selector
  );
}

/**
 * Close every run this node knows about whose process stopped existing.
 *
 * The sweep already existed and was correct; what it lacked was any way to be
 * called. It ran from inside a release and only from there, so the record left
 * by a dead run could be cleared only by shipping the next one — a cheap action
 * priced as an expensive one, and impossible on a deployment that is not going
 * to release again.
 *
 * It belongs to the node rather than to the engine for a second reason: the
 * engine arrives vendored inside a consumer, so a node whose deployments vendor
 * an older engine would have no sweep at all. The node surface is installed on
 * its own clock.
 */
export async function closeNodeAbandonedRuns(input: {
  stateRoot?: string;
  catalogFile?: string;
  selector?: string | null;
  dryRun?: boolean;
  sources?: readonly NodeObservationSource[];
  now?: () => Date;
  releaseOwnerProfileFile?: string | null;
  targetRoot?: string;
  publicationRoot?: string;
  expectedOwnerUid?: number;
  captureScope?: StageCapture;
}): Promise<NodeAbandonedRunsResult> {
  const dryRun = input.dryRun ?? false;
  const selector = input.selector ?? null;
  const known =
    input.sources ??
    (await readNodeObservationSources({
      ...(input.stateRoot ? { stateRoot: input.stateRoot } : {}),
      ...(input.catalogFile ? { catalogFile: input.catalogFile } : {}),
    }));
  const selected = known.filter((source) => matchesSelector(source.identity, selector));
  const deployments: NodeAbandonedRunsResult['deployments'] = [];
  let closedRuns = 0;
  for (const source of selected) {
    const probe = abandonedAttemptPaths(source.runtimeRoot);
    const candidates = await closeAbandonedAttempts({
      layout: probe,
      dryRun: true,
      ...(input.now ? { now: input.now } : {}),
    });
    let closed: AbandonedAttemptClosure[] = candidates;
    if (!dryRun && candidates.length > 0) {
      closed = [];
      for (const candidate of candidates) {
        const pointer = await discoverLatestPointer(probe.stateRoot, candidate.attemptId);
        closed.push(
          ...(await closeAbandonedAttempts({
            layout: abandonedAttemptPaths(source.runtimeRoot, pointer ?? undefined),
            ...(input.now ? { now: input.now } : {}),
          })),
        );
      }
    }
    closedRuns += closed.length;
    deployments.push({
      identity: source.identity,
      runtimeRoot: source.runtimeRoot,
      closed: closed.map((one) => ({
        attemptId: one.attemptId,
        sha: one.sha,
        stage: one.stage,
        lastTrustworthyAt: one.lastTrustworthyAt,
        published: one.published,
      })),
    });
  }
  const shouldInspectReleaseTransactions =
    selector === null &&
    (input.releaseOwnerProfileFile !== undefined || input.sources === undefined);
  const reconciliation = shouldInspectReleaseTransactions
    ? await reconcileAbandonedReleaseTransactions({
        ...(input.releaseOwnerProfileFile !== undefined
          ? { releaseOwnerProfileFile: input.releaseOwnerProfileFile }
          : {}),
        ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
        ...(input.publicationRoot ? { publicationRoot: input.publicationRoot } : {}),
        ...(input.stateRoot ? { nodeStateRoot: input.stateRoot } : {}),
        ...(input.expectedOwnerUid !== undefined
          ? { expectedOwnerUid: input.expectedOwnerUid }
          : {}),
        dryRun,
        ...(input.now ? { now: input.now } : {}),
        ...(input.captureScope ? { captureScope: input.captureScope } : {}),
      })
    : { transactions: [], notExamined: null };
  const releaseTransactions = reconciliation.transactions;
  closedRuns += releaseTransactions.length;
  return NodeAbandonedRunsResultSchema.parse({
    schema: 'node-abandoned-runs/v1',
    dryRun,
    inspectedDeployments: selected.length,
    closedRuns,
    deployments,
    ...(releaseTransactions.length > 0 || shouldInspectReleaseTransactions
      ? { releaseTransactions }
      : {}),
    ...(reconciliation.notExamined === null
      ? {}
      : { releaseTransactionsNotExamined: reconciliation.notExamined.slice(0, 512) }),
  });
}
