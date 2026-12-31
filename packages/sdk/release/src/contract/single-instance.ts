import { z } from 'zod';

/**
 * Default pause budget held when a single-instance role omits `maxPauseMs` (matching
 * `DefaultPauseWait` in `traffic-switch/internal/traffic/normalize.go`).
 */
export const TRAFFIC_SWITCH_DEFAULT_PAUSE_MS = 30_000;

/**
 * Pause policy for a role/process that cannot run two instances side by side.
 *
 * When served behind the node's traffic switch, a release pauses incoming requests for the
 * service for at most `maxPauseMs`, restarts the unit in place, proves it healthy, and resumes
 * so users experience a bounded wait instead of 502 errors.
 */
export const SingleInstancePolicySchema = z.strictObject({
  /** Maximum pause duration in milliseconds; refused before restart if it exceeds the switch ceiling. */
  maxPauseMs: z.number().int().positive().optional(),
});

export const SingleInstanceSchema = z.union([
  z.literal(true),
  SingleInstancePolicySchema,
]);
export type SingleInstanceDeclaration = z.infer<typeof SingleInstanceSchema>;

/** Resolved single-instance switching policy with its effective pause ceiling in milliseconds. */
export interface ResolvedSingleInstance {
  readonly maxPauseMs: number;
}

/** Resolve an optional `singleInstance` declaration into its effective pause ceiling, or null. */
export function resolveSingleInstance(
  declaration: SingleInstanceDeclaration | undefined,
): ResolvedSingleInstance | null {
  if (declaration === undefined) return null;
  if (declaration === true) return { maxPauseMs: TRAFFIC_SWITCH_DEFAULT_PAUSE_MS };
  return { maxPauseMs: declaration.maxPauseMs ?? TRAFFIC_SWITCH_DEFAULT_PAUSE_MS };
}
