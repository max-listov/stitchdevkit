import { readConsumerSuiteIdentity } from '../../../src/consumer-update/update-target.ts';
import type { ConsumerUpdateRunResult } from './run-contract.ts';
import {
  firstInstallationWithoutGates,
  launchApplied,
  launchPreview,
} from './run-launch.ts';
import { abandonRun, settleWorker } from './run-settle.ts';
import { type ConsumerUpdateRunInput, openConsumerUpdateRun } from './run-state.ts';

export async function runConsumerUpdate(
  input: ConsumerUpdateRunInput,
): Promise<ConsumerUpdateRunResult> {
  const run = openConsumerUpdateRun(input);
  try {
    input.signal?.throwIfAborted();
    const installed = await readConsumerSuiteIdentity(run.consumerRoot);
    const withoutGates = await firstInstallationWithoutGates(run, installed);
    if (withoutGates) return withoutGates;
    if (run.request.check) await launchPreview(run, installed);
    else await launchApplied(run, installed);
    return await settleWorker(run);
  } catch (error) {
    return await abandonRun(run, error);
  } finally {
    run.wire?.close();
    if (!run.child || run.completed) await run.release?.();
  }
}
