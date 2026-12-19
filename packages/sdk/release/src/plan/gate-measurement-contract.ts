import { z } from 'zod';
import { LocalMemoryAdmissionModeSchema } from '../build/local-memory-admission-mode.ts';

/**
 * What one gate command spent, split where the reader needs it split.
 *
 * A gate's duration used to be one number from its turn in the wave to its end, so a check that
 * ran for 0.3 s after waiting 62 s for the commands before it read as a 62 s check, and nothing
 * said why the gates of a release had run one after another.
 */
export const GateMeasurementSchema = z.strictObject({
  gate: z.string().min(1),
  outcome: z.enum(['passed', 'failed']),
  /** From the gate's turn in its wave to its command's start: the memory admission and the commands before it. */
  queuedMs: z.number().int().nonnegative(),
  /** From its command's start to its end. */
  runMs: z.number().int().nonnegative(),
  /** How this machine's local memory admission let it start; `null` where no local admission decides (a node's guard). */
  admission: LocalMemoryAdmissionModeSchema.nullable(),
  /**
   * The highest resident memory of the command's process tree that a reading found, read once a
   * second with every other running gate; `null` when it ended before the first reading or the
   * platform has no reader. What a gate's `buildResourceLimits.memoryMb` is declared from.
   */
  peakRssBytes: z.number().int().nonnegative().nullable(),
});
export type GateMeasurement = z.infer<typeof GateMeasurementSchema>;
