import path from 'node:path';

/**
 * The revision-bound directory through which a release's database gates hand build
 * artifacts to the candidate processes starting for the same revision.
 *
 * Who sets it, and with what access:
 * - `database-gates` (`reads: ['database']`): created fresh per candidate revision
 *   outside both the release tree and the deployment's state root, writable by the gate;
 * - `activate` (when the project declares at least one database-reading gate): passed
 *   read-only to the candidate processes of that same revision;
 * - removed once the release is verified; on later restarts, rollbacks, or outside a
 *   release, the variable is absent or its directory no longer exists and callers treat
 *   either as an empty handoff.
 */
export const RELEASE_GATE_HANDOFF_DIR_ENV = 'DEVKIT_RELEASE_GATE_HANDOFF_DIR';

/**
 * Reads the revision-bound gate handoff directory from the environment, or `null` when
 * none was supplied. Refuses relative paths or values containing control characters.
 */
export function releaseGateHandoffDir(
  input: { environment?: Readonly<Record<string, string | undefined>> } = {},
): string | null {
  const value = (input.environment ?? Bun.env)[RELEASE_GATE_HANDOFF_DIR_ENV];
  if (value === undefined) return null;
  if (!path.isAbsolute(value) || /[\0\r\n]/.test(value))
    throw new Error(
      `release-gate-handoff-dir-invalid: ${RELEASE_GATE_HANDOFF_DIR_ENV} must be an absolute path, not ${JSON.stringify(value)}`,
    );
  return value;
}
