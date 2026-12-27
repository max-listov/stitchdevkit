import type { ReleaseProbe, ReleaseProbeContext } from '../../contract/adapters.ts';
import { ReleaseProbeFailure } from '../../release/probe-failure.ts';
import { operatorLine } from '../command-output.ts';
import type { ProbeAttemptEvidence } from '../evidence-schema.ts';

/** Where the attempts of one probe are written down as they happen. */
interface ProbeAttemptJournal {
  /** The attempt about to start, so a phase that fails elsewhere still says how far this probe got. */
  started(attempt: number): void;
  recorded(evidence: ProbeAttemptEvidence): void;
}

const NO_RETRY: NonNullable<ReleaseProbe['retry']> = {
  maxAttempts: 1,
  backoffMs: [],
  budgetMs: 0,
};

function reasonOf(classification: ProbeAttemptEvidence['classification']): string {
  if (classification === 'transient-transport') return 'transient transport failure';
  if (classification === 'transient-readiness') return 'temporary readiness response';
  return 'probe verification failed';
}

/**
 * Run one probe under its declared retry, recording every attempt.
 *
 * The kind of a failure is read from the class: only a `ReleaseProbeFailure` of a transient kind
 * is tried again, and only while an attempt and a scheduled delay remain inside the budget. A
 * `Retry-After` it carries can lengthen that delay, never add an attempt. Anything else thrown is
 * `runtime` and ends the probe. The failure that ends it is thrown unchanged.
 */
export async function attemptReleaseProbe(
  probe: ReleaseProbe,
  context: ReleaseProbeContext,
  journal: ProbeAttemptJournal,
): Promise<void> {
  const retry = probe.retry ?? NO_RETRY;
  const startedAt = performance.now();
  for (let attempt = 1; attempt <= retry.maxAttempts; attempt += 1) {
    journal.started(attempt);
    const attemptStartedAt = performance.now();
    try {
      const detail = await probe.verify(context);
      journal.recorded({
        attempt,
        durationMs: Math.round(performance.now() - attemptStartedAt),
        outcome: 'passed',
        classification: null,
        reason: null,
        responseStatus: detail?.responseStatus ?? null,
      });
      return;
    } catch (error) {
      const failure = error instanceof ReleaseProbeFailure ? error : null;
      const classification = failure?.kind ?? 'runtime';
      journal.recorded({
        attempt,
        durationMs: Math.round(performance.now() - attemptStartedAt),
        outcome: 'failed',
        classification,
        reason: reasonOf(classification),
        responseStatus: failure?.responseStatus ?? null,
      });
      const configuredDelay = retry.backoffMs[attempt - 1];
      const delay =
        configuredDelay === undefined
          ? undefined
          : Math.max(configuredDelay, failure?.retryAfterMs ?? 0);
      const retryable =
        (classification === 'transient-transport' ||
          classification === 'transient-readiness') &&
        attempt < retry.maxAttempts &&
        delay !== undefined &&
        performance.now() - startedAt + delay <= retry.budgetMs;
      if (!retryable) throw error;
      operatorLine(
        `→ ${probe.id}: transient failure, retry ${attempt + 1}/${retry.maxAttempts}`,
      );
      await Bun.sleep(delay);
    }
  }
}
