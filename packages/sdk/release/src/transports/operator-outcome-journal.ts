import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withRunScratch } from '../../../src/run-scratch.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import {
  type ReleaseObservationIdentity,
  resolveReleaseObservationIdentity,
} from '../contract/observation.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import {
  type OperatorOutcomeDelivery,
  type OperatorOutcomeRecordAnswer,
  OperatorOutcomeRecordAnswerSchema,
  recordOperatorOutcomes,
} from '../node/observation/operator-outcome-record.ts';
import type { ReleaseAttemptFinishedEvent } from '../progress/progress-contract.ts';
import { outsideReleaseProgress } from '../progress/progress-stream.ts';
import { projectLifecycleEventFromOperatorOutcome } from '../release/lifecycle-events.ts';
import type {
  ReleaseCommandResult,
  ReleaseObserverOutcome,
} from '../release/result-schema.ts';
import { nodeObservationStateRootOfThisMachine } from '../runner/runner-node-context.ts';
import { childFailureText } from './child-failure-text.ts';
import {
  forgetOperatorOutcome,
  operatorOutcomeQueueDirectory,
  type PendingOperatorOutcome,
  queueOperatorOutcome,
  readPendingOperatorOutcomes,
} from './operator-outcome-queue.ts';
import type { DeployMode } from './schemas.ts';
import { runServingRunner } from './serving-runner.ts';

/** How long one delivery may take before its outcomes are left for the next release. */
export const OPERATOR_OUTCOME_DELIVERY_BUDGET_MS = 30_000;

const EVENTS_FILE = 'release-operator-outcomes.json';

/**
 * The record a release keeps, in its deployment's journal, of what happened on the operator's side.
 *
 * A release refused before its launcher was invoked never reaches the node, so the node's journal —
 * the one source its observers read — had no trace of it: the operator's terminal and progress
 * stream said why it stopped, and nobody else could learn that it had been tried. The operator now
 * tells the journal, by the same rule as every writer outside the engine, and keeps the outcome in a
 * queue inside its checkout until the node holds it. Telling it never changes the release: the
 * verdict, the exit code and the words of the refusal are already decided, and a node that cannot be
 * reached costs at most the delivery budget and leaves the outcome for the next release from this
 * checkout, which delivers it first.
 */
interface OperatorOutcomeJournal {
  /** Deliver what earlier releases from this checkout could not; says what it did. */
  catchUp(): Promise<void>;
  /** Record a terminal result the node never saw, and say how that went in the result. */
  record(
    result: ReleaseCommandResult,
    finished: ReleaseAttemptFinishedEvent | null,
  ): Promise<ReleaseCommandResult>;
}

type Delivered = Map<string, ReleaseObserverOutcome>;

/**
 * The journal of releases from this checkout. `actions` hands the release to a hosted run and
 * never reaches the node, so it records nothing; every other transport reaches the node the way it
 * releases — `local` writes the journal on this machine, `direct` and `dispatched` over ssh.
 */
