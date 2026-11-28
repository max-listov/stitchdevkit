import type { NodeRunInterrupts } from '../../src/node/run-place.ts';

/**
 * An interruption a test raises by hand.
 *
 * A test worker is itself a process with handlers on SIGINT (the run scratch removes its directory
 * and dies of the signal), so raising the real signal there ends the worker, not the run under
 * test. The run takes its interruptions from here instead.
 */
export function manualInterrupts(): NodeRunInterrupts & {
  raise(): void;
  listening(): number;
} {
  const listeners = new Set<() => void>();
  return {
    on: (listener) => {
      listeners.add(listener);
    },
    off: (listener) => {
      listeners.delete(listener);
    },
    raise: () => {
      for (const listener of [...listeners]) listener();
    },
    listening: () => listeners.size,
  };
}
