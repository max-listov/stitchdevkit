import type { RunEnvelopeManager } from 'stitchdevkit/release';

/**
 * The longest a gate run's scope may live, whoever is or is not still watching it.
 *
 * Measured, not chosen: the longest `gates-running` to `gates-passed` interval in
 * the release transaction journals is 1781 s (a typical one is 440 to 700 s), and
 * this is four times that. It is a bound on a forgotten scope, not a deadline for a
 * slow run: a run that is still working at two hours has already been judged
 * hung by the per-test timeout many times over. systemd enforces it, so it holds
 * when the coordinator that opened the scope is the thing that died.
 */
export const GATE_RUNTIME_MAX_SECONDS = 7_200;

/** The scope a gate run lives in, as far as stopping it is concerned. */
export interface GateScope {
  unit: string;
  manager: RunEnvelopeManager;
}
