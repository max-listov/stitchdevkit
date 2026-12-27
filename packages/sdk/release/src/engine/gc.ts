import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { orNullWhenAbsent, readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { isGitSha } from '../../../src/wire-primitives.ts';
import { publishMaintenanceEvidenceReference } from '../node/release/maintenance-evidence.ts';
import type { CapacityRetentionPlan } from '../release/capacity-retention-contract.ts';
import type { CleanupReport } from './cleanup-schema.ts';
import { CleanupReportSchema } from './cleanup-schema.ts';
import { operatorLine } from './command-output.ts';
import { ReleaseGcRemovalError, ReleaseGcYieldError } from './gc-control.ts';
import { type ReleaseGcIntent, ReleaseGcIntentSchema } from './gc-status.ts';
import { createReleaseLayout, pathExists } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';
import { releaseRetentionInventoryFailureCode } from './release-retention-inventory.ts';
import {
  allowedGenerations,
  readNodeGenerationCeiling,
} from './stages/cleanup/generations.ts';
import { cleanupReleases } from './stages/cleanup.ts';

async function writeIntent(target: string, intent: ReleaseGcIntent): Promise<void> {
  const validated = ReleaseGcIntentSchema.parse(intent);
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o640,
  });
}

/**
 * How many times one intent may be attempted before it is given up on.
 *
 * Three, because the first failure may be transient, the second is a pattern,
 * and a third against a freshly replanned inventory says the work itself cannot
 * be planned. A higher bound only lengthens the log of refusals nobody can act
 * on.
 */
const MAXIMUM_INTENT_ATTEMPTS = 3;

/**
 * Ask for reclamation, whether or not anything is being released.
 *
 * An intent was only ever written by a release's cleanup stage, so reclaiming
 * required publishing something — and a node that had already spent its intent
 * had no way back. Measured on a production node: a release root eligible,
 * unpinned, past the declared generation count, 4.6 GB, and unreachable because
 * the run that should have removed it had been recorded as finished. Its disk
 * sat 260 MB above the threshold its own next release would refuse below, and
 * the only cure on offer was the release that could not start.
 *
 * Scheduling never displaces work already queued: an intent still pending,
 * running or deferred is the same request, and overwriting it would throw away
 * a durable plan mid-execution to ask for what it is already doing.
 */
/**
 * The GC intent already on disk, or `null` when there is none. An intent that exists and
 * cannot be read or parsed refuses: reading it as "no request" would replace a durable plan
 * that may be mid-execution with a fresh one.
 */
async function readExistingGcIntent(file: string) {
  let raw: string | null;
  try {
    raw = await readTextOrNull(file);
    return raw === null ? null : ReleaseGcIntentSchema.parse(JSON.parse(raw));
  } catch (cause) {
    throw new Error(`release-gc-intent-unreadable: ${file}`, { cause });
  }
}

/** The newest finished cleanup of this deployment that left something behind, in its own words. */
async function lastCleanupObstacle(gcIntentsRoot: string): Promise<string | null> {
  const names = (await orNullWhenAbsent(() => readdir(gcIntentsRoot))) ?? [];
  const finished: ReleaseGcIntent[] = [];
  for (const name of names) {
    const intent = ReleaseGcIntentSchema.safeParse(
      parseJsonOrNull((await readTextOrNull(path.join(gcIntentsRoot, name))) ?? ''),
    );
    if (intent.success && intent.data.finishedAt !== null) finished.push(intent.data);
  }
  const last = finished
    .sort((left, right) => (left.finishedAt ?? '').localeCompare(right.finishedAt ?? ''))
    .at(-1);
  if (last === undefined) return null;
  const refused = (last.report?.candidates ?? [])
    .filter(({ outcome }) => outcome === 'refused')
    .map(({ sha, reason }) => `${sha.slice(0, 12)}: ${reason}`);
  const why = [...(last.failure === null ? [] : [last.failure]), ...refused];
  return why.length === 0
    ? null
    : `the last one (${last.finishedAt}) met ${why.join('; ')}`;
}

/**
 * What a release says when more generations stand on the node than it is to hold.
 *
 * The cleanup runs after the release has answered, in a unit of its own, so its verdict reaches a journal
 * and not the person who deploys. One generation above the bound is the one this very release
 * replaced; more is a cleanup that has not been doing its work.
 */
