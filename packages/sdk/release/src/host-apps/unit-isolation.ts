import { z } from 'zod';
import {
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../src/command.ts';
import { overranCommandBound } from '../../../src/command-error.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { commandEnvironment } from '../engine/command.ts';
import { parseSystemdSecurity } from '../foreign-text/systemd-analyze-security.ts';

const SECURITY_PROBE_TIMEOUT_MS = 10_000;
const SECURITY_PROBE_MAX_BYTES = 256 * 1024;
/** The checks a unit's answer names: the ones that weaken it most, enough to act on. */
const WEAKENED_BY_SHOWN = 12;

const UnitIsolationSchema = z.strictObject({
  unit: z.string().min(1),
  /** systemd's overall exposure for the unit, 0.0 (confined) to 10.0 (not confined). */
  exposure: z.number().min(0).max(10),
  rating: z.string().min(1),
  weakenedBy: z.array(
    z.strictObject({ setting: z.string().min(1), exposure: z.number().positive() }),
  ),
});

/**
 * How confined each systemd unit of the node is, in systemd's own score. It does not degrade the
 * doctor: a unit written before the default profile scores what it scores, and the answer says
 * which settings cost it. `unavailable` names why there is no score (no `systemd-analyze`).
 */
export const UnitIsolationReportSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable'), reason: z.string().min(1) }),
  z.strictObject({
    status: z.literal('measured'),
    units: z.array(UnitIsolationSchema),
    unreadable: z.array(
      z.strictObject({ unit: z.string().min(1), reason: z.string().min(1) }),
    ),
  }),
]);
type UnitIsolationReport = z.infer<typeof UnitIsolationReportSchema>;

/** `systemd-analyze security <unit>` as text; `null` when the tool is not installed. */
export type ReadUnitSecurity = (
  unit: string,
) => Promise<{ exitCode: number; stdout: string; stderr: string } | null>;

const readUnitSecurity: ReadUnitSecurity = async (unit) => {
  const bounded = commandEnvironment({ pathPolicy: 'bounded-system' });
  try {
    const result = await runFiniteCommand({
      argv: ['systemd-analyze', 'security', '--no-pager', unit],
      cwd: '/',
      environment: declaredEnvironment({ ...bounded, SYSTEMD_COLORS: '0' }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: SECURITY_PROBE_MAX_BYTES } },
      timeoutMs: SECURITY_PROBE_TIMEOUT_MS,
    });
    return {
      exitCode: result.exitCode ?? 1,
      stdout: commandText(result, 'stdout', { trim: false, invalid: 'replace' }),
      stderr: commandText(result, 'stderr', { trim: true, invalid: 'replace' }),
    };
  } catch (error) {
    if (overranCommandBound(error, 'timeout'))
      return { exitCode: 1, stdout: '', stderr: 'systemd-analyze security timed out' };
    // tolerates: no systemd-analyze on this host (ENOENT); the report says the score is unavailable.
    if (isMissing(error)) return null;
    throw error;
  }
};

/** The isolation score of each named unit, in the order given. */
export async function unitIsolationOf(
  units: readonly string[],
  read: ReadUnitSecurity = readUnitSecurity,
): Promise<UnitIsolationReport> {
  const measured: z.infer<typeof UnitIsolationSchema>[] = [];
  const unreadable: { unit: string; reason: string }[] = [];
  for (const unit of [...new Set(units)]) {
    const answer = await read(unit);
    if (answer === null)
      return {
        status: 'unavailable',
        reason: 'systemd-analyze is not installed on this host',
      };
    const reading = answer.exitCode === 0 ? parseSystemdSecurity(answer.stdout) : null;
    if (reading === null) {
      unreadable.push({
        unit,
        reason:
          answer.stderr ||
          `systemd-analyze security exited ${answer.exitCode} without a score`,
      });
      continue;
    }
    measured.push({
      unit,
      exposure: reading.exposure,
      rating: reading.rating,
      weakenedBy: reading.weakenedBy.slice(0, WEAKENED_BY_SHOWN),
    });
  }
  return { status: 'measured', units: measured, unreadable };
}
