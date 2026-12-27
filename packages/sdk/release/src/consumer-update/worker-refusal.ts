import { z } from 'zod';
import { CodedError } from '../../../src/coded-error.ts';

/** Every way the consumer-update worker run stops that this package names itself. */
const ConsumerUpdateWorkerRefusalCodeSchema = z.enum([
  'argv-empty',
  'exited-before-admission',
  'never-started',
  'not-launched',
  'output-invalid',
  'output-oversized',
  'output-unreadable',
  'result-mode-mismatch',
  'result-suite-mismatch',
  'terminal-before-admission',
]);
type ConsumerUpdateWorkerRefusalCode = z.infer<
  typeof ConsumerUpdateWorkerRefusalCodeSchema
>;

/**
 * The worker run stopped for a named reason. The message is `consumer-update-worker-<code>`
 * (and `:<qualifier>` when one narrows it), which the run reports as its `detail`; the code
 * is what the run branches on. `earlyExit` is the one question the run asks: did the worker
 * leave, or reach a terminal lease phase, before admission was delivered.
 */
export class ConsumerUpdateWorkerRefusal extends CodedError<ConsumerUpdateWorkerRefusalCode> {
  constructor(code: ConsumerUpdateWorkerRefusalCode, qualifier?: string) {
    super(
      code,
      qualifier === undefined
        ? `consumer-update-worker-${code}`
        : `consumer-update-worker-${code}:${qualifier}`,
    );
  }

  get earlyExit(): boolean {
    return (
      this.code === 'exited-before-admission' || this.code === 'terminal-before-admission'
    );
  }
}