export function operatorOutcomeJournal(input: {
  config: ReleaseDeployConfig;
  mode: DeployMode;
  write?: (line: string) => void;
  budgetMs?: number;
  executables?: { ssh?: string; scp?: string };
  now?: () => Date;
}): OperatorOutcomeJournal {
  const { config } = input;
  const write = input.write ?? ((line: string) => console.error(line));
  const identity = resolveReleaseObservationIdentity(config.project);
  const budgetMs = input.budgetMs ?? OPERATOR_OUTCOME_DELIVERY_BUDGET_MS;
  const reachesNode = input.mode !== 'actions';

  /** Delivery is around the attempt, not part of it: its commands are no events of the stream. */
  function deliver(pending: PendingOperatorOutcome[]): Promise<Delivered> {
    return outsideReleaseProgress(() => deliverNow(pending));
  }

  async function deliverNow(pending: PendingOperatorOutcome[]): Promise<Delivered> {
    const outcomes: Delivered = new Map();
    if (!identity || pending.length === 0) return outcomes;
    const delivery: OperatorOutcomeDelivery = {
      schema: 'release-operator-outcomes/v1',
      events: pending.map((outcome) => outcome.event),
    };
    let answer: OperatorOutcomeRecordAnswer;
    /* The budget is this delivery's own signal, so whether it ran out is read from the signal. */
    const budget = AbortSignal.timeout(budgetMs);
    try {
      answer =
        input.mode === 'local'
          ? await recordOperatorOutcomes({
              runtimeRoot: releaseRuntimeRoot(config.project),
              identity,
              stateRoot: await nodeObservationStateRootOfThisMachine(config.project),
              delivery,
            })
          : await deliverOverSsh(delivery, budget);
    } catch (error) {
      const detail = describeDeliveryFailure(error, budget.aborted ? budgetMs : null);
      for (const outcome of pending)
        outcomes.set(outcome.event.eventId, { status: 'failed', detail });
      return outcomes;
    }
    for (const [index, recorded] of answer.outcomes.entries()) {
      const outcome = pending[index];
      if (!outcome) continue;
      if (recorded.status === 'appended' || recorded.status === 'replayed') {
        await forgetOperatorOutcome(outcome);
        outcomes.set(outcome.event.eventId, {
          status: recorded.status === 'appended' ? 'delivered' : 'replayed',
          detail: recorded.cursor,
        });
        continue;
      }
      /* A record the node refuses will be refused by every later delivery too; only a journal that went back can heal. */
      if (recorded.status === 'refused') await forgetOperatorOutcome(outcome);
      outcomes.set(outcome.event.eventId, {
        status: 'failed',
        detail: 'detail' in recorded ? recorded.detail : null,
      });
    }
    return outcomes;
  }

  async function deliverOverSsh(
    delivery: OperatorOutcomeDelivery,
    signal: AbortSignal,
  ): Promise<OperatorOutcomeRecordAnswer> {
    return withRunScratch({ prefix: 'devkit-operator-outcomes' }, async (scratch) => {
      const file = path.join(scratch.root, EVENTS_FILE);
      await writeFile(file, `${JSON.stringify(delivery)}\n`);
      /*
       * Its own build directory, not the checkout's artifact root: a release refused at its gates
       * may still be writing its artifact there, and the runner this delivery stages is not that
       * release's.
       */
      const run = await runServingRunner({
        config,
        command: `observation-operator-record --events-file ${EVENTS_FILE}`,
        lock: false,
        purpose: 'release journal record',
        files: [file],
        signal,
        ...(input.executables ? { executables: input.executables } : {}),
      });
      if (run.exitCode !== 0)
        throw new Error(
          `observation-operator-record exited ${run.exitCode}: ${childFailureText(run.stderr, 'no output')}`,
        );
      const line = run.stdout.trim().split('\n').at(-1) ?? '';
      return OperatorOutcomeRecordAnswerSchema.parse(JSON.parse(line));
    });
  }

  async function pendingOf(
    observed: ReleaseObservationIdentity,
  ): Promise<{ directory: string; pending: PendingOperatorOutcome[] }> {
    const directory = await operatorOutcomeQueueDirectory(config.projectRoot);
    return { directory, pending: await readPendingOperatorOutcomes(directory, observed) };
  }

  function sayDropped(dropped: PendingOperatorOutcome[]): void {
    for (const outcome of dropped)
      write(
        `⚠ release journal: dropped the oldest undelivered outcome ${outcome.event.invocationId} (${outcome.event.occurredAt}); its deployment's journal will not hold it`,
      );
  }

  return {
    async catchUp() {
      if (!reachesNode || !identity) return;
      try {
        const { pending } = await pendingOf(identity);
        if (pending.length === 0) return;
        const outcomes = await deliver(pending);
        const delivered = [...outcomes.values()].filter(
          (outcome) => outcome.status !== 'failed',
        ).length;
        const failed = [...outcomes.values()].find(
          (outcome) => outcome.status === 'failed',
        );
        if (delivered > 0)
          write(`→ release journal: recorded ${delivered} earlier refused release(s)`);
        if (failed)
          write(
            `⚠ release journal: ${pending.length - delivered} earlier refused release(s) still undelivered: ${failed.detail ?? 'unknown'}`,
          );
      } catch (error) {
        write(
          `⚠ release journal: earlier refused releases unread: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
    async record(result, finished) {
      if (finished?.outcome !== 'refused-before-production') return result;
      if (result.status !== 'failed' && result.status !== 'rejected') return result;
      if (!reachesNode || !identity)
        return {
          ...result,
          journalRecord: {
            status: 'not-declared',
            detail: identity
              ? 'this transport hands the release to a hosted run and never reaches the node'
              : null,
          },
        };
      try {
        const event = projectLifecycleEventFromOperatorOutcome({ result, finished });
        if (!event) return result;
        const { directory } = await pendingOf(identity);
        sayDropped(
          await queueOperatorOutcome({
            directory,
            event,
            ...(input.now ? { now: input.now } : {}),
          }),
        );
        const { pending } = await pendingOf(identity);
        const outcomes = await deliver(pending);
        return {
          ...result,
          journalRecord: outcomes.get(event.eventId) ?? {
            status: 'failed',
            detail:
              'release-journal-record-unanswered: the node answered for no record of this release',
          },
        };
      } catch (error) {
        return {
          ...result,
          journalRecord: {
            status: 'failed',
            detail: `release-journal-record-unavailable: ${error instanceof Error ? error.message : String(error)}`,
          },
        };
      }
    },
  };
}

/** Why a delivery did not happen, in words that say the outcome is kept; `spentMs` when the budget ran out. */
function describeDeliveryFailure(error: unknown, spentMs: number | null): string {
  const reason = error instanceof Error ? error.message : String(error);
  return spentMs !== null
    ? `release-journal-budget-exceeded: the node did not take the record within ${Math.round(spentMs / 1000)} s; it stays queued in this checkout and the next release delivers it`
    : `release-journal-undelivered: ${reason}; it stays queued in this checkout and the next release delivers it`;
}
