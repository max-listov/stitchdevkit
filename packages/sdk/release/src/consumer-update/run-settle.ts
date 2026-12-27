import { gateAttestationNotice } from '../../../src/consumer-update/gate-attestation-state.ts';
import { requestConsumerUpdateCancellation } from '../../../src/consumer-update/owner-admission.ts';
import {
  ACTION_REQUIRED_EXIT,
  ConsumerUpdateWorkerOutputSchema,
} from '../../../src/consumer-update/worker-outcome.ts';
import { bunFailureDetail } from '../terminal/bun-failure-detail.ts';
import {
  actionRequiredDetail,
  alignmentNotice,
  type ConsumerUpdateRunResult,
  incompleteUpdateDetail,
  passportNotice,
  withAlignmentNotice,
} from './run-contract.ts';
import { type ConsumerUpdateRun, diagnose, runResult } from './run-state.ts';
import { ConsumerUpdateWorkerRefusal } from './worker-refusal.ts';

const SETTLEMENT_OBSERVATION_MS = 30 * 60_000;

type WorkerOutput = Awaited<NonNullable<ConsumerUpdateRun['child']>['output']>;
type WorkerResult = Extract<
  ReturnType<typeof ConsumerUpdateWorkerOutputSchema.safeParse>,
  { success: true }
>['data'];

type CompletedResult = Exclude<WorkerResult['result'], { mode: 'adoption-required' }>;

/**
 * The notices that stand under the first line of a verdict which leaves pins to be edited. The
 * verification the operator runs next is also the command that writes the gate attestation.
 */
function settleNotice(outcome: CompletedResult): string {
  return [
    alignmentNotice(outcome.alignment).slice(2),
    passportNotice(outcome).slice(2),
    gateAttestationNotice(outcome.gateAttestation),
  ]
    .filter((notice) => notice !== null && notice !== '')
    .join('\n');
}

function previewAttestationSuffix(outcome: CompletedResult): string {
  const notice = gateAttestationNotice(outcome.gateAttestation);
  return notice === null ? '' : `; ${notice}`;
}

/** Wait for the worker to exit, saying so if it takes longer than anyone should wait silently. */
async function awaitWorkerExit(
  run: ConsumerUpdateRun,
  child: NonNullable<ConsumerUpdateRun['child']>,
): Promise<void> {
  const overdue = setTimeout(
    () =>
      diagnose(
        run,
        'consumer-update-settlement-overdue: owner retains runtime and lock until the worker exits',
      ),
    SETTLEMENT_OBSERVATION_MS,
  );
  try {
    run.exitCode = (await child.exited) ?? run.exitCode;
    run.completed = true;
  } finally {
    clearTimeout(overdue);
  }
}

/** What the worker printed, if it printed what a worker prints. */
function parseWorkerOutput(output: WorkerOutput) {
  try {
    return ConsumerUpdateWorkerOutputSchema.safeParse(JSON.parse(output.stdout));
  } catch {
    return ConsumerUpdateWorkerOutputSchema.safeParse(null);
  }
}