async function describeRetentionBacklog(options: ReleaseOptions): Promise<string | null> {
  const layout = createReleaseLayout(options);
  const allowed = allowedGenerations(
    options.project,
    await readNodeGenerationCeiling(options),
  );
  const standing = (
    (await orNullWhenAbsent(() => readdir(layout.releasesRoot))) ?? []
  ).filter(isGitSha).length;
  if (standing <= allowed + 1) return null;
  const obstacle = await lastCleanupObstacle(layout.gcIntentsRoot);
  return `! retention exceeded: ${standing} releases stand on this node where ${allowed} are to be kept; the cleanup scheduled now is to remove the rest${obstacle === null ? '' : `, and ${obstacle}`}`;
}

export async function scheduleReleaseGc(options: ReleaseOptions, abandonedSha?: string) {
  const layout = createReleaseLayout(options);
  try {
    const backlog = await describeRetentionBacklog(options);
    if (backlog !== null) operatorLine(backlog);
  } catch (error) {
    /* It only describes: the cleanup meets the same obstacle and answers for it. */
    operatorLine(
      `! the releases that stand on this node were not counted: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const existing = await readExistingGcIntent(layout.gcIntentPath);
  if (existing && existing.status !== 'completed' && existing.status !== 'abandoned') {
    if (abandonedSha && existing.abandonedSha !== abandonedSha) {
      await writeIntent(
        layout.gcIntentPath,
        ReleaseGcIntentSchema.parse({ ...existing, abandonedSha }),
      );
    }
    operatorLine(
      `→ release GC already requested for ${existing.sha.slice(0, 12)} (${existing.status}); running it rather than replacing it`,
    );
    return CleanupReportSchema.parse({
      mode: 'deferred',
      intentId: existing.intentId,
      evidenceReference: null,
      inspectedReleases: 0,
      retainedReleases: 0,
      removedReleases: 0,
      interruptedCandidatesRemoved: 0,
      temporaryLinkRemoved: false,
      operations: [
        { id: 'inventory', durationMs: 0 },
        { id: 'release-removal', durationMs: 0 },
        { id: 'interrupted-candidates', durationMs: 0 },
        { id: 'temporary-link', durationMs: 0 },
        { id: 'prepare-cache', durationMs: 0 },
        { id: 'runtime-state', durationMs: 0 },
      ],
    });
  }
  const intentId = randomUUID();
  const intent = ReleaseGcIntentSchema.parse({
    schemaVersion: 1,
    intentId,
    sha: options.sha,
    abandonedSha: abandonedSha ?? null,
    status: 'pending',
    requestedAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    failure: null,
    failureEvidence: null,
    failureCode: null,
    plan: null,
    transitions: [],
    report: null,
  });
  await writeIntent(layout.gcIntentPath, intent);
  return CleanupReportSchema.parse({
    mode: 'deferred',
    intentId,
    evidenceReference: null,
    inspectedReleases: 0,
    retainedReleases: 0,
    removedReleases: 0,
    interruptedCandidatesRemoved: 0,
    temporaryLinkRemoved: false,
    operations: [
      { id: 'inventory', durationMs: 0 },
      { id: 'release-removal', durationMs: 0 },
      { id: 'interrupted-candidates', durationMs: 0 },
      { id: 'temporary-link', durationMs: 0 },
      { id: 'prepare-cache', durationMs: 0 },
      { id: 'runtime-state', durationMs: 0 },
    ],
  });
}

type FreshGcPassOutcome =
  | { kind: 'completed'; report: CleanupReport }
  | { kind: 'deferred'; report: CleanupReport }
  | { kind: 'failed'; error: unknown };

function intentResumesPlan(intent: ReleaseGcIntent): boolean {
  return (
    intent.plan !== null &&
    intent.status !== 'failed' &&
    !intent.failure?.includes('stale-plan')
  );
}

/**
 * Run every scheduled maintenance intent, and let a failure end the run rather
 * than the loop.
 *
 * It used to rethrow from inside the loop, which made one bad intent
 * permanently poison every other one on that deployment: a failed intent is
 * picked up again next time — the selector is `status !== 'completed'` — and an
 * intent whose durable plan has gone stale can never stop being stale, because
 * the plan is pinned to the intent and the inventory has moved. So it failed,
 * aborted the loop, and every intent that sorted after it was skipped again on
 * every subsequent run. Intent files are ordered by SHA rather than by time, so
 * which intents were reachable at all was luck. Measured on a production node:
 * three intents pending since the previous evening beside one permanently
 * failing with `stale-plan`, on the machine whose disk pressure was what they
 * had been requested for.
 *
 * Fresh intents sharing the same `abandonedSha` without a pinned `resumePlan`
 * observe the same on-disk generation set in one invocation: once the first
 * fresh pass finishes (completed, deferred or failed on the same inventory/worktree
 * state), subsequent matching fresh intents settle from that pass's outcome
 * without re-reading multi-gigabyte release trees again. Intents that carry a
 * pinned `resumePlan` run first so an interrupted queue resumes its exact plan
 * before any fresh pass runs.
 *
 * The caller still learns. The failure is thrown after the loop, so a single
 * scheduled intent behaves exactly as it did before.
 */
export async function runPendingReleaseGc(options: ReleaseOptions): Promise<void> {
  const layout = createReleaseLayout(options);
  if (!(await pathExists(layout.gcIntentsRoot))) {
    operatorLine('→ release GC: no pending intent');
    return;
  }
  const intentFiles = (await readdir(layout.gcIntentsRoot))
    .filter((entry) => /^[0-9a-f]{40}\.json$/.test(entry))
    .sort();
  const pending: Array<{ path: string; value: ReleaseGcIntent }> = [];
  for (const intentFile of intentFiles) {
    const intentPath = path.join(layout.gcIntentsRoot, intentFile);
    const value = ReleaseGcIntentSchema.parse(
      JSON.parse(await readFile(intentPath, 'utf8')),
    );
    if (value.status !== 'completed' && value.status !== 'abandoned') {
      pending.push({ path: intentPath, value });
    }
  }
  if (pending.length === 0) {
    operatorLine('→ release GC: no pending intent');
    return;
  }
  /* Resume interrupted durable plans before starting fresh passes over the same tree. */
  pending.sort((left, right) => {
    const leftResume = intentResumesPlan(left.value) ? 0 : 1;
    const rightResume = intentResumesPlan(right.value) ? 0 : 1;
    return leftResume - rightResume;
  });
  const failures: unknown[] = [];
  const freshPassOutcomes = new Map<string, FreshGcPassOutcome>();
  for (const intent of pending) {
    const dropsPlan =
      intent.value.status === 'failed' || intent.value.failure?.includes('stale-plan');
    let running = ReleaseGcIntentSchema.parse({
      ...intent.value,
      status: 'running',
      attempts: intent.value.attempts + 1,
      startedAt: intent.value.startedAt ?? new Date().toISOString(),
      finishedAt: null,
      failure: null,
      failureEvidence: null,
      failureCode: null,
      /*
       * The pin exists so a run interrupted mid-execution resumes exactly what
       * it decided. A run that finished with a failure was not interrupted: it
       * decided, tried and reported, and its plan is a verdict on an inventory
       * that has moved since — or on a policy that has. Kept only past
       * `stale-plan`, a plan from a failed run survived an engine update and
       * was judged against the new engine's pins: a rollback generation the new
       * engine no longer holds made the same trees read as changed, and every
       * run refused. The reclaim is still worth doing, against what is there
       * now and by the rules that apply now.
       */
      ...(dropsPlan ? { plan: null } : {}),
    });
    const freshKey = running.plan === null ? (running.abandonedSha ?? '') : null;
    const cachedFresh = freshKey === null ? undefined : freshPassOutcomes.get(freshKey);
    await writeIntent(intent.path, running);
    try {
      let report: CleanupReport;
      if (cachedFresh !== undefined) {
        if (cachedFresh.kind === 'failed') {
          throw cachedFresh.error;
        }
        report = cachedFresh.report;
      } else {
        /* tolerates: a previous receipt that cannot be read; it only hints at the previous plan, so no hint is the answer. */
        const previousReceipt = await readFile(
          path.join(layout.gcReceiptsRoot, `${options.sha}.json`),
          'utf8',
        )
          .then((raw) => ReleaseGcIntentSchema.safeParse(JSON.parse(raw)))
          .then((parsed) => (parsed.success ? parsed.data : null))
          .catch(() => null);
        report = await cleanupReleases(
          options,
          {
            resumePlan: running.plan ?? undefined,
            previousPlan: previousReceipt?.report?.capacityPlan ?? undefined,
            planned: async (plan: CapacityRetentionPlan) => {
              if (running.plan && running.plan.planId !== plan.planId) {
                throw new Error('Release GC attempted to replace its durable plan');
              }
              running = ReleaseGcIntentSchema.parse({ ...running, plan });
              await writeIntent(intent.path, running);
            },
            transition: async (transition) => {
              running = ReleaseGcIntentSchema.parse({
                ...running,
                transitions: [
                  ...running.transitions,
                  { ...transition, observedAt: new Date().toISOString() },
                ],
              });
              await writeIntent(intent.path, running);
            },
          },
          running.abandonedSha ?? undefined,
        );
      }
      /*
       * A run that decided nothing has not done the work, and saying so is the
       * whole difference between waiting and being finished. The condition is
       * external and one command away, so the intent goes back to the queue
       * with its plan dropped — the next run plans against the inventory it
       * can finally read — and without spending an attempt, because attempts
       * bound work that cannot be planned and this work has not been tried.
       */
      if (report.capacityPlan?.status === 'ambiguous-owner') {
        if (freshKey !== null && cachedFresh === undefined) {
          freshPassOutcomes.set(freshKey, { kind: 'deferred', report });
        }
        operatorLine(
          '→ release GC deferred: nothing was left to remove beside what the line above names as not judged; once that is settled, `release gc --schedule` or the next release runs it again',
        );
        await writeIntent(
          intent.path,
          ReleaseGcIntentSchema.parse({
            ...running,
            status: 'deferred',
            attempts: intent.value.attempts,
            deferredBecause: 'ambiguous-owner',
            finishedAt: new Date().toISOString(),
            plan: null,
            report,
          }),
        );
        continue;
      }
      if (freshKey !== null && cachedFresh === undefined) {
        freshPassOutcomes.set(freshKey, { kind: 'completed', report });
      }
      const completedAt = new Date().toISOString();
      const completed = ReleaseGcIntentSchema.parse({
        ...running,
        status: 'completed',
        deferredBecause: null,
        finishedAt: completedAt,
        report,
      });
      await writeIntent(intent.path, completed);
      await writeIntent(
        path.join(layout.gcReceiptsRoot, `${completed.sha}.json`),
        completed,
      );
      await publishMaintenanceEvidenceReference({
        runtimeRoot: layout.runtimeRoot,
        sha: completed.sha,
        intentId: completed.intentId,
        report,
        publishedAt: completedAt,
      });
    } catch (error) {
      if (error instanceof ReleaseGcYieldError) {
        await writeIntent(
          intent.path,
          ReleaseGcIntentSchema.parse({
            ...running,
            status: 'pending',
            attempts: intent.value.attempts,
            finishedAt: new Date().toISOString(),
            failure: null,
            failureEvidence: null,
            plan: null,
          }),
        );
        operatorLine('→ release GC yielded to a waiting release; intent remains pending');
        break;
      }
      if (freshKey !== null && cachedFresh === undefined) {
        freshPassOutcomes.set(freshKey, { kind: 'failed', error });
      }
      await writeIntent(
        intent.path,
        ReleaseGcIntentSchema.parse({
          ...running,
          /*
           * Bounded, so an intent that cannot succeed stops asking. Replanning
           * covers the case where the work is still worth doing; this covers
           * the case where it is not, and without it the only terminal state an
           * intent had was success.
           */
          status: running.attempts >= MAXIMUM_INTENT_ATTEMPTS ? 'abandoned' : 'failed',
          finishedAt: new Date().toISOString(),
          failure: error instanceof Error ? error.message : String(error),
          failureEvidence: error instanceof ReleaseGcRemovalError ? error.evidence : null,
          failureCode: releaseRetentionInventoryFailureCode(error),
        }),
      );
      failures.push(error);
    }
  }
  const first = failures[0];
  if (failures.length === 1) throw first;
  if (failures.length > 1) {
    throw new Error(
      `Release GC finished with ${failures.length} failed intents; the first was: ${
        first instanceof Error ? first.message : String(first)
      }`,
    );
  }
}
