import type { GateMeasurement } from '../plan/gate-measurement-contract.ts';

const MIB = 1_048_576;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

/**
 * The gates of a release as its summary says them: one line for how they ran together, then one
 * per gate with its work, its wait, its memory peak and how it was let start.
 *
 * The line a reader needs is the one that explains a long gate stage. Thirty-two checks that each
 * declare no memory run one after another, and the sum of their work equals the stage; the line
 * says `exclusive-unbudgeted ×32` beside a queue as long as the work, which is the cause and the
 * remedy (`buildResourceLimits.memoryMb`, from the peaks beside it) in one place.
 */
export function describeGateMeasurements(gates: readonly GateMeasurement[]): string[] {
  if (gates.length === 0) return [];
  const ran = gates.reduce((sum, gate) => sum + gate.runMs, 0);
  const queued = gates.reduce((sum, gate) => sum + gate.queuedMs, 0);
  const modes = new Map<string, number>();
  for (const gate of gates) {
    const mode = gate.admission ?? 'no-local-admission';
    modes.set(mode, (modes.get(mode) ?? 0) + 1);
  }
  const counted = [...modes].map(([mode, count]) => `${mode} ×${count}`).join(', ');
  return [
    `  gates       ${gates.length} ran ${seconds(ran)} and queued ${seconds(queued)} in all · ${counted}`,
    ...gates
      .toSorted(
        (left, right) => right.runMs + right.queuedMs - (left.runMs + left.queuedMs),
      )
      .map(
        (gate) =>
          `    ${gate.outcome === 'failed' ? '✗' : '·'} ${gate.gate} ran ${seconds(gate.runMs)}${gate.queuedMs >= 100 ? ` after ${seconds(gate.queuedMs)} queued` : ''} · peak ${gate.peakRssBytes === null ? 'unmeasured' : `${Math.ceil(gate.peakRssBytes / MIB)} MiB`} · ${gate.admission ?? 'no-local-admission'}`,
      ),
  ];
}