/** The run's verdict on what the worker reported, once its output is known to be well formed. */
function judgeWorkerResult(
  run: ConsumerUpdateRun,
  parsed: WorkerResult,
): ConsumerUpdateRunResult {
  const { request, suite, exitCode } = run;
  const outcome = parsed.result;
  if (outcome.mode === 'adoption-required')
    return runResult(
      run,
      'adoption-required',
      'consumer gate declaration is required before update',
      outcome,
    );
  if (
    !suite ||
    outcome.next.version !== suite.version ||
    outcome.next.sourceSha !== suite.sourceSha ||
    outcome.next.suiteDigest !== suite.suiteDigest
  )
    throw new ConsumerUpdateWorkerRefusal('result-suite-mismatch');
  if (outcome.mode !== (request.check ? 'dry-run' : 'applied'))
    throw new ConsumerUpdateWorkerRefusal('result-mode-mismatch');
  if (outcome.appliedMigrations.length > 0) {
    run.appliedMigrations = outcome.appliedMigrations;
  }
  if (
    exitCode === ACTION_REQUIRED_EXIT &&
    outcome.mode === 'applied' &&
    outcome.staleReferences.length > 0
  )
    return runResult(
      run,
      'applied-action-required',
      actionRequiredDetail({ result: outcome }, 'applied', settleNotice(outcome)),
      outcome,
    );
  /* A preview that finds pins to be left is complete: it is the same action list an apply would leave. */
  if (
    exitCode === ACTION_REQUIRED_EXIT &&
    outcome.mode === 'dry-run' &&
    outcome.staleReferences.length > 0
  )
    return runResult(
      run,
      'dry-run',
      actionRequiredDetail({ result: outcome }, 'previewed', settleNotice(outcome)),
      outcome,
    );
  if (exitCode !== 0)
    return runResult(
      run,
      'failed',
      outcome.mode === 'applied'
        ? incompleteUpdateDetail(parsed, passportNotice(outcome).slice(2))
        : 'target previewed the bound suite and reported incomplete consumer checks',
      outcome,
    );
  if (run.diagnosticFailure)
    return runResult(run, 'failed', run.diagnosticFailure, outcome);
  return runResult(
    run,
    request.check ? 'dry-run' : 'applied',
    withAlignmentNotice(
      request.check
        ? `verified target preview completed without issuer admission${previewAttestationSuffix(outcome)}`
        : `verified target applied the bound suite and completed its declared checks${
            outcome.digestScan === 'skipped-no-prior-suite'
              ? '; no earlier suite was left on disk or in the receipt, so no pin of one was scanned'
              : ''
          }`,
      outcome,
    ),
    outcome,
  );
}

/** Wait for the launched worker and turn what it printed into the run's result. */
export async function settleWorker(
  run: ConsumerUpdateRun,
): Promise<ConsumerUpdateRunResult> {
  const { child, input } = run;
  if (!child) throw new ConsumerUpdateWorkerRefusal('not-launched');
  await awaitWorkerExit(run, child);
  const output = await child.output;
  if (output.failure)
    throw new ConsumerUpdateWorkerRefusal('output-unreadable', output.failure);
  if (output.oversized) throw new ConsumerUpdateWorkerRefusal('output-oversized');
  const parsed = parseWorkerOutput(output);
  if (!parsed.success) {
    if (run.exitCode !== 0)
      return runResult(
        run,
        input.signal?.aborted ? 'cancelled' : 'failed',
        bunFailureDetail(output.stderr, run.exitCode),
      );
    throw new ConsumerUpdateWorkerRefusal('output-invalid');
  }
  return judgeWorkerResult(run, parsed.data);
}

/** A run that failed after launching its worker: cancel it, let it exit and say why it failed. */
export async function abandonRun(
  run: ConsumerUpdateRun,
  error: unknown,
): Promise<ConsumerUpdateRunResult> {
  const { child, input } = run;
  let detail = error instanceof Error ? error.message : String(error);
  if (child && !run.completed) {
    if (run.launchId) {
      try {
        await (input.cancel ?? requestConsumerUpdateCancellation)(run.launchId);
      } catch (cancelError) {
        diagnose(run, `consumer-update-cancellation-unavailable:${String(cancelError)}`);
      }
    }
    run.exitCode = (await child.exited) ?? run.exitCode;
    run.completed = true;
    const output = await child.output;
    if (error instanceof ConsumerUpdateWorkerRefusal && error.earlyExit) {
      const reason = output.failure
        ? `output-unreadable:${output.failure}`
        : output.oversized
          ? 'output-oversized'
          : output.stderr.trim() === ''
            ? 'no worker diagnostic'
            : bunFailureDetail(output.stderr, run.exitCode);
      detail = `${detail}: ${reason}`;
    }
  }
  return runResult(run, input.signal?.aborted ? 'cancelled' : 'failed', detail);
}
