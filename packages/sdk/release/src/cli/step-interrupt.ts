import type { CliStep } from 'stitchkit/cli';

/**
 * Keep an interrupted step from staying in `running`: flush `fail('INTERRUPTED')` synchronously on
 * SIGINT/SIGTERM and re-raise only when no other handler is managing graceful shutdown.
 */
export function bindStepInterruptHandlers(
  step: CliStep,
  interruptOutput?: (signal: 'SIGINT' | 'SIGTERM') => unknown,
): () => void {
  const onSignal = (signal: 'SIGINT' | 'SIGTERM') => {
    step.fail({ code: 'INTERRUPTED', output: interruptOutput?.(signal) });
    if (process.listenerCount(signal) <= 1) {
      process.off(signal, onSignal);
      process.kill(process.pid, signal);
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return () => {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  };
}
