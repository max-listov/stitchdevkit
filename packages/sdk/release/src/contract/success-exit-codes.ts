import { z } from 'zod';

/**
 * Exit codes, beside 0, with which a process reports a stop it was asked for (systemd
 * `SuccessExitStatus`).
 *
 * A server that catches `SIGTERM`, finishes its own cleanup and then exits with `128 + signal`
 * (143 for `SIGTERM`, 130 for `SIGINT`) has stopped cleanly, but systemd counts only 0 and a
 * death by the signal itself as success: without the declaration every stop of the unit ends with
 * `Result=exit-code`, and the node's capture records it as a terminal failure. A code declared
 * here is also one after which `Restart=on-failure` does not restart the unit.
 */
export const SuccessExitCodesSchema = z
  .array(z.number().int().min(1).max(255))
  .min(1)
  .max(16)
  .refine((codes) => new Set(codes).size === codes.length, {
    error: 'success exit codes must be unique',
  });

/** The unit line, codes in ascending order; nothing when none is declared. */
export function renderSuccessExitStatus(codes: readonly number[] | undefined): string[] {
  if (codes === undefined || codes.length === 0) return [];
  return [
    `SuccessExitStatus=${[...codes].sort((left, right) => left - right).join(' ')}`,
  ];
}
