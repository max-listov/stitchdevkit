import {
  type ReleaseAttemptNumber,
  ReleaseAttemptNumberSchema,
} from '../../../../src/release-actor.ts';
import type { ReleaseOperationCommand } from '../../../../src/release-observability.ts';
import { readSelectedObservationRecords } from '../../node/observation/observation-journal.ts';
import {
  observationJournalTail,
  roots,
  sequenceOf,
} from '../../node/observation/observation-journal-layout.ts';

/** Bound tail inspection so attempt counting stays fast even on long-lived deployments. */
const ATTEMPT_NUMBER_TAIL_LIMIT = 5_000;

interface FoldedDeploymentRun {
  operation: ReleaseOperationCommand;
  state: string;
  firstSequence: number;
  occurredAtMs: number;
}

function classifyLifecycleOperation(
  payload: Record<string, unknown>,
): ReleaseOperationCommand {
  if (payload.command === 'rollback' || payload.rollback !== undefined) return 'rollback';
  const operatorOutcome = payload.operatorOutcome;
  if (
    typeof operatorOutcome === 'object' &&
    operatorOutcome !== null &&
    Reflect.get(operatorOutcome, 'command') === 'rollback'
  ) {
    return 'rollback';
  }
  return 'deploy';
}

/**
 * Compute the 1-based attempt number for a deployment operation (`deploy` or `rollback`) from
 * the deployment's own observation journal tail.
 *
 * Counts distinct prior `failed`, `rejected`, `abandoned` or unclosed `running` invocations of
 * the same operation class since the most recent `verified` invocation. Ignores `no-op`,
 * `rehearsed` and `not-launched` records, and returns `undefined` when history is unreadable or
 * exceeds the tail window without reaching a `verified` anchor (never returns a truncated count).
 *
 * Must be called after `openRunRecords` so `closeAbandonedAttempts` has already closed any dead
 * predecessor attempt.
 */
export async function resolveNextDeployAttemptNumber(input: {
  runtimeRoot: string;
  operation: ReleaseOperationCommand;
  currentInvocationId?: string | null;
  tailLimit?: number;
}): Promise<ReleaseAttemptNumber | undefined> {
  const limit = input.tailLimit ?? ATTEMPT_NUMBER_TAIL_LIMIT;
  try {
    const layout = roots(input.runtimeRoot);
    const tail = await observationJournalTail(layout, null);
    if (tail.status !== 'ok') return undefined;
    if (tail.names.length === 0) {
      return tail.discarded === 0 ? 1 : undefined;
    }
    const truncated = tail.names.length > limit;
    const selected = truncated ? tail.names.slice(-limit) : tail.names;
    const page = await readSelectedObservationRecords(
      layout,
      selected,
      selected.length,
      null,
    );
    if (page.status !== 'ok') return undefined;

    const runs = new Map<string, FoldedDeploymentRun>();
    for (const record of page.records) {
      if (
        input.currentInvocationId !== undefined &&
        input.currentInvocationId !== null &&
        record.invocationId === input.currentInvocationId
      ) {
        continue;
      }
      const sequence = sequenceOf(record.cursor);
      const existing = runs.get(record.invocationId);
      const parsedTime = Date.parse(record.occurredAt);
      const occurredAtMs = Number.isFinite(parsedTime)
        ? Math.max(existing?.occurredAtMs ?? 0, parsedTime)
        : (existing?.occurredAtMs ?? 0);
      const firstSequence =
        existing === undefined ? sequence : Math.min(existing.firstSequence, sequence);
      if (
        record.eventType === 'release.verified/v4' ||
        record.eventType === 'release.verified/v3' ||
        record.eventType === 'release.verified/v2'
      ) {
        runs.set(record.invocationId, {
          operation: 'deploy',
          state: 'verified',
          firstSequence,
          occurredAtMs,
        });
        continue;
      }
      if (record.eventType !== 'release.lifecycle/v1') continue;
      const state = Reflect.get(record.payload, 'state');
      if (typeof state !== 'string') continue;
      const operation = classifyLifecycleOperation(record.payload);
      runs.set(record.invocationId, {
        operation,
        state,
        firstSequence,
        occurredAtMs,
      });
    }

    /*
     * Order by occurredAt (tie-breaking on firstSequence) so late-delivered operator failures
     * (written by `journal.catchUp()` after a later verified deploy) and backdated abandoned
     * closures never appear newer than the verified deploy that succeeded after them.
     */
    const ordered = [...runs.values()]
      .filter((entry) => entry.operation === input.operation)
      .sort((left, right) =>
        left.occurredAtMs !== right.occurredAtMs
          ? left.occurredAtMs - right.occurredAtMs
          : left.firstSequence - right.firstSequence,
      );

    let priorFailures = 0;
    let sawVerified = false;
    for (let index = ordered.length - 1; index >= 0; index -= 1) {
      const entry = ordered[index];
      if (!entry) continue;
      if (entry.state === 'verified') {
        sawVerified = true;
        break;
      }
      if (
        entry.state === 'failed' ||
        entry.state === 'rejected' ||
        entry.state === 'abandoned' ||
        entry.state === 'running'
      ) {
        priorFailures += 1;
      }
    }
    if (!sawVerified && (truncated || tail.discarded > 0)) {
      return undefined;
    }
    const parsed = ReleaseAttemptNumberSchema.safeParse(priorFailures + 1);
    return parsed.success ? parsed.data : undefined;
  } catch {
    // tolerates: unreadable observation journal leaves attemptNumber honestly absent instead of blocking a deploy
    return undefined;
  }
}
